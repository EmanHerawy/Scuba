import type { AgentEvent, Session } from './session'
import type { AquariumGraph, AquariumNode } from './aquarium-layout'

export type EventRef = { key: number; identity: string; part: string }
// Explicit call IDs survive updates to arguments, titles and results.
export function eventIdentity(event: AgentEvent) {
  if (event.sourceId) return JSON.stringify(['source', event.sourceId])
  return JSON.stringify([event.at, event.kind, event.title, event.input,
    event.steps?.map(step => [step.name, step.request]) ?? []])
}
export function recordRef(event: AgentEvent, part = 'record'): EventRef {
  return { key: event.key, identity: eventIdentity(event), part }
}
export function resolveEvent(session: Session, ref?: EventRef | null): AgentEvent | undefined {
  if (!ref) return
  const events = session.timelineEvents ?? session.events
  const matches = events.filter(event => eventIdentity(event) === ref.identity)
  return matches.length === 1 ? matches[0] : undefined
}
export function resolveNode(graph: AquariumGraph, ref?: EventRef | null): AquariumNode | undefined {
  if (!ref) return
  const matches = graph.nodes.filter(node => node.identity === ref.identity && node.part === ref.part)
  return matches.length === 1 ? matches[0] : undefined
}
export function nodeRef(node: AquariumNode): EventRef {
  return { key: node.sourceKey, identity: node.identity, part: node.part }
}
