import type { AgentEvent, Session } from './session'
import { activityType } from './activity-presentation.ts'
import { outcome, toolEvent } from './activity-filters.ts'

export type Decision = 'User · Once' | 'User · Session' | 'User · Persistent' | 'User · Other'
  | 'Client · Once' | 'Client · Session' | 'Client · Turn' | 'Client · Rule amendment' | 'Client · Declined' | 'Client · Cancelled' | 'Client · No grant'
  | 'Prior grant' | 'Allowed by rule' | 'Auto-approved' | 'Hook-approved' | 'Denied' | 'Blocked' | 'Pending' | 'Other' | 'Unknown'
export type Evidence = {
  decision?: string; actor?: string; method?: string; scope?: string; lifetime?: string; rule?: string
  source?: string; originalId?: string; clock?: string
  prompts?: { presentedAt: number; respondedAt: number; clock: string }[]
  requestAt?: number; checkAt?: number; checkResolvedAt?: number; decisionAt?: number
  waitAt?: number; waitEndedAt?: number; executionAt?: number; finishedAt?: number
  clientWaitMs?: number; captureDecision?: string
}
export type ActivityEvent = AgentEvent
type Extra = { sourceId?: string; approvalEvidence?: Evidence; search?: { standalone?: boolean } }
const extra = (e: ActivityEvent) => e as unknown as Extra
export type Metric = 'check' | 'response' | 'execution' | 'total'
export type Intervals = Partial<Record<Metric, number>>
export type Turn = { id: string; prompt?: ActivityEvent; events: ActivityEvent[] }
export const idOf = (e: ActivityEvent) => extra(e).sourceId || e.key + ':' + e.at
export const isOperation = (e: ActivityEvent) => toolEvent(e) && !extra(e).search?.standalone && (!e.runtimeRecord || !!e.approvalHistory?.length)
export const evidenceOf = (e: ActivityEvent): Evidence | undefined => extra(e).approvalEvidence?.source ? extra(e).approvalEvidence : undefined

export function decisionOf(e: ActivityEvent): Decision {
  const p = evidenceOf(e)
  if (!p?.decision) return 'Unknown'
  if (p.decision === 'Unknown') return 'Unknown'
  if (p.decision === 'Pending') return 'Pending'
  if (p.actor === 'App Server client') {
    if (p.decision === 'Approved') return p.lifetime === 'Session' ? 'Client · Session' : p.lifetime === 'Turn' ? 'Client · Turn'
      : p.lifetime === 'Rule amendment' ? 'Client · Rule amendment' : 'Client · Once'
    if (p.decision === 'Denied') return 'Client · Declined'
    if (p.decision === 'Cancelled') return 'Client · Cancelled'
    if (p.decision === 'No grant') return 'Client · No grant'
  }
  if (p.decision === 'Denied' || p.decision === 'Blocked') return p.decision
  if (p.decision === 'Reused') return 'Prior grant'
  if (p.decision === 'Rule') return 'Allowed by rule'
  if (p.decision === 'Auto') return 'Auto-approved'
  if (p.decision === 'Hook') return 'Hook-approved'
  if (p.decision === 'Approved' && p.actor === 'User') {
    if (p.lifetime === 'Once') return 'User · Once'
    if (p.lifetime === 'Current session' || p.lifetime === 'Session') return 'User · Session'
    if (p.lifetime === 'Persistent') return 'User · Persistent'
    return 'User · Other'
  }
  return 'Other'
}
const interval = (a?: number, b?: number) => a != null && b != null && Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : undefined
export function responseSamples(e: ActivityEvent): number[] {
  if (e.approvalHistory?.length) return e.approvalHistory.flatMap(p => p.clientWaitMs == null ? [] : [p.clientWaitMs])
  const p = evidenceOf(e)
  if (!p?.clock) return []
  if (p.prompts) return p.prompts.filter(x => x.clock === p.clock)
    .map(x => interval(x.presentedAt, x.respondedAt)).filter((x): x is number => x != null)
  const value = interval(p.waitAt, p.waitEndedAt)
  return value == null ? [] : [value]
}
export function timings(e: ActivityEvent): Intervals {
  const p = evidenceOf(e)
  const result: Intervals = {}
  // Boundaries from a single explicitly identified source share its clock.
  if (p?.clock) {
    const check = interval(p.checkAt, p.checkResolvedAt)
    const execution = interval(p.executionAt, p.finishedAt)
    if (check != null) result.check = check
    if (execution != null) result.execution = execution
  }
  const samples = responseSamples(e)
  if (samples.length) result.response = samples.reduce((a, b) => a + b, 0)
  if ((e.result !== undefined || e.execution || e.failed !== undefined || e.fileChangeStatus || e.commandStatus || e.search || e.webRecord) && e.completedAt != null) {
    const total = interval(e.requestAt, e.completedAt)
    if (total != null) result.total = total
  }
  return result
}
export function recordsOf(session: Session): ActivityEvent[] {
  const map = new Map<string, ActivityEvent>()
  for (const e of session.timelineEvents ?? session.events) {
    const event = e as ActivityEvent
    const key = idOf(event)
    const previous = map.get(key)
    // Preserve the request position when a later snapshot supplies its result.
    map.set(key, previous ? { ...previous, ...event, at: Math.min(previous.at, event.at) } : event)
  }
  return [...map.values()].sort((a, b) => a.at - b.at || a.key - b.key)
}
export function turnsOf(records: ActivityEvent[]): Turn[] {
  const turns: Turn[] = []
  for (const e of records) {
    if (e.kind === 'User request' || !turns.length) {
      turns.push({ id: idOf(e), ...(e.kind === 'User request' ? { prompt: e } : {}), events: [] })
    }
    turns[turns.length - 1].events.push(e)
  }
  return turns
}
export function summarizeActivity(records: ActivityEvent[]) {
  const operations = records.filter(isOperation)
  const decisions = new Map<Decision, ActivityEvent[]>()
  for (const e of operations) {
    const d = decisionOf(e)
    decisions.set(d, [...(decisions.get(d) ?? []), e])
  }
  const measured = operations.map(event => ({ event, times: timings(event) }))
  const paired = measured.filter(x => x.times.check != null && x.times.execution != null)
  return { operations, decisions, measured, paired,
    hasApproval: operations.some(e => !!evidenceOf(e)?.decision),
    counts: Object.fromEntries(['check', 'response', 'execution', 'total'].map(m =>
      [m, measured.filter(x => x.times[m as Metric] != null).length])) as Record<Metric, number>,
    types: records.reduce<Record<string, number>>((a, e) => {
      const t = activityType(e); a[t] = (a[t] ?? 0) + 1; return a
    }, {}),
    errors: operations.filter(e => outcome(e) === 'error').length
  }
}
export function formatDuration(ms: number) {
  if (ms < 1000) return Math.round(ms) + 'ms'
  const seconds = ms / 1000
  if (seconds < 60) return Number(seconds.toFixed(3)) + 's'
  return Math.floor(seconds / 60) + 'm ' + Number((seconds % 60).toFixed(3)) + 's'
}
