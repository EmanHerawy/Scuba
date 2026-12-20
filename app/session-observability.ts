// Read only the metadata needed for the sources view. Prompt text and hook
// commands never leave the parser.
type Obj = Record<string, unknown>
const object = (v: unknown): Obj => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Obj : {}
const count = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : undefined
const identifier = (v: unknown): string | undefined =>
  typeof v === 'string' && /^[a-zA-Z0-9._:-]{1,200}$/.test(v) ? v : undefined

export type TokenCounts = {
  input?: number; output?: number; cachedInput?: number; cacheWrite?: number; reasoning?: number; total?: number
}
export type SessionObservability = {
  tokens?: TokenCounts & { scope: 'thread' | 'messages'; source: string; messages?: number; partial?: boolean }
  baseInstructionsRecorded: boolean
  hookRecords: number
  sidechainRecords: number
  subagentSource: boolean
  disabledPlugins?: number
}

function codexTokens(value: unknown): TokenCounts | undefined {
  const v = object(value)
  const result = {
    input: count(v.input_tokens), output: count(v.output_tokens), cachedInput: count(v.cached_input_tokens),
    cacheWrite: count(v.cache_write_input_tokens), reasoning: count(v.reasoning_output_tokens), total: count(v.total_tokens)
  }
  return result.input != null && result.output != null ? result : undefined
}
const hookTypes = new Set(['hook_started', 'hook_completed', 'hook_failed', 'hook_response', 'hook_progress', 'hook_summary'])
export function readObservability(text: string, provider: 'Codex CLI' | 'Claude Code', sessionId: string): SessionObservability {
  const result: SessionObservability = { baseInstructionsRecorded: false, hookRecords: 0, sidechainRecords: 0, subagentSource: false }
  const messages = new Map<string, TokenCounts>()
  let partial = false, lines = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    if (++lines > 10000) { partial = true; break }
    let row: Obj
    try { row = object(JSON.parse(line)) } catch { partial = true; continue }
    if (provider === 'Codex CLI') {
      const p = object(row.payload)
      if (row.type === 'session_meta' && p.id === sessionId) {
        const base = p.base_instructions
        result.baseInstructionsRecorded ||= typeof base === 'string' && base.length > 0
          || typeof object(base).text === 'string' && (object(base).text as string).length > 0
        const source = object(p.source)
        result.subagentSource ||= Object.hasOwn(source, 'subagent') || p.source === 'subagent' || p.thread_source === 'subagent'
      }
      if (row.type === 'turn_context')
        result.disabledPlugins = Array.isArray(p.disabled_plugin_ids) && p.disabled_plugin_ids.every(v => typeof v === 'string')
          ? p.disabled_plugin_ids.length : undefined
      if (row.type === 'event_msg' && typeof p.type === 'string' && hookTypes.has(p.type)) result.hookRecords++
      let usage: TokenCounts | undefined, source: string | undefined
      if (row.type === 'token_usage_record' && (p.session_id == null || p.session_id === sessionId)) {
        usage = codexTokens(p.thread_token_usage); source = 'token_usage_record · thread_token_usage'
      } else if (row.type === 'event_msg' && p.type === 'token_count') {
        usage = codexTokens(object(p.info).total_token_usage); source = 'token_count · total_token_usage'
      }
      // Both record types can describe the same cumulative total. Keep the
      // latest snapshot instead of adding them.
      if (usage && source) result.tokens = { ...usage, scope: 'thread', source }
    } else if (row.sessionId === sessionId) {
      if (row.isSidechain === true) { result.sidechainRecords++; continue }
      const data = object(row.data)
      if ((typeof row.subtype === 'string' && hookTypes.has(row.subtype)) || (typeof data.type === 'string' && hookTypes.has(data.type))) result.hookRecords++
      if (row.type !== 'assistant') continue
      const message = object(row.message), usage = object(message.usage)
      if (!Object.keys(usage).length) continue
      const id = identifier(message.id), input = count(usage.input_tokens), output = count(usage.output_tokens)
      if (!id || input == null || output == null) { partial = true; continue }
      const previous = messages.get(id)
      const current: TokenCounts = { input, output, cachedInput: count(usage.cache_read_input_tokens),
        cacheWrite: count(usage.cache_creation_input_tokens), total: count(usage.total_tokens) }
      // Streaming updates can repeat the same message with growing counts.
      for (const key of Object.keys(current) as (keyof TokenCounts)[]) {
        if (previous?.[key] != null) current[key] = Math.max(previous[key]!, current[key] ?? 0)
      }
      messages.set(id, current)
    }
  }
  if (provider === 'Claude Code' && messages.size) {
    const totals: TokenCounts = {}
    for (const key of ['input', 'output', 'cachedInput', 'cacheWrite', 'total'] as const) {
      const values = [...messages.values()].map(message => message[key])
      if (values.every((v): v is number => v != null)) {
        const total = values.reduce((a, b) => a + b, 0)
        if (Number.isSafeInteger(total)) totals[key] = total
      }
    }
    result.tokens = { ...totals, scope: 'messages', source: 'assistant message.usage', messages: messages.size, partial }
  }
  return result
}
