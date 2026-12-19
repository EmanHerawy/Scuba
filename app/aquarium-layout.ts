import type { AgentEvent, Session } from './session'
import type { ToolStep } from './tool-record'
import { activityStatus, activityType } from './activity-presentation.ts'
import type { ActivityType } from './activity-presentation'
import { eventLabel, toolEvent } from './activity-filters.ts'

export type AquariumNode = {
  id: string; index: number; x: number; y: number; at: number; depth: number
  type: ActivityType; label: string; summary: string; status?: string; inferred: boolean
}
export type AquariumEdge = { from: AquariumNode; to: AquariumNode; inferred: boolean }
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

function label(event: AgentEvent, step?: ToolStep) {
  if (step) return eventLabel(stepEvent(event, step))
  if (event.codeMode) return 'Code request'
  if (event.kind === 'User request') return 'User'
  if (event.kind === 'Assistant response') return 'Model'
  return eventLabel(event)
}

function summary(event: AgentEvent, step?: ToolStep) {
  if (step) return step.sensitive ? 'Sensitive request hidden.' : short(step.preview || step.name, 150)
  if (!toolEvent(event)) return short(event.input || 'Message text unavailable.', 150)
  if (event.codeMode) return 'Tool requests found in submitted code.'
  if (event.access?.some(item => item.sensitive) || event.steps?.some(item => item.sensitive)) return 'Sensitive request hidden.'
  return short(event.steps?.[0]?.preview || event.title || 'Tool request', 150)
}

// The session records establish time order. Stacked requests are a visual grouping
// of consecutive tools, and code steps are explicitly marked as inferred.
export function aquariumGraph(session: Session): AquariumGraph {
  const events = [...(session.timelineEvents ?? session.events)]
    .filter(event => Number.isFinite(event.at))
    .sort((a, b) => a.at - b.at || a.key - b.key)
  const nodes: AquariumNode[] = [], edges: AquariumEdge[] = [], ticks: AquariumGraph['ticks'] = []
  let x = 142, base = 120, depth = 0, maxDepth = 0, previousChildren = 0
  let previous: AquariumNode | undefined, previousEvent: AgentEvent | undefined
  let latest = 0
  for (const event of events) {
    if (event.kind === 'User request' && previous) {
      base += maxDepth * 92 + 205
      maxDepth = 0
      depth = 0
    }
    if (previousEvent) {
      const elapsed = Math.max(0, (event.at - previousEvent.at) / 1000)
      // Expand dense records and literal code steps to keep their labels legible.
      x += Math.max(196 + previousChildren * 154, Math.min(510, 160 + elapsed * 7))
    }
    depth = toolEvent(event) ? depth + 1 : 0
    maxDepth = Math.max(maxDepth, depth)
    const current: AquariumNode = {
      id: session.id + ':' + event.key, index: nodes.length, x, y: base + depth * 92,
      at: event.at, depth, type: activityType(event), label: short(label(event), 25),
      summary: summary(event), status: activityStatus(event), inferred: false
    }
    nodes.push(current)
    ticks.push({ x, at: event.at })
    if (previous) edges.push({ from: previous, to: current, inferred: false })
    latest = current.index
    const children = event.codeMode ? event.steps ?? [] : []
    for (const [index, step] of children.entries()) {
      const child: AquariumNode = {
        id: current.id + ':step:' + index, index: nodes.length, x: x + (index + 1) * 154,
        y: base + (depth + 1) * 92, at: event.at, depth: depth + 1,
        type: activityType(stepEvent(event, step)), label: short(label(event, step), 25),
        summary: summary(event, step), status: 'Found in code · execution unverified', inferred: true
      }
      nodes.push(child)
      edges.push({ from: current, to: child, inferred: true })
      maxDepth = Math.max(maxDepth, child.depth)
    }
    previousChildren = children.length
    previous = current
    previousEvent = event
  }
  return {
    nodes, edges, ticks, latest,
    width: Math.max(640, ...nodes.map(node => node.x + 175)),
    height: Math.max(360, base + maxDepth * 92 + 145)
  }
}
