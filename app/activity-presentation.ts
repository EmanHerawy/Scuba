import type { AgentEvent } from './session'
import type { ToolStep } from './tool-record'
import { outcome, toolEvent } from './activity-filters.ts'

export type ActivityType = 'read' | 'change' | 'command' | 'mcp' | 'discovery' | 'subagent' | 'web' | 'tool' | 'user' | 'assistant'
export const activityTypes: { type: ActivityType; label: string; singular: string }[] = [
  { type: 'read', label: 'File reads', singular: 'File read' },
  { type: 'change', label: 'File changes', singular: 'File change' },
  { type: 'command', label: 'Commands', singular: 'Command' },
  { type: 'mcp', label: 'MCP', singular: 'MCP tool' },
  { type: 'discovery', label: 'Tool search records', singular: 'Tool search' },
  { type: 'subagent', label: 'Subagent records', singular: 'Subagent operation' },
  { type: 'web', label: 'Web tools', singular: 'Web tool' },
  { type: 'tool', label: 'Other tools', singular: 'Tool request' },
  { type: 'user', label: 'User messages', singular: 'User message' },
  { type: 'assistant', label: 'Assistant messages', singular: 'Assistant message' }
]
const shells = ['exec_command', 'shell', 'shell_command', 'bash']
const reads = ['read', 'read_file', 'view_file']
const changes = ['edit', 'multiedit', 'notebookedit', 'write', 'apply_patch', 'create_file', 'delete_file']

function stepType(step: ToolStep): ActivityType {
  if (step.access.length) return step.access.some(a => a.operation !== 'Read') ? 'change' : 'read'
  const name = step.name.toLowerCase()
  if (name === 'tool_search') return 'discovery'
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
  if (event.collaboration) return 'subagent'
  if (event.fileChangeStatus) return 'change'
  if (event.runtimeRecord === 'command') return 'command'
  if (event.search) return 'discovery'
  if (event.mcp) return 'mcp'
  // Literal code can contain an MCP call that never ran. A runtime record
  // appears separately when the session actually records the invocation.
  if (event.codeMode && event.steps?.some(step => stepType(step) === 'discovery'))
    return event.steps.length === 1 ? 'discovery' : 'tool'
  if (event.codeMode && event.steps?.some(step => stepType(step) === 'mcp')) return 'tool'
  if (event.steps?.length) {
    const types = new Set(event.steps.map(stepType))
    return types.size === 1 ? [...types][0] : 'tool'
  }
  if (event.access?.length) return event.access.some(a => a.operation !== 'Read') ? 'change' : 'read'
  return event.kind === 'Command' ? 'command' : 'tool'
}

export function activityTitle(event: AgentEvent) {
  if (event.collaboration) return 'Subagent · ' + event.collaboration.tool
  const type = activityType(event)
  if (event.search?.standalone) return 'Tool search results'
  if (event.codeMode && type === 'discovery') return 'Tool search in code'
  if (event.codeMode && event.steps?.some(step => stepType(step) === 'mcp')) return 'Code request'
  if (toolEvent(event) && (event.steps?.length ?? 0) > 1) return event.steps!.length + ' tool requests'
  return activityTypes.find(item => item.type === type)!.singular
}

export function activityPreview(event: AgentEvent) {
  if (event.collaboration) return event.collaboration.receivers.map(r => r.id + ' · ' + r.status).join(', ') || 'No receiver recorded'
  if (!toolEvent(event)) return event.input
  if (event.search?.standalone) return event.search.definitions === undefined ? 'Search output recorded'
    : event.search.definitions + ' returned entries'
  if (event.mcp) return event.mcp.server + ' · ' + event.mcp.tool
  if (event.codeMode && event.steps?.length === 1 && stepType(event.steps[0]) === 'mcp')
    return event.steps[0].name.replace(/^mcp__/, '').split('__').join(' · ') + ' · Possible script request'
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
  if (event.webRecord) return (event.webRecord.action === 'open' ? 'Web page open'
    : event.webRecord.action === 'find' ? 'Web page find'
    : event.webRecord.action === 'search' ? 'Web search' : 'Web tool record') + ' completed (recorded)'
  if (event.collaboration) return 'Operation ' + event.collaboration.status.replaceAll('_', ' ')
  if (event.fileChangeStatus) return event.fileChangeStatus === 'completed' ? 'Change completed (reported)'
    : event.fileChangeStatus === 'failed' ? 'Change failed' : event.fileChangeStatus === 'declined' ? 'Change declined' : 'Change status unavailable'
  if (event.commandStatus === 'declined') return 'Execution declined'
  if (event.search?.reportedByCode) return 'Code-reported result'
  if (event.codeMode && event.steps?.some(step => step.name === 'tool_search'))
    return event.result !== undefined ? 'Code output recorded' : 'Search found in code'
  if (event.search) {
    if (event.search.status === 'requested') return 'Search request recorded'
    if (event.search.status === 'completed') return 'Completed'
    if (event.search.status === 'failed') return 'Search error reported'
    return 'Search status unavailable'
  }
  if (event.mcp) {
    if (event.mcp.status === 'in_progress') return 'In progress at last record'
    if (event.mcp.status === 'declined') return 'Declined'
    if (event.mcp.status === 'failed') return 'MCP error reported'
    if (event.mcp.status === 'completed') return 'Completed'
  }
  const status = outcome(event)
  if (event.execution && event.exit != null)
    return (event.exit === 0 && !event.failed ? 'Command completed' : 'Command failed') + ' (exit code ' + event.exit + ')'
      + (event.reportedByCode ? ' · script report' : '')
  if (status === 'error') return 'Error reported'
  if (status === 'success') return 'No error reported'
  if (status === 'result') return 'Result recorded'
  return 'No result recorded'
}

export function activitySource(event: AgentEvent) {
  if (event.webRecord) return 'Session · web tool record'
  if (event.collaboration) return 'Session · collaboration record'
  if (event.fileChangeStatus) return 'Session · file change record'
  if (event.runtimeRecord === 'command') return 'Session · command execution record'
  if (event.search?.reportedByCode) return 'Session · code-reported search'
  if (event.search) return 'Session · tool search record'
  if (event.mcp) return 'Session · MCP runtime record'
  return event.codeMode ? 'Session · code request' : toolEvent(event) ? 'Session · tool request' : 'Session record'
}
