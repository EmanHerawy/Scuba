import type { AgentEvent } from './session'
import type { ToolStep } from './tool-record'
import { outcome, toolEvent } from './activity-filters.ts'

export type ActivityType = 'read' | 'change' | 'command' | 'mcp' | 'web' | 'tool' | 'user' | 'assistant'
export const activityTypes: { type: ActivityType; label: string; singular: string }[] = [
  { type: 'read', label: 'File reads', singular: 'File read' },
  { type: 'change', label: 'File changes', singular: 'File change' },
  { type: 'command', label: 'Commands', singular: 'Command' },
  { type: 'mcp', label: 'MCP', singular: 'MCP tool' },
  { type: 'web', label: 'Web tools', singular: 'Web tool' },
  { type: 'tool', label: 'Other tools', singular: 'Tool request' },
  { type: 'user', label: 'User messages', singular: 'User message' },
  { type: 'assistant', label: 'Assistant messages', singular: 'Assistant message' }
]
export const breakdownTypes = activityTypes.slice(0, 6)
const shells = ['exec_command', 'shell', 'shell_command', 'bash']
const reads = ['read', 'read_file', 'view_file']
const changes = ['edit', 'multiedit', 'notebookedit', 'write', 'apply_patch', 'create_file', 'delete_file']

function stepType(step: ToolStep): ActivityType {
  if (step.access.length) return step.access.some(a => a.operation !== 'Read') ? 'change' : 'read'
  const name = step.name.toLowerCase()
  if (reads.includes(name)) return 'read'
  if (changes.includes(name)) return 'change'
  if (shells.includes(name)) return 'command'
  if (/^mcp(?:__|[._-])/.test(name)) return 'mcp'
  if (['web__run', 'web.run', 'web_search', 'websearch', 'webfetch', 'web_fetch'].includes(name)) return 'web'
  return 'tool'
}

export function activityType(event: AgentEvent): ActivityType {
  if (event.kind === 'User request') return 'user'
  if (event.kind === 'Assistant response') return 'assistant'
  if (event.steps?.length) {
    const types = new Set(event.steps.map(stepType))
    return types.size === 1 ? [...types][0] : 'tool'
  }
  if (event.access?.length) return event.access.some(a => a.operation !== 'Read') ? 'change' : 'read'
  return event.kind === 'Command' ? 'command' : 'tool'
}

export function activityTitle(event: AgentEvent) {
  const type = activityType(event)
  if (toolEvent(event) && (event.steps?.length ?? 0) > 1) return event.steps!.length + ' tool requests'
  return activityTypes.find(item => item.type === type)!.singular
}

export function activityPreview(event: AgentEvent) {
  if (!toolEvent(event)) return event.input
  if (event.access?.length) {
    const target = event.access[0].target
    return target + (event.access.length > 1 ? ' · +' + (event.access.length - 1) + ' targets' : '')
  }
  const step = event.steps?.[0]
  if (!step) return event.title
  if (activityType(event) === 'mcp') return step.name.replace(/^mcp__/, '').split('__').join(' · ')
  if (activityType(event) === 'tool' && (event.steps?.length ?? 0) > 1)
    return event.steps!.map(s => s.name).join(' · ')
  return step.preview || step.name
}

export function activityStatus(event: AgentEvent): string | undefined {
  if (!toolEvent(event)) return undefined
  if (event.commandStatus === 'declined') return 'Execution declined'
  const status = outcome(event)
  if (event.execution && event.exit != null)
    return 'Exit ' + event.exit + (event.reportedByCode ? ' reported' : '')
  if (status === 'error') return 'Error reported'
  if (status === 'success') return 'No error reported'
  if (status === 'result') return 'Result recorded'
  return 'No result recorded'
}

export function activitySource(event: AgentEvent) {
  return event.codeMode ? 'Session · code request' : toolEvent(event) ? 'Session · tool request' : 'Session record'
}

export function isSensitiveRequest(event: AgentEvent) {
  return !!event.access?.some(a => a.sensitive)
}
