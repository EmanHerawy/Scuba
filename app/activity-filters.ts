import type { AgentEvent } from './session'
import type { ToolStep } from './tool-record'

export type Outcome = 'success' | 'error' | 'result' | 'missing'
export const toolEvent = (event: AgentEvent) => event.kind === 'Tool call' || event.kind === 'Command'
export function toolNames(event: AgentEvent): string[] {
  if (event.search) return ['tool_search']
  return event.steps?.length ? event.steps.map(step => step.name) : toolEvent(event) ? [event.title] : []
}
export function outcome(event: AgentEvent): Outcome {
  if (event.webRecord) return 'result'
  if (event.fileChangeStatus === 'failed') return 'error'
  if (event.fileChangeStatus === 'completed') return 'success'
  if (event.fileChangeStatus === 'declined' || event.fileChangeStatus === 'unknown') return 'missing'
  if (event.commandStatus === 'declined') return 'missing'
  if (event.failed === true || (event.execution && event.exit !== 0)) return 'error'
  if (event.execution || event.failed === false) return 'success'
  return event.result !== undefined ? 'result' : 'missing'
}
export const outcomeLabel: Record<Outcome, string> = {
  success: 'Success reported', error: 'Error reported', result: 'Result recorded', missing: 'No result recorded'
}
const shellNames = ['exec_command', 'shell', 'shell_command', 'bash']
export const shellStep = (step: ToolStep) => shellNames.includes(step.name.toLowerCase())
export const commandEvent = (event: AgentEvent) => event.kind === 'Command' || !!event.steps?.some(shellStep)
export function eventLabel(event: AgentEvent): string {
  if (!toolEvent(event)) return event.kind === 'User request' ? 'User message' : 'Assistant message'
  if (event.search) return event.search.standalone ? 'Tool search results' : 'Tool search'
  if (event.access?.length) {
    const a = event.access[0]
    return a.operation + ' · ' + a.target
  }
  if (event.steps?.length === 1) return event.steps[0].label
  if (event.steps && event.steps.length > 1) return event.steps.length + ' tool requests'
  return event.title || 'Tool request'
}
export function searchable(event: AgentEvent) {
  return [eventLabel(event), event.kind, event.input, event.result, ...toolNames(event),
    ...(event.steps ?? []).map(step => step.request)].filter(Boolean).join('\n').toLowerCase()
}
