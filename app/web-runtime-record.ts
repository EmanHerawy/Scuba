import { webCallTargets, webResultTargets } from './access-records.ts'
import { directStep } from './tool-record.ts'
import type { AgentEvent } from './session.ts'

const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const millis = (v: unknown): number | undefined => typeof v === 'number' && Number.isSafeInteger(v)
  && v >= 0 && v <= 8640000000000000 ? v : undefined

// Codex may record a structured web.search extension alongside a code-mode request.
// Returned search results are evidence of search output, not of a page visit.
export function webRuntimeRecord(payload: Record<string, unknown>, key: number, at: number): AgentEvent | undefined {
  if (payload.type !== 'item_completed') return
  const item = object(payload.item)
  if (item.type !== 'Extension' || item.kind !== 'web.search' || typeof item.id !== 'string'
    || !/^[A-Za-z0-9_.:-]{1,256}$/.test(item.id)) return
  const action = object(item.action)
  const type = typeof action.type === 'string' ? action.type.toLowerCase().replace(/[_-]/g, '') : ''
  const operation = type === 'openpage' ? 'open' : type === 'findinpage' ? 'find' : type === 'search' ? 'search' : 'other'
  const targets = [...webCallTargets({ ...action, query: action.query ?? item.query }),
    ...(operation === 'search' ? webResultTargets(item.results) : [])]
  const query = targets.find(t => t.action === 'Search')?.query
  const page = targets.find(t => t.action === 'Open' || t.action === 'Find')
  const step = directStep('web_search', query ? { query } : page ? { action: operation, host: page.host, path: page.path } : {})
  const start = millis(payload.started_at_ms), end = millis(payload.completed_at_ms)
  const validInterval = start != null && end != null && start <= end && end <= at
  return { key, sourceId: 'codex-web:' + item.id, kind: 'Tool call', title: 'web_search',
    at: validInterval ? start : at, ...(validInterval ? { requestAt: start, completedAt: end } : {}),
    runtimeRecord: 'web-tool', webRecord: { action: operation, ...(Array.isArray(item.results) ? { resultCount: item.results.length } : {}) },
    input: step.request, steps: [step], ...(targets.length ? { webTargets: targets } : {}) }
}
