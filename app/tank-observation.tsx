import { useState } from 'react'
import type { Log, Process } from './tank-data'
import './tank-observation.css'

export type Seen = Process & { key: string; first: number; last: number; present: boolean }

export function Processes({ rows, currentSample }: { rows: Seen[]; currentSample: boolean }) {
  const [query, search] = useState('')
  const [selected, choose] = useState<string>()
  const matches = rows.filter(row => (row.name + ' ' + row.pid).toLowerCase().includes(query.toLowerCase().trim()))
  const live = new Map(matches.filter(row => row.present).map(row => [row.pid, row]))
  const map = new Map<number, Seen[]>(), roots: Seen[] = []
  for (const row of matches) {
    const seen = new Set([row.pid])
    let parent = row.parent
    while (parent != null && live.has(parent) && !seen.has(parent)) {
      seen.add(parent)
      parent = live.get(parent)?.parent ?? null
    }
    if (row.present && row.parent != null && live.has(row.parent) && (parent == null || !live.has(parent))) {
      map.set(row.parent, [...(map.get(row.parent) ?? []), row])
    } else roots.push(row)
  }
  function tree(row: Seen) {
    const children = row.present ? map.get(row.pid) : undefined
    const caption = row.name + ' · PID ' + row.pid
    const button = <button onClick={() => choose(row.key)}>{caption} · {row.present ? (currentSample ? 'Currently observed' : 'Present in last sample') : 'No longer observed'}</button>
    return <li key={row.key}>{children?.length ? <details><summary>{caption}</summary>{button}<ul>{children.map(tree)}</ul></details> : button}</li>
  }
  const current = rows.find(row => row.key === selected)
  return <section aria-label="Processes"><h2>Processes</h2><p>{'Docker process samples can miss short-lived processes. PIDs can be reused.'}</p>
    <label>Search processes<input type="search" value={query} onChange={event => search(event.target.value)} /></label>
    <ul className="process-tree">{roots.map(tree)}</ul>
    {current && <p>PID {current.pid} · Parent {current.parent ?? 'Unavailable'} · User {current.user ?? 'Unavailable'} · State {current.state ?? 'Unavailable'} · First observed {new Date(current.first).toLocaleString()} · Last observed {new Date(current.last).toLocaleString()}</p>}
  </section>
}


export function TankLogs({ records, status, checkedAt }: { records: Log[]; status: string; checkedAt?: number }) {
  const [query, setQuery] = useState('')
  const [stream, setStream] = useState('all')
  const streams = [...new Set(records.map(row => row.stream))].sort()
  const matches = records.filter(row => (stream === 'all' || row.stream === stream)
    && row.text.toLowerCase().includes(query.trim().toLowerCase()))
  return <section className="tank-logs" aria-label="Container logs">
    <h3>Container logs</h3>
    <p>{status} · {checkedAt == null ? 'No successful sample' : 'Checked ' + new Date(checkedAt).toLocaleString()}</p>
    <p>Docker returns a limited log tail. Output from exec sessions may be missing. Masking is best effort.</p>
    <div className="tank-log-filters">
      <label>Search logs<input type="search" value={query} onChange={e => setQuery(e.target.value)}/></label>
      <label>Stream<select value={stream} onChange={e => setStream(e.target.value)}>
        <option value="all">All streams</option>{streams.map(s => <option key={s}>{s}</option>)}
      </select></label>
    </div>
    <p role="status">{matches.length} of {records.length} lines</p>
    <div className="tank-log-lines">{matches.map((row, index) => <details key={index}>
      <summary>{row.source_at ? new Date(row.source_at).toLocaleString() : 'Time unavailable'} · {row.stream}
        {row.truncated && ' · Truncated'}</summary><pre>{row.text}</pre>
    </details>)}</div>
    {!matches.length && <p>No matching log lines.</p>}
  </section>
}
