import { directStep, displayText } from './tool-record.ts'
import type { AgentEvent } from './session.ts'

export type McpStatus = 'in_progress' | 'completed' | 'failed' | 'declined' | 'unknown'
export type McpEvidence = { server: string; tool: string; status: McpStatus; durationMs?: number }
type McpRecord = McpEvidence & { id: string; args: unknown; result?: unknown; error?: unknown }

const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const validName = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(v)
const validId = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(v)

// Newer function-call records can carry the server in a namespace.
export function mcpRequestName(payload: Record<string, unknown>): string | undefined {
  if (typeof payload.namespace !== 'string' || !validName(payload.name)) return
  const namespace = /^mcp__([A-Za-z0-9_.-]{1,128})$/i.exec(payload.namespace)
  const tool = payload.name
  if (!namespace || !validName(tool) || /^mcp__/i.test(tool)) return
  return 'mcp__' + namespace[1] + '__' + tool
}

function statusOf(value: unknown): McpStatus {
  if (typeof value !== 'string') return 'unknown'
  switch (value.toLowerCase().replace(/[_-]/g, '')) {
    case 'inprogress': return 'in_progress'
    case 'completed': return 'completed'
    case 'failed': return 'failed'
    case 'declined': return 'declined'
    default: return 'unknown'
  }
}

function durationMs(value: unknown): number | undefined {
  const d = object(value)
  if (typeof d.secs !== 'number' || !Number.isSafeInteger(d.secs) || d.secs < 0
    || typeof d.nanos !== 'number' || !Number.isInteger(d.nanos) || d.nanos < 0 || d.nanos >= 1e9) return
  const ms = d.secs * 1000 + d.nanos / 1e6
  return Number.isSafeInteger(Math.round(ms)) ? Math.round(ms) : undefined
}

// Codex can write both item events and legacy MCP events for one call.
// Only an explicit call ID links them. Names and timestamps are insufficient.
export function readMcpRecord(rowType: unknown, payload: Record<string, unknown>): McpRecord | undefined {
  if (rowType !== 'event_msg') return
  let id: unknown, server: unknown, tool: unknown, args: unknown, status: McpStatus = 'unknown'
  let result: unknown, error: unknown, duration: unknown
  if (payload.type === 'item_started' || payload.type === 'item_completed') {
    const item = object(payload.item)
    if (item.type !== 'McpToolCall') return
    ;({ id, server, tool, arguments: args, result, error, duration } = item)
    status = statusOf(item.status)
    if (status === 'unknown' && payload.type === 'item_started') status = 'in_progress'
  } else if (payload.type === 'mcp_tool_call_begin' || payload.type === 'mcp_tool_call_end') {
    const invocation = object(payload.invocation)
    id = payload.call_id; server = invocation.server; tool = invocation.tool; args = invocation.arguments
    status = payload.type === 'mcp_tool_call_begin' ? 'in_progress' : 'unknown'
    if (payload.type === 'mcp_tool_call_end') {
      const wrapped = object(payload.result)
      if (Object.hasOwn(wrapped, 'Ok')) { result = wrapped.Ok; status = 'completed' }
      else if (Object.hasOwn(wrapped, 'Err')) { error = wrapped.Err; status = 'failed' }
      duration = payload.duration
    }
  } else return
  if (!validId(id) || !validName(server) || !validName(tool)) return
  if (error != null || object(result).isError === true || object(result).is_error === true) status = 'failed'
  return { id, server, tool, args, status, ...(result != null ? { result } : {}),
    ...(error != null ? { error } : {}), ...(durationMs(duration) !== undefined ? { durationMs: durationMs(duration) } : {}) }
}

function resultText(value: unknown): string {
  if (typeof value === 'string') return displayText(value)
  const data = object(value)
  if (typeof data.message === 'string') return displayText(data.message)
  const parts = Array.isArray(data.content) ? data.content.map(object).map(part =>
    part.type === 'text' && typeof part.text === 'string' ? displayText(part.text) :
      typeof part.type === 'string' ? '[Non-text content: ' + displayText(part.type, 40) + ']' : ''
  ).filter(Boolean) : []
  if (data.structuredContent !== undefined) parts.push(displayText(JSON.stringify(data.structuredContent, null, 2)))
  return displayText(parts.join('\n')) || '[Result recorded, text unavailable]'
}

// Restored runtime items may omit arguments. Keep the original request and
// never make a previously sensitive request or result visible again.
export function updateMcpArguments(event: AgentEvent, args: unknown) {
  const previous = event.steps?.[0]
  if (args == null && previous) return
  const step = directStep(event.title, args)
  if (previous?.sensitive) {
    step.sensitive = true
    step.request = step.preview = '[Request hidden]'
  }
  event.steps = [step]
  event.input = step.sensitive ? '[content hidden]' : step.request
  if (step.sensitive && event.result !== undefined) event.result = '[content hidden]'
}

export function applyMcpRecord(event: AgentEvent, record: McpRecord, at: number) {
  // A delayed start must never replace an already recorded terminal result.
  const terminal = (status: McpStatus) => status === 'completed' || status === 'failed' || status === 'declined'
  if (event.mcp && terminal(event.mcp.status) && (!terminal(record.status)
    || ((event.mcp.status === 'failed' || event.mcp.status === 'declined') && record.status === 'completed'))) {
    updateMcpArguments(event, record.args)
    return
  }
  const previousDuration = event.mcp?.durationMs
  const name = 'mcp__' + record.server + '__' + record.tool
  event.title = name
  updateMcpArguments(event, record.args)
  const step = event.steps![0]
  const duration = record.durationMs ?? previousDuration
  event.mcp = { server: record.server, tool: record.tool, status: record.status,
    ...(duration !== undefined ? { durationMs: duration } : {}) }
  if (record.result !== undefined || record.error !== undefined) {
    event.result = step.sensitive ? '[content hidden]' : resultText(record.error ?? record.result)
  }
  if (terminal(record.status)) event.completedAt ??= at
  if (record.status === 'failed') event.failed = true
  else if (record.status === 'completed') event.failed = false
}
