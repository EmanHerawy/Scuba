import type { AgentEvent, Session } from './session'
import { eventIdentity } from './aquarium-selection.ts'
import type { ToolStep } from './tool-record'
import type { FileAccess } from './access.ts'
import { sensitiveReasonLabels } from './access.ts'
import { activityStatus, activityType } from './activity-presentation.ts'
import type { ActivityType } from './activity-presentation'
import { eventLabel, shellStep, toolEvent } from './activity-filters.ts'

export type AquariumNode = {
  id: string; index: number; x: number; y: number; at: number; depth: number; turn: number
  type: ActivityType; label: string; summary: string; status?: string; inferred: boolean
  outcome?: { label: string; tone: 'success' | 'error' | 'neutral' }
  grouped?: boolean
  sourceKey: number; identity: string; part: string
}
export type AquariumEdge = {
  from: AquariumNode; to: AquariumNode; inferred: boolean; kind: 'order' | 'branch'
}
export type AquariumGraph = {
  nodes: AquariumNode[]; edges: AquariumEdge[]; ticks: { x: number; at: number }[]
  width: number; height: number; latest: number
}

const short = (value: string, limit: number) => {
  const text = value.replace(/\s+/g, ' ').trim()
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text
}

function stepEvent(event: AgentEvent, step: ToolStep): AgentEvent {
  return { ...event, steps: [step], access: step.access, codeMode: false }
}

function visualType(event: AgentEvent): ActivityType {
  if (event.codeMode) return 'tool'
  if (toolEvent(event) && (event.kind === 'Command' || event.steps?.some(shellStep))) return 'command'
  return activityType(event)
}

function fileLabel(access: FileAccess) {
  return (access.operation === 'Read' ? 'Read' : access.operation === 'Edit' ? 'Edit' : 'Change')
    + ' · ' + (access.sensitive ? 'path hidden' : access.target)
}

function fileSummary(access: FileAccess) {
  if (!access.sensitive) return fileLabel(access) + ' requested. The record does not establish file access or changes.'
  const reason = access.sensitivityReason ? sensitiveReasonLabels[access.sensitivityReason] : 'Path-name rule'
  return 'Path hidden by name rule · ' + reason + '. Contents were not inspected. Access is unverified.'
}

function mcpName(event: AgentEvent) {
  if (event.mcp) return event.mcp.server + ' · ' + event.mcp.tool
  const name = event.steps?.find(step => /^mcp(?:__|[._-])/i.test(step.name))?.name ?? event.title
  return name.replace(/^mcp(?:__|[._-])/i, '').split(/__|\./).join(' · ')
}

function commandOutcome(event: AgentEvent): AquariumNode['outcome'] {
  if (event.search?.reportedByCode) return { label: 'Code-reported result', tone: 'neutral' }
  if (event.search) {
    if (event.search.status === 'completed') return { label: 'Completed', tone: 'success' }
    if (event.search.status === 'failed') return { label: 'Search error reported', tone: 'error' }
    return undefined
  }
  if (event.mcp) {
    if (event.mcp.status === 'failed') return { label: 'MCP error reported', tone: 'error' }
    if (event.mcp.status === 'completed') return { label: 'Completed', tone: 'success' }
    if (event.mcp.status === 'declined') return { label: 'Declined', tone: 'neutral' }
    return undefined
  }
  if (event.codeMode || visualType(event) !== 'command') return undefined
  if (event.execution && event.exit != null) return {
    label: 'Exit ' + event.exit + (event.reportedByCode ? ' reported' : ''),
    tone: event.exit === 0 ? 'success' : 'error'
  }
  if (event.failed) return { label: 'Error reported', tone: 'error' }
  if (event.result !== undefined) return { label: 'Result recorded', tone: 'neutral' }
  return undefined
}

function label(event: AgentEvent) {
  if (event.codeMode) return 'Code request'
  if (event.kind === 'User request') return 'User message'
  if (event.kind === 'Assistant response') return 'Model response'
  if (event.search) return event.search.standalone ? 'Tool search results' : 'Tool search'
  const access = event.access?.[0]
  if (visualType(event) !== 'command' && access) return fileLabel(access)
  if (visualType(event) === 'command') {
    const hint = event.steps?.find(shellStep)?.label
    return hint?.startsWith('Shell · ') ? hint : event.commandHint ? 'Shell · ' + event.commandHint : 'Shell command'
  }
  if (visualType(event) === 'discovery') return 'Tool search'
  if (visualType(event) === 'mcp') return 'MCP · ' + mcpName(event)
  return eventLabel(event)
}

function summary(event: AgentEvent) {
  if (event.codeMode) return 'Tool requests found in submitted code.'
  if (!toolEvent(event)) return short(event.input || 'Message text unavailable.', 150)
  if (event.search?.reportedByCode) return 'Tool search result printed by code. Invocation is unverified.'
  if (visualType(event) === 'discovery' && event.steps?.some(step => step.inferred))
    return 'Search found in submitted code. Execution and returned definitions are unverified.'
  if (event.search) return event.search.definitions !== undefined
    ? event.search.definitions + ' returned entries. Discovery does not establish tool execution.'
    : short(event.input || 'Search arguments unavailable.', 150)
  if (visualType(event) !== 'command' && event.access?.length) return fileSummary(event.access[0])
  if (event.access?.some(item => item.sensitive) || event.steps?.some(item => item.sensitive)) {
    const access = event.access?.find(item => item.sensitive)
    return access ? fileSummary(access) : 'Request text matched a credential or path pattern. Details are hidden.'
  }
  if (visualType(event) === 'mcp') return (event.mcp ? 'MCP runtime record: ' : 'MCP tool requested: ') + mcpName(event) + '.'
  return short(event.steps?.[0]?.preview || event.title || 'Tool request', 150)
}

// Time order is recorded. Transcript links and inferred turn grouping are kept
// separate from the route so the drawing never presents grouping as causation.
export function aquariumGraph(session: Session): AquariumGraph {
  const events = [...(session.timelineEvents ?? session.events)]
    .filter(event => Number.isFinite(event.at))
    .sort((a, b) => a.at - b.at || a.key - b.key)
  const nodes: AquariumNode[] = [], edges: AquariumEdge[] = [], ticks: AquariumGraph['ticks'] = []
  const byKey = new Map<number, AquariumNode>()
  let base = 95, turn = 0, maxDepth = 0, height = 420, latest = 0
  let user: AquariumNode | undefined, model: AquariumNode | undefined
  let previousEvent: AgentEvent | undefined, sourceEvent: AgentEvent, sourceIdentity = ''
  let fileIndex = 0
  const level = 132
  function add(node: Omit<AquariumNode, 'index' | 'turn' | 'sourceKey' | 'identity' | 'part'> & { part?: string }, parent?: AquariumNode, grouped = false) {
    const next = { ...node, sourceKey: sourceEvent.key, identity: sourceIdentity,
      part: node.part ?? 'record', turn, index: nodes.length, ...(grouped ? { grouped: true } : {}) }
    const previous = nodes.at(-1)
    if (previous) edges.push({ from: previous, to: next, kind: 'order', inferred: previous.inferred || next.inferred })
    if (parent && parent !== previous) edges.push({ from: parent, to: next, kind: 'branch', inferred: grouped || next.inferred })
    nodes.push(next)
    maxDepth = Math.max(maxDepth, next.depth)
    height = Math.max(height, next.y + 115)
    return next
  }
  for (const event of events) {
    sourceEvent = event
    sourceIdentity = eventIdentity(event)
    fileIndex = 0
    if (event.kind === 'User request' && nodes.length) {
      base += maxDepth * level + 205
      turn++
      maxDepth = 0
      user = undefined
      model = undefined
      byKey.clear()
    }
    const explicit = event.parentKey === undefined ? undefined : byKey.get(event.parentKey)
    const isTool = toolEvent(event)
    const parent = isTool ? (explicit && (explicit.type === 'assistant' || explicit.type === 'user') ? explicit : model ?? user) : undefined
    const depth = event.kind === 'User request' ? 0
      : event.kind === 'Assistant response' ? (user ? 1 : 0)
      : parent ? parent.depth + 1 : 0
    const elapsed = previousEvent ? Math.max(0, (event.at - previousEvent.at) / 1000) : 0
    const last = nodes.at(-1)
    const x = last ? last.x + Math.max(225, Math.min(380, 170 + elapsed * 3)) : 220
    const current = add({
      id: session.id + ':' + event.key + ':' + event.at, x, y: base + depth * level, at: event.at, depth,
      type: visualType(event), label: short(label(event), 27), summary: summary(event),
      status: event.access?.length && ['read', 'change'].includes(visualType(event))
        ? 'Session request · access unverified · ' + activityStatus(event) : activityStatus(event),
      outcome: commandOutcome(event), inferred: false
    }, parent, !!parent && parent !== explicit)
    byKey.set(event.key, current)
    if (event.kind === 'User request') user = current
    if (event.kind === 'Assistant response') model = current
    ticks.push({ x, at: event.at })
    latest = current.index

    const addFile = (owner: AquariumNode, access: FileAccess, reason: string, inferred = true) => {
      const child = add({
        id: current.id + ':file:' + fileIndex, part: 'file:' + fileIndex++, x: (nodes.at(-1)?.x ?? x) + 175, y: base + (owner.depth + 1) * level,
        at: event.at, depth: owner.depth + 1, type: access.operation === 'Read' ? 'read' : 'change',
        label: short(fileLabel(access), 27), summary: fileSummary(access), status: reason, inferred
      }, owner)
      return child
    }
    if (event.codeMode) {
      for (const [index, step] of (event.steps ?? []).entries()) {
        const sub = stepEvent(event, step)
        const child = add({
          id: current.id + ':step:' + index, part: 'step:' + index, x: (nodes.at(-1)?.x ?? x) + 175, y: base + (depth + 1) * level,
          at: event.at, depth: depth + 1, type: visualType(sub), label: short(label(sub), 27),
          summary: summary(sub), status: 'Found in code · execution unverified', inferred: true
        }, current)
        if (visualType(sub) === 'command') for (const access of step.access) {
          addFile(child, access, 'Inferred from code and command text · access unverified')
        }
      }
    } else if (visualType(event) === 'command') {
      for (const access of event.access ?? []) addFile(current, access, 'Inferred from command text · access unverified')
    } else if (event.access && event.access.length > 1) {
      for (const access of event.access.slice(1)) addFile(current, access, 'File request · access unverified', !!access.inferred)
    }
    previousEvent = event
  }
  return { nodes, edges, ticks, latest, width: Math.max(640, (nodes.at(-1)?.x ?? 0) + 180), height }
}
