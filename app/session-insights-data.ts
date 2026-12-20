// Only numeric telemetry and bounded identifiers are retained. Transcript text is never copied.
export type TokenValues = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number }
export type ScopeTag = { turn?: number; model?: string }
export type UsageSample = ScopeTag & { at: number; values: TokenValues; segment: number; responseId?: string }
export type ContextSample = { at: number; model?: string; epoch: number; used?: number; capacity?: number; percent?: number }
export type Compaction = { at: number; row: number; source: string; kind?: 'Manual' | 'Automatic'; before?: number; after?: number; model?: string; epoch: number }
export type SessionInsightsData = {
  source: 'codex' | 'claude'; usage: UsageSample[]; context: ContextSample[]; compactions: Compaction[]
  currentEpoch?: number; currentModel?: string; scopes: Record<number, ScopeTag>; turns: Record<number, number>; resets: number; repeats: number; partial: boolean
}
const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const
const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const number = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined
const identifier = (v: unknown) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(v) ? v : undefined
const modelName = (v: unknown) => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,79}$/.test(v) ? v : undefined
function codexValues(v: unknown): TokenValues {
  const o = obj(v)
  return { input: number(o.input_tokens), output: number(o.output_tokens), cacheRead: number(o.cached_input_tokens),
    cacheWrite: number(o.cache_write_input_tokens), total: number(o.total_tokens) }
}
function claudeValues(v: unknown): TokenValues {
  const o = obj(v)
  return { input: number(o.input_tokens), output: number(o.output_tokens),
    cacheRead: number(o.cache_read_input_tokens), cacheWrite: number(o.cache_creation_input_tokens) }
}
const hasValues = (v: TokenValues) => fields.some(k => v[k] != null)
export function sumUsage(samples: UsageSample[]): TokenValues {
  const result: TokenValues = {}
  for (const sample of samples) for (const k of fields) {
    const n = sample.values[k]
    if (n != null) result[k] = (result[k] ?? 0) + n
  }
  return result
}
export function usageGroups(data: SessionInsightsData, by: 'turn' | 'model') {
  const groups = new Map<string, { key: string; turn?: number; model?: string; samples: UsageSample[] }>()
  for (const sample of data.usage) {
    const value = sample[by]
    const key = value == null ? 'unassigned' : String(value)
    const group = groups.get(key) ?? { key, ...(by === 'turn' ? { turn: sample.turn } : { model: sample.model }), samples: [] }
    group.samples.push(sample); groups.set(key, group)
  }
  return [...groups.values()].map(g => ({ ...g, values: sumUsage(g.samples) }))
}
export function contextPercent(s: ContextSample): number | undefined {
  if (s.percent != null) return s.percent
  return s.used != null && s.capacity != null && s.capacity > 0 && s.used <= s.capacity ? s.used / s.capacity * 100 : undefined
}
export function contextRuns(samples: ContextSample[]): ContextSample[][] {
  const runs: ContextSample[][] = []
  for (const sample of samples) {
    if (contextPercent(sample) == null) { if (runs.at(-1)?.length) runs.push([]); continue }
    const run = runs.at(-1)
    if (!run || !run.length || run.at(-1)!.epoch !== sample.epoch || run.at(-1)!.capacity !== sample.capacity) runs.push([sample])
    else run.push(sample)
  }
  return runs.filter(r => r.length)
}

export class InsightsCollector {
  readonly data: SessionInsightsData
  private model?: string
  private turn?: number
  private epoch = 0
  private previous?: TokenValues
  private missingFields = new Set<keyof TokenValues>()
  private previousTurn?: number
  private previousModel?: string
  private turnChanges = 0
  private modelChanges = 0
  private sampleTurnChanges = 0
  private sampleModelChanges = 0
  private pendingContext = false
  private gapPending = false
  private segment = 0
  private claudeMessages = new Map<string, UsageSample>()
  private responses = new Map<string, UsageSample>()
  private turnIds = new Map<string, number>()
  private pendingTurnId?: string
  private lastCompaction?: { row: number; source: string }
  constructor(source: 'codex' | 'claude') {
    this.data = { source, usage: [], context: [], compactions: [], scopes: {}, turns: {}, resets: 0, repeats: 0, partial: false }
  }
  private setModel(value: unknown) {
    const next = modelName(value)
    if (next !== this.model) { this.model = next; this.epoch++; this.modelChanges++ }
  }
  private startTurn(row: number, at: number) {
    this.turn = row; this.turnChanges++
    this.data.turns[row] = at
  }
  private scope(row: number) {
    this.data.scopes[row] = { ...(this.turn != null ? { turn: this.turn } : {}), ...(this.model ? { model: this.model } : {}) }
  }
  private compact(row: number, at: number, source: string, meta: Record<string, unknown> = {}) {
    const last = this.lastCompaction
    if (last && row - last.row <= 3 && source !== last.source && this.data.source === 'codex') {
      this.lastCompaction = undefined
      return
    }
    const trigger = meta.trigger
    const kind = trigger === 'manual' ? 'Manual' : trigger === 'auto' || trigger === 'automatic' ? 'Automatic' : undefined
    this.data.compactions.push({ row, at, source, epoch: this.epoch, ...(this.model ? { model: this.model } : {}),
      ...(kind ? { kind } : {}), before: number(meta.preTokens), after: number(meta.postTokens) })
    this.lastCompaction = { row, source }
  }
  gap() {
    this.data.partial = true; this.gapPending = true
    this.turn = undefined; this.pendingContext = false; this.pendingTurnId = undefined
    this.setModel(undefined); this.epoch++
  }
  codex(row: number, at: number, type: unknown, payload: Record<string, unknown>, sessionId?: string) {
    if (type === 'turn_context') {
      this.setModel(payload.model); this.pendingContext = true
      this.pendingTurnId = identifier(payload.turn_id)
    }
    if (type === 'event_msg' && payload.type === 'user_message') {
      if (!this.pendingContext) this.setModel(undefined)
      this.startTurn(row, at)
      const id = identifier(payload.turn_id) ?? this.pendingTurnId
      if (id) this.turnIds.set(id, row)
      this.pendingTurnId = undefined; this.pendingContext = false
    }
    if (type === 'response_item' || type === 'event_msg' && payload.type === 'token_count') this.pendingContext = false
    this.scope(row)
    if (type === 'compacted') this.compact(row, at, 'compacted', obj(payload.compact_metadata))
    if (type === 'event_msg' && payload.type === 'context_compacted') this.compact(row, at, 'context_compacted', obj(payload))
    if (type === 'token_usage_record') {
      const thread = typeof payload.thread_id === 'string' ? payload.thread_id : payload.session_id
      if (thread != null && sessionId && String(thread).toLowerCase() !== sessionId.toLowerCase()) return
      const turnId = identifier(payload.turn_id)
      if (this.pendingTurnId && this.turn != null && turnId === this.pendingTurnId) {
        this.turnIds.set(turnId, this.turn); this.pendingTurnId = undefined
      }
      const cumulative = codexValues(payload.thread_token_usage)
      if (hasValues(cumulative)) this.cumulative(cumulative, at)
      const responseId = identifier(payload.response_id), values = codexValues(payload.usage)
      if (!responseId || !hasValues(values)) { this.data.partial = true; return }
      const key = this.segment + ':' + responseId, old = this.responses.get(key)
      if (old) {
        for (const k of fields) if (values[k] != null) old.values[k] = Math.max(old.values[k] ?? 0, values[k]!)
      } else this.responses.set(key, { at, values, segment: this.segment, responseId,
        turn: turnId ? this.turnIds.get(turnId) : undefined, model: modelName(payload.model) })
      return
    }
    if (type !== 'event_msg' || payload.type !== 'token_count') return
    const info = obj(payload.info), current = codexValues(info.total_token_usage)
    const last = codexValues(info.last_token_usage)
    const capacity = number(info.model_context_window)
    this.data.context.push({
      at, model: this.model, epoch: this.epoch, used: last.total, capacity: capacity && capacity > 0 ? capacity : undefined
    })
    if (hasValues(current)) this.cumulative(current, at)
    else this.data.partial = true
  }
  private cumulative(current: TokenValues, at: number) {
    const prev = this.previous
    const common = fields.filter(k => current[k] != null && prev?.[k] != null)
    const reset = !!prev && (current.total != null && prev.total != null ? current.total < prev.total
      : common.length > 0 && common.some(k => current[k]! < prev[k]!) && common.every(k => current[k]! <= prev[k]!))
    if (reset) { this.segment++; this.data.resets++; this.data.partial = true; this.missingFields.clear() }
    const delta: TokenValues = {}, next: TokenValues = reset ? {} : { ...prev }
    let incomplete = this.gapPending, changed = false
    for (const k of fields) {
      const value = current[k], prior = reset ? undefined : prev?.[k]
      if (value == null) {
        if (prior != null) { this.missingFields.add(k); this.data.partial = true }
        continue
      }
      if (this.missingFields.has(k)) { incomplete = true; this.missingFields.delete(k) }
      if (prior == null) {
        delta[k] = value; next[k] = value; changed = true
        if (prev && !reset) { incomplete = true; this.data.partial = true }
      } else if (value >= prior) {
        delta[k] = value - prior; next[k] = value
        if (value !== prior) changed = true
      } else {
        // A single decreasing field cannot establish a new counter segment.
        incomplete = true; this.data.partial = true
      }
    }
    this.previous = next
    if (prev && !reset && !changed) { this.data.repeats++; return }
    this.gapPending = false
    // The first cumulative sample, resets and gaps can include work outside this turn.
    const turnsSince = this.turnChanges - this.sampleTurnChanges
    const modelsSince = this.modelChanges - this.sampleModelChanges
    const detailed = current.input != null || current.output != null || current.cacheRead != null || current.cacheWrite != null
    const turn = detailed && prev && !reset && !incomplete && this.previousTurn === this.turn && turnsSince === 0
      ? this.turn : undefined
    const model = detailed && prev && !reset && !incomplete && modelsSince === 0 && this.model === this.previousModel
      ? this.model : undefined
    if (hasValues(delta)) this.data.usage.push({ at, values: delta, segment: this.segment, turn, model })
    this.previousTurn = this.turn; this.previousModel = this.model
    this.sampleTurnChanges = this.turnChanges; this.sampleModelChanges = this.modelChanges
  }
  claude(row: number, at: number, record: Record<string, unknown>) {
    const message = obj(record.message), content = message.content
    if (record.type === 'user' && record.isMeta !== true && (typeof content === 'string'
      || Array.isArray(content) && content.some(p => obj(p).type === 'text') && !content.some(p => obj(p).type === 'tool_result'))) this.startTurn(row, at)
    if (record.type === 'assistant') this.setModel(message.model)
    this.scope(row)
    if (record.type === 'system' && record.subtype === 'compact_boundary') this.compact(row, at, 'compact_boundary', obj(record.compactMetadata))
    if (record.type !== 'assistant') return
    const values = claudeValues(message.usage)
    if (!hasValues(values)) return
    // Claude can repeat one message across several transcript blocks.
    const rawId = message.id ?? record.requestId
    const id = typeof rawId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(rawId) ? rawId : undefined
    if (!id) { this.data.partial = true; return }
    const existing = this.claudeMessages.get(id)
    if (existing) {
      this.data.repeats++
      for (const k of fields) if (values[k] != null) existing.values[k] = Math.max(existing.values[k] ?? 0, values[k]!)
      return
    }
    const sample = { at, values, segment: 0, turn: this.turn, model: this.model, responseId: id }
    this.claudeMessages.set(id, sample); this.data.usage.push(sample)
    const input = values.input, rawUsage = obj(message.usage)
    const completePrompt = Object.hasOwn(rawUsage, 'cache_read_input_tokens') && Object.hasOwn(rawUsage, 'cache_creation_input_tokens')
    this.data.context.push({ at, model: this.model, epoch: this.epoch,
      used: input != null && completePrompt ? input + (values.cacheRead ?? 0) + (values.cacheWrite ?? 0) : undefined })
  }
  finish() {
    if (this.data.source === 'codex' && this.responses.size) {
      const combined: UsageSample[] = []
      const segments = new Set([...this.data.usage.map(s => s.segment), ...[...this.responses.values()].map(s => s.segment)])
      for (const segment of segments) {
        const cumulative = this.data.usage.filter(s => s.segment === segment)
        const responses = [...this.responses.values()].filter(s => s.segment === segment)
        if (!responses.length) { combined.push(...cumulative); continue }
        if (!cumulative.length) { combined.push(...responses); this.data.partial = true; continue }
        const total = sumUsage(cumulative), assigned = sumUsage(responses), remainder: TokenValues = {}
        // A mismatched counter window cannot be safely reconciled with response records.
        if (fields.some(k => total[k] != null && assigned[k] != null && assigned[k]! > total[k]!)) {
          combined.push(...cumulative.map(s => ({ ...s, turn: undefined, model: undefined })))
          this.data.partial = true; continue
        }
        for (const k of fields) {
          if (total[k] != null) {
            const difference = total[k]! - (assigned[k] ?? 0)
            if (difference > 0 || assigned[k] == null) remainder[k] = difference
          } else if (assigned[k] != null) this.data.partial = true
        }
        combined.push(...responses)
        if (hasValues(remainder)) combined.push({ at: cumulative.at(-1)!.at, values: remainder, segment })
      }
      this.data.usage = combined.sort((a, b) => a.at - b.at)
    }
    // A compaction without measurements remains visible. Adjacent samples are paired by the UI.
    this.data.currentEpoch = this.epoch
    this.data.currentModel = this.model
    return this.data
  }
}
