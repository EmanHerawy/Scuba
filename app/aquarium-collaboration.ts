import type { AgentEvent, Session } from './session'

export type AgentLane = { id: string; parent?: string; loaded: boolean }
export type CommunicationRow = {
  key: string; at: number; from: string; to?: string; tool?: string; event: AgentEvent
}
export type AgentJourney = { lanes: AgentLane[]; rows: CommunicationRow[] }

function journeyEvents(session: Session): AgentEvent[] {
  const events = new Map<number, AgentEvent>()
  for (const event of [...(session.timelineEvents ?? session.events), ...(session.collaborationEvents ?? [])])
    events.set(event.key, event)
  return [...events.values()]
}

// Only recorded collaboration sender and receiver IDs create communication links.
export function agentJourney(root: Session, linked: ReadonlyMap<string, Session>, activity: boolean): AgentJourney {
  const rootId = root.id.toLowerCase()
  const lanes: AgentLane[] = [{ id: rootId, loaded: true }]
  const rows: CommunicationRow[] = []
  const queue: Session[] = [root]
  const seen = new Set<string>([rootId])
  const laneIds = new Set<string>([rootId])
  const addLane = (id: string, parent?: string) => {
    if (laneIds.has(id)) {
      if (parent) { const lane = lanes.find(l => l.id === id); if (lane && !lane.parent) lane.parent = parent }
      return
    }
    if (lanes.length >= 32) return
    laneIds.add(id)
    lanes.push({ id, parent, loaded: id === rootId })
  }
  while (queue.length) {
    const session = queue.shift()!
    const events = journeyEvents(session)
    for (const event of events) {
      const c = event.collaboration
      if (c && c.sender === session.id.toLowerCase()) {
        for (const receiver of c.receivers) {
          addLane(receiver.id, c.tool === 'spawn_agent' ? session.id.toLowerCase() : undefined)
          if (!laneIds.has(receiver.id)) continue
          rows.push({ key: session.id + ':' + event.key + ':' + receiver.id, at: event.at,
            from: session.id.toLowerCase(), to: receiver.id, tool: c.tool, event })
          const child = linked.get(receiver.id)
          if (child?.id.toLowerCase() === receiver.id && child.parentThreadId === session.id.toLowerCase() && !seen.has(child.id.toLowerCase())) {
            addLane(receiver.id, session.id.toLowerCase())
            const lane = lanes.find(l => l.id === receiver.id)
            if (lane) lane.loaded = true
            seen.add(child.id.toLowerCase()); queue.push(child)
          }
        }
      } else if (activity) {
        rows.push({ key: session.id + ':' + event.key, at: event.at, from: session.id.toLowerCase(), event })
      }
    }
  }
  return { lanes, rows: rows.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key)) }
}

// A child must identify its recorded parent before its own activity is included.
export function linkedCandidates(root: Session, linked: ReadonlyMap<string, Session>): { id: string; parent: string }[] {
  const sessions = [root, ...linked.values()]
  const candidates = new Map<string, { id: string; parent: string }>()
  for (const session of sessions) {
    for (const event of journeyEvents(session)) {
      const c = event.collaboration
      if (c?.sender !== session.id.toLowerCase()) continue
      const parent = session.id.toLowerCase()
      for (const r of c.receivers) if (r.id !== root.id.toLowerCase() && !linked.has(r.id))
        candidates.set(r.id + ':' + parent, { id: r.id, parent })
    }
  }
  return [...candidates.values()]
}
