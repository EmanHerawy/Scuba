import { useMemo, useState } from 'react'
import type { Session } from './session'
import { agentJourney } from './aquarium-collaboration'
import type { CommunicationRow } from './aquarium-collaboration'
import { displayText, sensitiveInput } from './tool-record'
import './aquarium-communications.css'

const short = (id: string) => id.length > 12 ? id.slice(0, 8) + '…' + id.slice(-4) : id
const safe = (text?: string) => !text ? 'Unavailable' : sensitiveInput(text) ? '[Content hidden]' : displayText(text, 2000)
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

export function AquariumCommunications({ session, linked, loading, canRefresh, refresh }: {
  session: Session; linked: ReadonlyMap<string, Session>; loading: boolean; canRefresh: boolean; refresh: () => void
}) {
  const [activity, setActivity] = useState(false)
  const [selected, setSelected] = useState<string | null>(null)
  const [limit, setLimit] = useState(100)
  const graph = useMemo(() => agentJourney(session, linked, activity), [session, linked, activity])
  const labels = new Map(graph.lanes.map((lane, i) => [lane.id, i === 0 ? 'Selected agent' : (lane.parent ? 'Subagent ' : 'Agent ') + i]))
  const active = graph.rows.find(r => r.key === selected)
  if (graph.lanes.length < 2) return null
  const rows = graph.rows.slice(-limit)
  const count = graph.lanes.length
  const width = count * 180
  const index = (id: string) => graph.lanes.findIndex(l => l.id === id)
  const center = (id: string) => index(id) * 180 + 90
  const detail = (row: CommunicationRow) => row.tool ? row.tool.replaceAll('_', ' ') : 'Recorded activity'
  return <section id="aq-agent-communications" className="aq-communications" aria-label="Agent communications" tabIndex={-1}>
    <header><div><span className="aq-kicker">Agent collaboration</span><h2>Agent communications</h2></div>
      <div className="aq-comm-actions">
        <button aria-pressed={activity} onClick={() => { setActivity(v => !v); setSelected(null); setLimit(100) }}>
          {activity ? 'Show communications only' : 'Show agent activity'}</button>
        {canRefresh && <button disabled={loading} onClick={refresh}>{loading ? 'Loading sessions…' : 'Refresh linked sessions'}</button>}
      </div></header>
    <p>Each column represents a recorded agent. Arrows follow the sender and receiver in collaboration records. Child activity appears when its session is available.</p>
    {!canRefresh && <p>Linked session refresh is unavailable. Previously loaded activity may be stale.</p>}
    <div className="aq-comm-scroll"><div className="aq-comm-world" style={{ minWidth: width + 190 }}>
      <div className="aq-comm-head"><span>Time</span><div className="aq-comm-lanes" style={{ width }}>
        {graph.lanes.map(lane => <div key={lane.id}><strong>{labels.get(lane.id)}</strong><small>{short(lane.id)}</small>
          <small>{lane.loaded ? 'Session available' : 'Session unavailable'}</small></div>)}
      </div></div>
      {rows.map(row => <div className="aq-comm-row" key={row.key}>
        <time>{time(row.at)}</time>
        <button className="aq-comm-track" style={{ width }} onClick={() => setSelected(row.key)} aria-label={detail(row) + ' · ' + labels.get(row.from) + (row.to ? ' to ' + labels.get(row.to) : '')} aria-pressed={selected === row.key}>
          <svg viewBox={'0 0 ' + width + ' 36'} width={width} height="36" aria-hidden="true">
            {graph.lanes.map(lane => <line key={lane.id} className="aq-comm-guide" x1={center(lane.id)} x2={center(lane.id)} y1="0" y2="36"/>)}
            {row.to && row.to !== row.from ? <>
              <line className="aq-comm-arrow" x1={center(row.from)} x2={center(row.to) - Math.sign(center(row.to) - center(row.from)) * 9} y1="18" y2="18"/>
              <path className="aq-comm-arrow-tip" d={center(row.to) > center(row.from)
                ? 'M ' + (center(row.to) - 5) + ' 18 l -10 -6 v 12 z'
                : 'M ' + (center(row.to) + 5) + ' 18 l 10 -6 v 12 z'}/>
            </> : null}
            <circle className="aq-comm-dot" cx={center(row.from)} cy="18" r="5"/>
          </svg>
        </button>
        <button className="aq-comm-record" onClick={() => setSelected(row.key)} aria-pressed={selected === row.key}>{detail(row)}</button>
      </div>)}
    </div></div>
    {graph.rows.length > limit && <button onClick={() => setLimit(n => n + 100)}>Show earlier records</button>}
    {active && <div className="aq-comm-detail" aria-live="polite"><strong>{detail(active)}</strong>
      <p>{labels.get(active.from)}{active.to && ' → ' + labels.get(active.to)} · {time(active.at)}</p>
      {active.event.collaboration && <p>Operation status · {active.event.collaboration.status} · Receiver status · {
        active.event.collaboration.receivers.find(r => r.id === active.to)?.status ?? 'Unavailable'}</p>}
      {active.event.collaboration ? <>
        <h4>Recorded message</h4><pre>{safe(active.event.collaboration.message)}</pre>
        <h4>Recorded receiver result</h4><pre>{safe(active.event.collaboration.receivers.find(r => r.id === active.to)?.result)}</pre>
      </> : <><h4>Recorded activity</h4><pre>{safe(active.event.input || active.event.result || active.event.title)}</pre></>}
      <button onClick={() => setSelected(null)}>Close details</button></div>}
    <p className="aq-comm-note">Only recorded links are shown. Linked sessions are limited to 12 sources and three levels. Missing or unverified sessions may leave gaps.</p>
  </section>
}
