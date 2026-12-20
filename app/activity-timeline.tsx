import { useEffect, useMemo, useRef, useState } from 'react'
import { SessionActivity } from './session-activity'
import type { AgentEvent, Session } from './session'
import { eventLabel, inScope, matchesFile, outcome, outcomeLabel, searchable, toolEvent, toolNames } from './activity-filters'
import type { FileFilter, Outcome, Scope } from './activity-filters'
import { activityPreview, activitySource, activityStatus, activityTitle, activityType, breakdownTypes, isSensitiveRequest } from './activity-presentation'
import type { ActivityType } from './activity-presentation'
import { ActivityIcon } from './activity-icon'
import { sensitiveReasonLabels } from './access'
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
    {!!event.access?.length && <p className="timeline-note">File operations shown here are requests. Actual access or changes require independent evidence.</p>}
    {!!event.access?.some(a => a.sensitive) && <div className="timeline-sensitive-reasons">
      <strong>Why this file was flagged</strong>
      {event.access.filter(a => a.sensitive).map((a, index) => <p className="timeline-note" key={index}>
        {a.sensitivityReason ? sensitiveReasonLabels[a.sensitivityReason] : 'Sensitive path pattern'}
        {' · '}{a.inferred ? 'Inferred from submitted code' : 'Identified in the request'}
      </p>)}
    </div>}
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
      Sensitive request contents and recognized credentials are hidden. Other private data may remain.
    </p>
  </div>
}

function LegacyActivityTimeline({ session, scope = 'all', variant = 'full' }: {
  session: Session; scope?: Scope; variant?: 'full' | 'overview'
}) {
  const compact = variant === 'overview'
  const initialLimit = compact ? 8 : 15
  const [shown, setShown] = useState<Set<Category>>(() => new Set(['user', 'assistant', 'tools']))
  const [query, setQuery] = useState('')
  const [tool, setTool] = useState('')
  const [result, setResult] = useState<'' | Outcome>('')
  const [file, setFile] = useState<FileFilter>('all')
  const [range, setRange] = useState('all')
  const [typeFilter, setTypeFilter] = useState<ActivityType | 'all'>('all')
  const [attention, setAttention] = useState<'sensitive' | ''>('')
  const [limit, setLimit] = useState(initialLimit)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [open, setOpen] = useState<Set<number>>(() => new Set())
  const recentScroll = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (recentScroll.current) recentScroll.current.scrollTop = 0
  }, [shown, query, tool, result, file, range, typeFilter, attention])
  const events = useMemo(() => [...(session.timelineEvents ?? session.events)]
    .sort((a, b) => b.at - a.at || b.key - a.key), [session])
  const scoped = events.filter(event => inScope(event, scope))
  const names = [...new Set(scoped.flatMap(toolNames))].sort((a, b) => a.localeCompare(b))
  const now = Date.now(), cutoff = duration[range] ? now - duration[range] : -Infinity
  const matches = scoped.filter(event => shown.has(category(event)) && event.at >= cutoff
    && (typeFilter === 'all' || activityType(event) === typeFilter)
    && (!attention || isSensitiveRequest(event))
    && (!tool || toolNames(event).includes(tool)) && (!result || (toolEvent(event) && outcome(event) === result))
    && matchesFile(event, file) && (!query.trim() || searchable(event).includes(query.trim().toLowerCase())))
  const visibleKeys = new Set(matches.slice(0, limit).map(event => event.key))
  const turns: { key: number; at: number; events: AgentEvent[] }[] = []
  if (!compact) for (const event of [...events].reverse()) {
    if (event.kind === 'User request' || !turns.length) turns.push({ key: event.key, at: event.at, events: [] })
    if (visibleKeys.has(event.key)) turns[turns.length - 1].events.push(event)
  }
  const groups = turns.reverse().filter(turn => turn.events.length)
  const visible = compact ? matches.slice(0, limit) : groups.flatMap(turn => turn.events)
  const allOpen = visible.length > 0 && visible.every(event => open.has(event.key))
  const filtered = shown.size !== 3 || !!query || !!tool || !!result || file !== 'all' || range !== 'all' || typeFilter !== 'all' || !!attention
  function reset() {
    setShown(new Set(['user', 'assistant', 'tools'])); setQuery(''); setTool(''); setResult('')
    setFile('all'); setRange('all'); setTypeFilter('all'); setAttention(''); setLimit(initialLimit)
  }
  function selectType(type: ActivityType) {
    const next = typeFilter === type ? 'all' : type
    reset(); setTypeFilter(next)
  }
  function selectAttention(kind: 'error' | 'sensitive') {
    const active = kind === 'error' ? result === 'error' : attention === 'sensitive'
    reset()
    if (!active) { if (kind === 'error') setResult('error'); else setAttention('sensitive') }
  }
  function toggleCategory(key: Category) {
    setShown(old => { const next = new Set(old); if (next.has(key)) next.delete(key); else next.add(key); return next })
    setLimit(initialLimit)
  }
  function toggle(key: number) {
    setOpen(old => { const next = new Set(old); if (next.has(key)) next.delete(key); else next.add(key); return next })
  }
  function record(event: AgentEvent) {
    const type = category(event), visual = activityType(event), active = open.has(event.key)
    const status = toolEvent(event) ? outcome(event) : undefined
    const detail = activityPreview(event)
    return <article className={'timeline-record ' + type + ' kind-' + visual} key={event.key}>
      <button type="button" className="timeline-record-button" aria-expanded={active} onClick={() => toggle(event.key)}>
        <span className="timeline-symbol"><ActivityIcon type={visual}/></span>
        <span className="timeline-record-main"><strong>{activityTitle(event)}</strong>
          {!active && detail && <small>{preview(detail)}{detail.length > 160 ? '…' : ''}</small>}
          {compact && <span className="timeline-evidence">{activitySource(event)}</span>}
        </span>
        <span className="timeline-record-meta">
          {status && <span className={'timeline-status ' + status}>{compact ? activityStatus(event) : outcomeLabel[status]}</span>}
          <time dateTime={new Date(event.at).toISOString()} title={stamp(event.at)}>{clock(event.at)}</time>
        </span><span className="timeline-chevron" aria-hidden="true">{active ? '−' : '+'}</span>
      </button>
      {active && <RecordDetail event={event}/>}
    </article>
  }
  const errors = scoped.filter(e => toolEvent(e) && outcome(e) === 'error').length
  const sensitive = scoped.filter(isSensitiveRequest).length
  return <section className={'timeline' + (compact ? ' timeline-overview' : '')} aria-label="Agent activity timeline">
    {compact && <div className="timeline-breakdown">
      <div className="timeline-breakdown-heading"><div><h3>Activity breakdown</h3><p>Counts show retained records by request type.</p></div>
        {filtered && <button type="button" className="timeline-reset" onClick={reset}>Show all</button>}</div>
      <div className="timeline-type-grid">{breakdownTypes.map(item => {
        const count = scoped.filter(e => activityType(e) === item.type).length
        return <button key={item.type} type="button" className={'timeline-type-card kind-' + item.type}
          aria-pressed={typeFilter === item.type} onClick={() => selectType(item.type)}>
          <span className="timeline-type-icon"><ActivityIcon type={item.type}/></span>
          <span className="timeline-type-text"><strong>{count.toLocaleString()}</strong><small>{item.label}</small></span>
        </button>
      })}</div>
      <div className="timeline-attention">
        <button type="button" aria-pressed={result === 'error'} onClick={() => selectAttention('error')}>
          <span className="attention-mark error" aria-hidden="true">!</span> Errors reported <b>{errors}</b></button>
        <button type="button" aria-pressed={attention === 'sensitive'} onClick={() => selectAttention('sensitive')}>
          <span className="attention-mark sensitive" aria-hidden="true">◇</span> Sensitive file requests <b>{sensitive}</b></button>
      </div>
      <details className="timeline-sensitivity-guide">
        <summary>How sensitive files are identified</summary>
        <p>Scuba matches requested paths against names commonly used for credentials or configuration.</p>
        <ul>
          <li>Environment files such as <code>.env</code> and <code>.env.*</code></li>
          <li>Credential directories such as <code>.ssh</code>, <code>.aws</code> and <code>.gnupg</code></li>
          <li>Configuration names such as <code>.netrc</code>, <code>.npmrc</code>, <code>credentials</code> and <code>auth.json</code></li>
          <li>SSH key names and files ending in <code>.pem</code>, <code>.key</code>, <code>.p12</code> or <code>.pfx</code></li>
        </ul>
        <p>Matching uses names, including directory names. It does not inspect file contents. Some harmless files may match and other sensitive files may be missed. A request does not prove access.</p>
      </details>
    </div>}
    <div className={'timeline-recent-heading' + (compact ? ' compact' : '')}>
      <div className="timeline-heading"><h3>{compact ? 'Recent activity' : 'Conversation & tools'}</h3>
        <span>{matches.length.toLocaleString()} matching records</span></div>
      {compact && <div className="timeline-search-row"><label className="timeline-search">
        <span className="timeline-sr">Search records</span>
        <input type="search" value={query} onChange={e => { setQuery(e.target.value); setLimit(initialLimit) }} placeholder="Search records" />
      </label><button className="timeline-filter-toggle" type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
        {filtersOpen ? 'Hide filters' : 'Filters'}{(tool || result || file !== 'all' || range !== 'all' || shown.size !== 3 ? ' · Active' : '')}
      </button></div>}
    </div>
    {(!compact || filtersOpen || filtered) && <div className="timeline-controls">
      {(!compact || filtersOpen) && <div className="timeline-chips" aria-label="Show record types">
        <span>Show</span>{categories.filter(item => scope === 'all' || item.key === 'tools').map(item =>
          <button key={item.key} type="button" aria-pressed={shown.has(item.key)} onClick={() => toggleCategory(item.key)}>{item.label}</button>)}
      </div>}
      {!compact && <div className="timeline-search-row"><label className="timeline-search">Search records
        <input type="search" value={query} onChange={e => { setQuery(e.target.value); setLimit(initialLimit) }} placeholder="Message, command, tool or result" />
      </label><button className="timeline-filter-toggle" type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>
        {filtersOpen ? 'Hide filters' : 'Filters'}{(tool || result || file !== 'all' || range !== 'all') ? ' · Active' : ''}
      </button></div>}
      {filtersOpen && <div className="timeline-facets">
        <label>Tool<select value={tool} onChange={e => { setTool(e.target.value); setLimit(initialLimit) }}>
          <option value="">All tools</option>{names.map(name => <option key={name} value={name}>{name}</option>)}</select></label>
        <label>Outcome<select value={result} onChange={e => { setResult(e.target.value as '' | Outcome); setLimit(initialLimit) }}>
          <option value="">All outcomes</option>{(Object.keys(outcomeLabel) as Outcome[]).map(value =>
            <option key={value} value={value}>{outcomeLabel[value]}</option>)}</select></label>
        <label>File activity<select value={file} onChange={e => { setFile(e.target.value as FileFilter); setLimit(initialLimit) }}>
          <option value="all">All activity</option><option value="reads">Reads</option><option value="changes">Changes</option>
          <option value="sensitive">Sensitive file requests</option></select></label>
        <label>Time<select value={range} onChange={e => { setRange(e.target.value); setLimit(initialLimit) }}>
          {ranges.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      </div>}
      <div className="timeline-actions">
        <button type="button" disabled={!filtered} onClick={reset}>Clear filters</button>
        <button type="button" disabled={!visible.length} onClick={() => setOpen(allOpen ? new Set() : new Set(visible.map(event => event.key)))}>
          {allOpen ? 'Collapse all' : 'Expand all'}</button>
      </div>
    </div>}
    {compact ? <div className="timeline-recent-scroll" ref={recentScroll} tabIndex={0} role="region" aria-label="Recent activity records">
      {visible.length ? <div className="timeline-recent">{visible.map(record)}</div>
        : <p className="timeline-empty">No records match these filters.</p>}
      {matches.length > limit && <button className="timeline-more" type="button" onClick={() => setLimit(limit + 30)}>Show older records</button>}
    </div> : !visible.length ? <p className="timeline-empty">No records match these filters.</p> :
      <div className="timeline-turns">{groups.map(turn => <section className="timeline-turn" key={turn.key}>
        <div className="timeline-turn-heading"><span>Turn</span><time dateTime={new Date(turn.at).toISOString()}>{stamp(turn.at)}</time></div>
        {turn.events.map(record)}
      </section>)}</div>}
    {!compact && matches.length > limit && <button className="timeline-more" type="button" onClick={() => setLimit(limit + 30)}>Show older records</button>}
    <p className="timeline-note">Session records describe requests and results. File changes and network connections require independent evidence.</p>
  </section>
}

export function ActivityTimeline(props: { session: Session; scope?: Scope; variant?: 'full' | 'overview' }) {
  return (!props.variant || props.variant === 'full') && (!props.scope || props.scope === 'all')
    ? <SessionActivity session={props.session}/> : <LegacyActivityTimeline {...props}/>
}
