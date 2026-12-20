import { useMemo, useState } from 'react'
import type { Session } from './session'
import type { AquariumGraph, AquariumNode } from './aquarium-layout'
import { agentScene } from './aquarium-agent-scene'
import { AppendixModal } from './appendix-modal'
import { SessionActivity } from './session-activity'
import fish from './art/tank-fish.png?no-inline'
import './aquarium-agent-fish.css'

export function AquariumAgentFish({ session, linked, graph, cursorAt, active, swimming, rulerHeight, refresh, onOpenRelated, onInspect }: {
  session: Session; linked: ReadonlyMap<string, Session>; graph: AquariumGraph; cursorAt?: number
  active?: AquariumNode; swimming: boolean; rulerHeight: number; refresh: () => void
  onOpenRelated?: (id: string) => void; onInspect: () => void
}) {
  const [selected, setSelected] = useState<string | null>(null)
  const scene = useMemo(() => agentScene(session, linked, graph, cursorAt ?? -Infinity, active, rulerHeight),
    [session, linked, graph, cursorAt, active, rulerHeight])
  const selectedFish = scene.agents.find(a => a.id === selected)
  const child = selected ? linked.get(selected) : undefined
  const pulse = scene.pulse
  const distance = pulse ? Math.max(1, Math.hypot(pulse.to.x - pulse.from.x, pulse.to.y - pulse.from.y)) : 1
  const end = pulse ? { x: pulse.to.x - (pulse.to.x - pulse.from.x) / distance * 22,
    y: pulse.to.y - (pulse.to.y - pulse.from.y) / distance * 22 } : undefined
  const path = pulse && end ? 'M ' + pulse.from.x + ' ' + pulse.from.y + ' Q ' +
    ((pulse.from.x + end.x) / 2) + ' ' + (Math.min(pulse.from.y, end.y) - 25) + ' ' + end.x + ' ' + end.y : ''
  return <>
    {pulse && <svg className="aq-agent-pulse" width={graph.width + 260} height={graph.height + rulerHeight} aria-hidden="true">
      <defs><marker id="aq-agent-pulse-tip" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
        <path className="aq-agent-arrow" d="M0 0 L6 3 L0 6 Z"/>
      </marker></defs>
      <path d={path} markerEnd="url(#aq-agent-pulse-tip)"/>
      <circle key={pulse.key} r="5"><animateMotion dur="1.1s" repeatCount="1" fill="freeze" path={path}/></circle>
    </svg>}
    {scene.agents.map(agent => <button key={agent.id} className={'aq-agent-fish' + (swimming && agent.status === 'running' ? ' swimming' : '')}
      style={{ left: agent.x, top: agent.y }} aria-label={'Inspect ' + agent.kind + ' ' + agent.number + ' session · ' + agent.status}
      title={agent.kind + ' ' + agent.number + ' · recorded status: ' + agent.status} onClick={() => { onInspect(); setSelected(agent.id) }}>
      <img src={fish} alt="" draggable={false}/><span>{agent.kind} {agent.number}</span>
      <i className={agent.status === 'running' ? 'recorded-running' : ''} aria-hidden="true"/>
    </button>)}
    {selected && <AppendixModal className="aq-agent-session-modal" label="Subagent session" onClose={() => setSelected(null)}>
      <header className="data-modal-header"><div><h2>{selectedFish?.kind ?? 'Agent'} {selectedFish?.number ?? ''} session</h2>
        <p>{selected} · Recorded status · {selectedFish?.status ?? 'unknown'}</p></div>
        <button data-modal-focus onClick={() => setSelected(null)}>Close</button></header>
      <div className="data-modal-body">
        {child ? <>
          <div className="aq-agent-session-actions"><strong>{child.provider}</strong>
            {onOpenRelated && <button onClick={() => { setSelected(null); onOpenRelated(selected) }}>Open full session</button>}</div>
          <SessionActivity session={child} watching={false}/>
        </> : <><p>The linked session is unavailable in this profile.</p><button onClick={refresh}>Refresh linked sessions</button></>}
      </div>
    </AppendixModal>}
  </>
}
