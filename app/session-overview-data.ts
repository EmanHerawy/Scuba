import type { AgentEvent, Session } from './session'
import type { FileAccess } from './access.ts'
import { commandEvent, outcome, toolEvent, toolNames } from './activity-filters.ts'
import { eventIdentity } from './aquarium-selection.ts'

export type EventRef = { key: number; at: number; identity?: string; sourceId?: string }
export const eventRef = (event: AgentEvent): EventRef => ({ key: event.key, at: event.at,
  identity: eventIdentity(event), sourceId: event.sourceId })
export const sameEvent = (event: AgentEvent, ref?: EventRef | null) =>
  !!ref && ((event.key === ref.key && event.at === ref.at && (!ref.identity || eventIdentity(event) === ref.identity))
    || (!!ref.sourceId && event.sourceId === ref.sourceId && eventIdentity(event) === ref.identity))

// Keep the same retained collection in every session view.
export function sessionRecords(session: Session): AgentEvent[] {
  const unique = new Map<string, AgentEvent>()
  for (const event of session.timelineEvents ?? session.events) {
    unique.set(event.key + ':' + event.at, event)
  }
  return [...unique.values()].sort((a, b) => b.at - a.at || b.key - a.key)
}

export type UsedTool = { name: string; calls: number; errors: number; last: number; events: AgentEvent[] }
export function capabilities(records: AgentEvent[]) {
  const tools = new Map<string, UsedTool>(), mcp = new Map<string, UsedTool>()
  const add = (map: Map<string, UsedTool>, name: string, event: AgentEvent) => {
    if (!name) return
    const row = map.get(name) ?? { name, calls: 0, errors: 0, last: 0, events: [] }
    row.calls++; row.errors += Number(outcome(event) === 'error')
    row.last = Math.max(row.last, event.at); row.events.push(event); map.set(name, row)
  }
  for (const event of records) {
    if (!toolEvent(event) || event.search?.standalone || event.runtimeRecord) continue
    const names = event.codeMode ? ['exec (code mode)'] : toolNames(event)
    // A code block can mention many calls without proving they ran.
    for (const name of new Set(names)) {
      add(tools, name, event)
      if (!event.codeMode && (event.mcp || /^mcp(?:__|[._-])/i.test(name))) {
        add(mcp, event.mcp ? event.mcp.server + ' · ' + event.mcp.tool : name.replace(/^mcp(?:__|[._-])/i, '').split('__').join(' · '), event)
      }
    }
  }
  const sorted = (rows: Map<string, UsedTool>) => [...rows.values()].sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
  return { tools: sorted(tools), mcp: sorted(mcp) }
}

export type FolderEntry = { event: AgentEvent; access: FileAccess; reported: boolean }
export type FolderGroup = {
  key: string; label: string; scope: 'primary' | 'outside' | 'unknown'
  entries: FolderEntry[]; counts: Record<FileAccess['operation'], number>; requests: number
}
export function folderGroups(records: AgentEvent[]): FolderGroup[] {
  const groups = new Map<string, FolderGroup>()
  for (const event of records) for (const access of event.access ?? []) {
    const folder = access.sensitive ? undefined : access.folder
    const scope = folder?.scope ?? 'unknown'
    const label = folder?.path ?? 'Location unknown'
    const key = scope + ':' + label
    const group = groups.get(key) ?? { key, label, scope, entries: [], counts: { Read: 0, Edit: 0, Change: 0 }, requests: 0 }
    // A result on submitted code or a shell request does not prove a file operation.
    const reported = event.fileChangeStatus ? access.reportedChange === true && event.fileChangeStatus === 'completed'
      : outcome(event) === 'success' && !event.codeMode && !access.inferred && !commandEvent(event)
    group.entries.push({ event, access, reported })
    if (reported) group.counts[access.operation]++
    else group.requests++
    groups.set(key, group)
  }
  const order = { primary: 0, outside: 1, unknown: 2 }
  return [...groups.values()].sort((a, b) => order[a.scope] - order[b.scope] || a.label.localeCompare(b.label)
    || a.key.localeCompare(b.key))
}

export function usage(records: AgentEvent[]) {
  const requests = records.filter(event => toolEvent(event) && !event.search?.standalone && !event.runtimeRecord)
  const commands = records.filter(event => toolEvent(event) && !event.codeMode && commandEvent(event))
  return {
    user: records.filter(event => event.kind === 'User request').length,
    tools: requests.length,
    commands: commands.length,
    errors: records.filter(event => toolEvent(event) && !event.search?.standalone && outcome(event) === 'error').length
  }
}

export const scriptCommandResults = (records: AgentEvent[]) => records.filter(event =>
  event.codeMode && event.reportedByCode && event.execution && commandEvent(event)).length
