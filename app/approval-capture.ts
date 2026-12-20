import type { AgentEvent, ApprovalEvidence, Session } from './session.ts'
import { threadId } from './session-runtime-evidence.ts'

export type ApprovalCapture = {
  captureId: string; threadId: string; method: string; requestedAt: number
  turnId?: string | null; itemId?: string | null; decision: string
  respondedAt?: number | null; waitMs?: number | null
}
const methods = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval', 'mcpServer/elicitation/request'])
const decisions = new Set(['pending', 'accept', 'acceptForSession', 'acceptForTurn', 'acceptWithRule', 'decline', 'cancel', 'noGrant', 'unknown', 'cleared', 'clientError'])
const itemId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(v)
const time = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1e12 && v < 1e13
function evidence(c: ApprovalCapture): ApprovalEvidence {
  const decision = ['accept', 'acceptForSession', 'acceptForTurn', 'acceptWithRule'].includes(c.decision) ? 'Approved'
    : c.decision === 'decline' ? 'Denied' : c.decision === 'noGrant' ? 'No grant'
    : c.decision === 'cancel' ? 'Cancelled' : c.decision === 'pending' ? 'Pending' : 'Unknown'
  return { decision, actor: 'App Server client', method: c.method, source: 'App Server client capture',
    requestAt: c.requestedAt, ...(time(c.respondedAt) ? { decisionAt: c.respondedAt } : {}),
    ...(c.decision === 'accept' ? { lifetime: 'Once' } : c.decision === 'acceptForSession' ? { lifetime: 'Session' }
      : c.decision === 'acceptForTurn' ? { lifetime: 'Turn' } : c.decision === 'acceptWithRule' ? { lifetime: 'Rule amendment' } : {}),
    ...(typeof c.waitMs === 'number' && Number.isSafeInteger(c.waitMs) && c.waitMs >= 0 && c.waitMs <= 604800000
      ? { clientWaitMs: c.waitMs, clock: 'App Server client monotonic' } : {}),
    captureDecision: c.decision }
}
function matches(e: AgentEvent, id: string) {
  return e.runtimeItemId === id || e.sourceId === 'codex-call:' + id ||
    e.sourceId === 'codex-runtime:CommandExecution:' + id || e.sourceId === 'codex-runtime:FileChange:' + id
}
// An exact unique item ID is required. Unlinked requests remain visible at session scope.
export function applyApprovalCaptures(session: Session, raw: ApprovalCapture[] = []) {
  if (session.provider !== 'Codex CLI') return
  const seen = new Set<string>()
  const captures = raw.filter(c => c && threadId(c.captureId) && threadId(c.threadId) === session.id.toLowerCase()
    && methods.has(c.method) && decisions.has(c.decision) && time(c.requestedAt) && !seen.has(c.captureId)
    && (seen.add(c.captureId), true)).slice(0, 1024).sort((a, b) => a.requestedAt - b.requestedAt)
  session.approvalCaptures = captures
  session.unlinkedApprovals = []
  const events = [...new Set([...(session.timelineEvents ?? []), ...session.events])]
  for (const capture of captures) {
    const candidates = itemId(capture.itemId) ? events.filter(e => matches(e, capture.itemId!)) : []
    if (candidates.length !== 1) { session.unlinkedApprovals.push(capture); continue }
    const e = candidates[0]
    ;(e.approvalHistory ??= []).push(evidence(capture))
    e.approvalEvidence = e.approvalHistory[e.approvalHistory.length - 1]
  }
}
export function captureLabel(c: ApprovalCapture) {
  return ({ accept: 'Accepted once', acceptForSession: 'Accepted for session', acceptForTurn: 'Accepted for turn',
    acceptWithRule: 'Accepted with rule amendment', decline: 'Declined',
    cancel: 'Cancelled', pending: 'Pending', noGrant: 'No permission granted', cleared: 'Request cleared',
    clientError: 'Client error', unknown: 'Decision unavailable' } as Record<string, string>)[c.decision] ?? 'Decision unavailable'
}
