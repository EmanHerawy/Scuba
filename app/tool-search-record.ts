import { directStep, displayText } from './tool-record.ts'
import type { AgentEvent } from './session.ts'

export type ToolSearchEvidence = {
  execution?: 'client' | 'server'
  status: 'requested' | 'completed' | 'failed' | 'unknown'
  standalone: boolean
  definitions?: number
  names?: string[]
  namesLimited?: boolean
  reportedByCode?: boolean
}

const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
const identifier = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9_.-]{1,128}$/.test(v) && displayText(v) === v

export function searchRecord(rowType: unknown, payload: Record<string, unknown>) {
  if (rowType !== 'response_item' || (payload.type !== 'tool_search_call' && payload.type !== 'tool_search_output')) return
  const callId = typeof payload.call_id === 'string' && payload.call_id.length > 0 && payload.call_id.length <= 256
    ? payload.call_id : undefined
  const id = typeof payload.id === 'string' && payload.id.length > 0 && payload.id.length <= 256 ? payload.id : undefined
  const execution: ToolSearchEvidence['execution'] = payload.execution === 'client' || payload.execution === 'server' ? payload.execution : undefined
  return { output: payload.type === 'tool_search_output', callId, id, execution, payload }
}

export function searchRequest(event: AgentEvent, payload: Record<string, unknown>, execution: ToolSearchEvidence['execution']) {
  const step = directStep('tool_search', payload.arguments)
  let args = payload.arguments
  if (typeof args === 'string') { try { args = JSON.parse(args) } catch { /* keep the literal text */ } }
  const fields = object(args)
  const query = typeof fields.query === 'string' ? fields.query : typeof fields.goal === 'string' ? fields.goal
    : Array.isArray(fields.paths) ? fields.paths.filter((v): v is string => typeof v === 'string').join(' · ') : ''
  if (query && !step.sensitive) step.preview = displayText(query, 200)
  event.title = 'Tool search'
  event.input = step.sensitive ? '[content hidden]' : step.request
  event.steps = [step]
  const previous = event.search
  event.search = previous ? { ...previous, execution: execution ?? previous.execution, standalone: false }
    : { execution, status: payload.status === 'failed' ? 'failed' : 'requested', standalone: false }
  if (step.sensitive && previous) {
    event.search.names = []
    event.search.namesLimited = true
    if (event.result !== undefined) event.result = '[content hidden]'
  }
  if (payload.status === 'failed' && !previous) event.failed = true
}

export function searchResult(event: AgentEvent, payload: Record<string, unknown>,
  execution: ToolSearchEvidence['execution'], standalone: boolean, at: number) {
  const status = payload.status === 'completed' ? 'completed' : payload.status === 'failed' ? 'failed' : 'unknown'
  const tools = Array.isArray(payload.tools) ? payload.tools : undefined
  const hidden = event.steps?.some(step => step.sensitive) || event.input === '[content hidden]'
  const names: string[] = []
  let namesLimited = false
  if (tools && !hidden) {
    const add = (name: string) => { if (names.length < 100) names.push(name); else namesLimited = true }
    for (const value of tools) {
      const tool = object(value)
      if (!identifier(tool.name)) { namesLimited = true; continue }
      if (tool.type === 'namespace' && Array.isArray(tool.tools) && tool.tools.length) {
        for (const child of tool.tools) {
          const name = object(child).name
          if (identifier(name)) add(tool.name + ' · ' + name)
          else namesLimited = true
        }
      } else add(tool.name)
    }
  }
  event.search = { execution: execution ?? event.search?.execution, status, standalone,
    ...(tools ? { definitions: tools.length, names, namesLimited: namesLimited || !!hidden } : {}) }
  if (tools) event.result = hidden ? '[content hidden]' : names.join('\n') || (tools.length ? '[Names unavailable]' : '[No definitions returned]')
  if (status === 'failed') event.failed = true
  else if (status === 'completed') event.failed = false
  event.completedAt = at
}

// Code-mode output is authored by the submitted script. A recognizable
// printed result can be summarized, but it cannot confirm an invocation.
export function codeSearchResult(event: AgentEvent, at: number) {
  if (!event.codeMode || event.steps?.length !== 1 || event.steps[0].name !== 'tool_search'
    || event.steps[0].sensitive || typeof event.result !== 'string') return
  let data: Record<string, unknown>
  try { data = object(JSON.parse(event.result)) } catch { return }
  if (!Array.isArray(data.tools)) return
  const printed = event.result
  searchResult(event, { tools: data.tools }, undefined, false, at)
  if (event.search) event.search.reportedByCode = true
  event.result = printed
}
