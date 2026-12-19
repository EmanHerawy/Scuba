import { useMemo, useState } from 'react'
import type { AgentEvent, Session } from './session'
import { commandEvent, eventLabel, fileEvent, inScope, matchesFile, outcome, outcomeLabel, searchable, toolEvent, toolNames } from './activity-filters'
import type { FileFilter, Outcome, Scope } from './activity-filters'
import './activity-timeline.css'

type Category = 'user' | 'assistant' | 'tools'
const categories: { key: Category; label: string }[] = [
  { key: 'user', label: 'User messages' }, { key: 'assistant', label: 'Assistant messages' }, { key: 'tools', label: 'Tool calls' }
]
const category = (event: AgentEvent): Category => event.kind === 'User request' ? 'user' : event.kind === 'Assistant response' ? 'assistant' : 'tools'
const stamp = (at: number) => new Date(at).toLocaleString()
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const preview = (text: string) => text.replace(/\*\*([^*]+)\*\*/g, '$1').replace(/\s+/g, ' ').trim().slice(0, 160)
const ranges = [
  ['all', 'All available time'], ['hour', 'Last hour'], ['day', 'Last 24 hours'], ['week', 'Last 7 days']
] as const
const duration: Record<string, number> = { hour: 3600000, day: 86400000, week: 604800000 }

function RecordDetail({ event }: { event: AgentEvent }) {
  if (!toolEvent(event)) return <div className="timeline-detail">
    <div className="timeline-detail-title">Message</div><pre>{event.input || 'Message text unavailable.'}</pre>
  </div>
  return <div className="timeline-detail">
    {event.codeMode && <p className="timeline-note">Literal tool requests were identified in submitted code. Conditional or dynamic calls may be missing, and execution is not guaranteed.</p>}
    {event.steps?.length ? <div className="timeline-steps">{event.steps.map((step, index) =>
      <details key={index} className="timeline-part" open={event.steps?.length === 1}>
        <summary>{step.label} <span>{step.name}{step.inferred ? ' · In code' : ''}</span></summary>
        {step.request ? <pre>{step.request}</pre> : <p className="timeline-note">Arguments were not available as literal data.</p>}
      </details>)}</div> : <p className="timeline-note">Tool arguments are unavailable.</p>}
    <details className="timeline-part" open>
      <summary>{event.codeMode ? 'Returned code output' : 'Returned output'}
        {event.reportedByCode && <span>Exit {event.exit} reported in code output</span>}</summary>
      {event.result !== undefined ? <pre>{event.result}</pre> : <p className="timeline-note">No matching result was recorded.</p>}
    </details>
    <p className="timeline-note">
      {event.completedAt != null && <>Result recorded {stamp(event.completedAt)}. </>}
      {event.codeMode && !event.reportedByCode && 'The code output does not establish an individual tool outcome. '}
      Sensitive requests and recognized credentials are hidden. Other private data may remain.
    </p>
  </div>
}

export function ActivityTimeline({ sessions, scope = 'all' }: { sessions: Session[]; scope?: Scope }) {
  const [shown, setShown] = useState<Set<Category>>(() => new Set(['user', 'assistant', 'tools']))
  const [query, setQuery] = useState('')
  const [tool, setTool] = useState('')
  const [result, setResult] = useState<'' | Outcome>('')
  const [file, setFile] = useState<FileFilter>('all')
  const [range, setRange] = useState('all')
  const [limit, setLimit] = useState(15)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [open, setOpen] = useState<Set<number>>(() => new Set())
  const events = useMemo(() => sessions.flatMap(session => session.timelineEvents ?? session.events)
    .sort((a, b) => b.at - a.at || b.key - a.key), [sessions])
  const scoped = events.filter(event => inScope(event, scope))
  const names = [...new Set(scoped.flatMap(toolNames))].sort((a, b) => a.localeCompare(b))
  const now = Date.now(), cutoff = duration[range] ? now - duration[range] : -Infinity
  const matches = scoped.filter(event => shown.has(category(event)) && event.at >= cutoff
    && (!tool || toolNames(event).includes(tool)) && (!result || (toolEvent(event) && outcome(event) === result))
    && matchesFile(event, file) && (!query.trim() || searchable(event).includes(query.trim().toLowerCase())))
  const visibleKeys = new Set(matches.slice(0, limit).map(event => event.key))
  // A turn starts with a user message. Turns are newest first, with their
  // messages and tool records in chronological order.
  const turns: { key: number; at: number; events: AgentEvent[] }[] = []
  for (const event of [...events].reverse()) {
    if (event.kind === 'User request' || !turns.length) turns.push({ key: event.key, at: event.at, events: [] })
    if (visibleKeys.has(event.key)) turns[turns.length - 1].events.push(event)
  }
  const groups = turns.reverse().filter(turn => turn.events.length)
  const visible = groups.flatMap(turn => turn.events)
  const allOpen = visible.length > 0 && visible.every(event => open.has(event.key))
  const filtered = shown.size !== 3 || !!query || !!tool || !!result || file !== 'all' || range !== 'all'
  function reset() {
    setShown(new Set(['user', 'assistant', 'tools'])); setQuery(''); setTool(''); setResult(''); setFile('all'); setRange('all'); setLimit(15)
  }
  function toggleCategory(key: Category) {
    setShown(old => { const next = new Set(old); if (next.has(key)) next.delete(key); else next.add(key); return next })
    setLimit(15)
  }
  function toggle(key: number) {
    setOpen(old => { const next = new Set(old); if (next.has(key)) next.delete(key); else next.add(key); return next })
  }
  return <section className="timeline" aria-label="Agent activity timeline">
    <div className="timeline-heading"><h3>Conversation &amp; tools</h3>
      <span>{matches.length.toLocaleString()} matching records</span></div>
    <div className="timeline-controls">
      <div className="timeline-chips" aria-label="Show record types">
        <span>Show</span>{categories.filter(item => scope === 'all' || item.key === 'tools').map(item =>
          <button key={item.key} type="button" aria-pressed={shown.has(item.key)} onClick={() => toggleCategory(item.key)}>{item.label}</button>)}
      </div>
      <div className="timeline-search-row"><label className="timeline-search">Search records
        <input type="search" value={query} onChange={e => { setQuery(e.target.value); setLimit(15) }} placeholder="Message, command, tool or result" />
      </label><button className="timeline-filter-toggle" type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
        {filtersOpen ? 'Hide filters' : 'Filters'}{(tool || result || file !== 'all' || range !== 'all') ? ' · Active' : ''}
      </button></div>
      {filtersOpen && <div className="timeline-facets">
        <label>Tool<select value={tool} onChange={e => { setTool(e.target.value); setLimit(15) }}>
          <option value="">All tools</option>{names.map(name => <option key={name} value={name}>{name}</option>)}</select></label>
        <label>Outcome<select value={result} onChange={e => { setResult(e.target.value as '' | Outcome); setLimit(15) }}>
          <option value="">All outcomes</option>{(Object.keys(outcomeLabel) as Outcome[]).map(value =>
            <option key={value} value={value}>{outcomeLabel[value]}</option>)}</select></label>
        <label>File activity<select value={file} onChange={e => { setFile(e.target.value as FileFilter); setLimit(15) }}>
          <option value="all">All activity</option><option value="reads">Reads</option><option value="changes">Changes</option>
          <option value="sensitive">Sensitive requests</option></select></label>
        <label>Time<select value={range} onChange={e => { setRange(e.target.value); setLimit(15) }}>
          {ranges.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      </div>}
      <div className="timeline-actions">
        <button type="button" disabled={!filtered} onClick={reset}>Clear filters</button>
        <button type="button" disabled={!visible.length} onClick={() => setOpen(allOpen ? new Set() : new Set(visible.map(event => event.key)))}>
          {allOpen ? 'Collapse all' : 'Expand all'}</button>
      </div>
    </div>
    {!groups.length ? <p className="timeline-empty">{sessions.length ? 'No records match these filters.' : 'No session records are available.'}</p> :
      <div className="timeline-turns">{groups.map(turn => <section className="timeline-turn" key={turn.key}>
        <div className="timeline-turn-heading"><span>Turn</span><time dateTime={new Date(turn.at).toISOString()}>{stamp(turn.at)}</time></div>
        {turn.events.map(event => {
          const type = category(event), active = open.has(event.key), toolRecord = type === 'tools'
          const status = toolRecord ? outcome(event) : undefined
          const detail = toolRecord ? event.steps?.length === 1 ? event.steps[0].preview : '' : event.input
          return <article className={'timeline-record ' + type} key={event.key}>
            <button type="button" className="timeline-record-button" aria-expanded={active} onClick={() => toggle(event.key)}>
              <span className="timeline-symbol" aria-hidden="true">{type === 'user' ? 'U' : type === 'assistant' ? 'A' : '⌘'}</span>
              <span className="timeline-record-main"><strong>{eventLabel(event)}</strong>
                {!active && detail && <small>{preview(detail)}{detail.length > 160 ? '…' : ''}</small>}</span>
              <span className="timeline-record-meta">
                {status && <span className={'timeline-status ' + status}>{outcomeLabel[status]}</span>}
                <time dateTime={new Date(event.at).toISOString()}>{clock(event.at)}</time>
              </span><span className="timeline-chevron" aria-hidden="true">{active ? '−' : '+'}</span>
            </button>
            {active && <RecordDetail event={event}/>}
          </article>
        })}
      </section>)}</div>}
    {matches.length > limit && <button className="timeline-more" onClick={() => setLimit(limit + 30)}>Show older records</button>}
    <p className="timeline-note">Showing retained session records. File activity can be inferred from submitted code. Results and execution outcomes are shown when recorded.</p>
  </section>
}
