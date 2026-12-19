import type { AgentEvent } from './session'
import type { ToolStep } from './tool-record'

export type Scope = 'all' | 'tools' | 'commands' | 'files'
export type Outcome = 'success' | 'error' | 'result' | 'missing'
export type FileFilter = 'all' | 'reads' | 'changes' | 'sensitive'
export const toolEvent = (event: AgentEvent) => event.kind === 'Tool call' || event.kind === 'Command'
export function toolNames(event: AgentEvent): string[] {
  return event.steps?.length ? event.steps.map(step => step.name) : toolEvent(event) ? [event.title] : []
}
export function outcome(event: AgentEvent): Outcome {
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
export const fileEvent = (event: AgentEvent) => !!event.access?.length || !!event.steps?.some(step =>
  ['read', 'read_file', 'view_file', 'edit', 'multiedit', 'write', 'apply_patch', 'create_file', 'delete_file'].includes(step.name.toLowerCase()))
export function inScope(event: AgentEvent, scope: Scope) {
  return scope === 'all' || (toolEvent(event) && (scope === 'tools' || (scope === 'commands' ? commandEvent(event) : fileEvent(event))))
}
export function eventLabel(event: AgentEvent): string {
  if (!toolEvent(event)) return event.kind === 'User request' ? 'User message' : 'Assistant message'
  if (event.access?.length) {
    const a = event.access[0]
    return a.operation + ' · ' + a.target
  }
  if (event.steps?.length === 1) return event.steps[0].label
  if (event.steps && event.steps.length > 1) return event.steps.length + ' tool requests'
  return event.title || 'Tool request'
}
export function matchesFile(event: AgentEvent, filter: FileFilter) {
  if (filter === 'all') return true
  return !!event.access?.some(a => filter === 'reads' ? a.operation === 'Read'
    : filter === 'changes' ? a.operation !== 'Read' : a.sensitive)
}
export function searchable(event: AgentEvent) {
  return [eventLabel(event), event.kind, event.input, event.result, ...toolNames(event),
    ...(event.steps ?? []).map(step => step.request)].filter(Boolean).join('\n').toLowerCase()
}
