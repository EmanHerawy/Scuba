import type { Session } from './session'
import type { AquariumGraph, AquariumNode } from './aquarium-layout'
import { agentJourney } from './aquarium-collaboration.ts'
import type { CommunicationRow } from './aquarium-collaboration'
import { mergeChildState } from './session-runtime-evidence.ts'
import type { ChildState } from './session-runtime-evidence'

type Point = { x: number; y: number }
export type SceneAgent = Point & { id: string; number: number; kind: 'Subagent' | 'Agent'; status: string; available: boolean; at: number }
export type ScenePulse = { key: string; from: Point; to: Point }
export type AgentScene = { agents: SceneAgent[]; pulse?: ScenePulse }

export function agentScene(root: Session, linked: ReadonlyMap<string, Session>, graph: AquariumGraph,
  cursorAt: number, active: AquariumNode | undefined, ruler: number): AgentScene {
  const journey = agentJourney(root, linked, true)
  const rootId = root.id.toLowerCase()
  const nodes = graph.nodes.filter(n => n.part === 'record').sort((a, b) => a.at - b.at || a.index - b.index)
  if (!nodes.length || journey.lanes.length < 2) return { agents: [] }
  const byKey = new Map(nodes.map(n => [n.sourceKey, n]))
  function anchor(row: CommunicationRow): Point {
    const exact = row.from === rootId ? byKey.get(row.event.key) : undefined
    if (exact) return { x: exact.x, y: exact.y + ruler }
    let lo = 0, hi = nodes.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (nodes[mid].at <= row.at) lo = mid + 1
      else hi = mid
    }
    const before = nodes[Math.max(0, lo - 1)], after = nodes[lo]
    if (after && after.at > before.at && row.at >= before.at) {
      const t = Math.min(1, (row.at - before.at) / (after.at - before.at))
      return { x: before.x + (after.x - before.x) * t, y: before.y + (after.y - before.y) * t + ruler }
    }
    const extra = after ? 0 : Math.min(140, Math.max(0, row.at - before.at) / 1000 * 12)
    return { x: before.x + extra, y: before.y + ruler }
  }
  const latest = new Map<string, CommunicationRow>()
  const states = new Map<string, ChildState>()
  let pulseRow: CommunicationRow | undefined
  for (const row of journey.rows) {
    if (row.at > cursorAt) break
    if (row.from !== rootId) latest.set(row.from, row)
    if (row.to && row.to !== rootId) latest.set(row.to, row)
    if (row.to && row.tool) {
      const state = row.event.collaboration?.receivers.find(r => r.id === row.to)
      if (state) {
        const previous = states.get(state.id)
        states.set(state.id, previous ? mergeChildState(previous, state, row.tool) : state)
      }
    }
    if (!row.to || row.from === row.to) continue
    const sends = ['spawn_agent', 'send_input', 'send_message', 'followup_task'].includes(row.tool ?? '')
    const returns = row.tool === 'wait' && !!row.event.collaboration?.receivers.find(r => r.id === row.to)?.result
    const atActive = row.from === rootId && row.event.key === active?.sourceKey
    if ((sends || returns) && (atActive || (cursorAt === Infinity && row.at > (active?.at ?? 0)))) pulseRow = row
  }
  const agents: SceneAgent[] = []
  for (const [index, lane] of journey.lanes.entries()) {
    if (!index) continue
    const row = latest.get(lane.id)
    if (!row) continue
    const p = anchor(row)
    const candidates: Point[] = []
    for (const dy of [-52, 52, -105, 105, -158, 158, -211, 211]) {
      for (const dx of [65, 150, -20, 235, -105]) {
        candidates.push({ x: Math.max(40, Math.min(graph.width + 215, p.x + dx)),
          y: Math.max(75, Math.min(graph.height + ruler - 28, p.y + dy)) })
      }
    }
    const place = candidates.find(c => agents.every(a => Math.abs(a.x - c.x) >= 78 || Math.abs(a.y - c.y) >= 48)) ?? candidates[0]
    agents.push({ id: lane.id, number: index, kind: lane.parent ? 'Subagent' : 'Agent', ...place,
      status: states.get(lane.id)?.status ?? 'unknown', available: lane.loaded, at: row.at })
  }
  if (!pulseRow?.to) return { agents }
  const pulse = pulseRow
  const rootPoint = anchor(pulse)
  const point = (id: string): Point | undefined => id === rootId
    ? { x: rootPoint.x - 66, y: rootPoint.y } : agents.find(a => a.id === id)
  const a = point(pulse.from), b = point(pulseRow.to)
  if (!a || !b) return { agents }
  const reverse = pulse.tool === 'wait'
  return { agents, pulse: { key: pulse.key + (reverse ? ':result' : ':request'),
    from: reverse ? b : a, to: reverse ? a : b } }
}
