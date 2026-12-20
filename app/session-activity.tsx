import { useEffect, useMemo, useRef, useState } from 'react'
import type { Session } from './session'
import { ActivityIcon } from './activity-icon'
import { displayText } from './tool-record'
import { activityPreview, activitySource, activityStatus, activityTitle, activityType, activityTypes, isSensitiveRequest } from './activity-presentation'
import type { ActivityType } from './activity-presentation'
import { outcome, searchable, toolEvent, toolNames } from './activity-filters'
import type { Outcome } from './activity-filters'
import { decisionOf, evidenceOf, formatDuration, idOf, isOperation, recordsOf, responseSamples, summarizeActivity, timings, turnsOf } from './session-activity-data'
import type { ActivityEvent, Decision, Metric } from './session-activity-data'
import './session-activity.css'

type Filters = { query: string; type: ActivityType | 'all'; category: string[]; result: Outcome | 'all'; sensitive: boolean; decision: Decision | 'all'; metric?: Metric; paired?: boolean; grantId?: string; actor?: string; method?: string; scope?: string; lifetime?: string; check?: string; execution?: string; tool: string; time: string; file: string }
const initial: Filters = { query: '', type: 'all', category: ['user', 'assistant', 'tools'], result: 'all', sensitive: false, decision: 'all', tool: '', time: 'all', file: '' }
const metrics: { key: Metric; label: string }[] = [
  { key: 'check', label: 'Permission checks' }, { key: 'response', label: 'User response' },
  { key: 'execution', label: 'Execution' }, { key: 'total', label: 'Request to result' }
]
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const preview = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 160)
const category = (e: ActivityEvent) => e.kind === 'User request' ? 'user' : e.kind === 'Assistant response' ? 'assistant' : 'tools'
function action(e: ActivityEvent) {
  if (!toolEvent(e)) return e.kind === 'User request' ? 'You' : 'Assistant'
  if (e.access?.length) return e.access[0].operation + ' ' + (e.access[0].sensitive ? 'Sensitive name match' : e.access[0].target)
  return e.commandHint ? 'Shell · ' + e.commandHint : activityPreview(e) || activityTitle(e)
}
function matches(e: ActivityEvent, f: Filters) {
  const c = category(e)
  return f.category.includes(c) && (f.type === 'all' || activityType(e) === f.type)
    && (f.result === 'all' || (isOperation(e) && outcome(e) === f.result))
    && (!f.sensitive || isSensitiveRequest(e)) && (f.decision === 'all' || (isOperation(e) && decisionOf(e) === f.decision))
    && (!f.actor || evidenceOf(e)?.actor === f.actor) && (!f.method || evidenceOf(e)?.method === f.method)
    && (!f.scope || evidenceOf(e)?.scope === f.scope) && (!f.lifetime || evidenceOf(e)?.lifetime === f.lifetime)
    && (!f.check || (timings(e).check != null && timings(e).check! > Number(f.check) * 1000))
    && (!f.execution || (timings(e).execution != null && timings(e).execution! > Number(f.execution) * 1000))
    && (!f.grantId || evidenceOf(e)?.originalId === f.grantId)
    && (!f.paired || (timings(e).check != null && timings(e).execution != null))
    && (!f.metric || (isOperation(e) && timings(e)[f.metric] != null))
    && (!f.tool || toolNames(e).includes(f.tool))
    && (!f.file || !!e.access?.some(a => !a.sensitive && a.target.toLowerCase().includes(f.file.toLowerCase())))
    && (f.time === 'all' || e.at >= Date.now() - Number(f.time))
    && (!f.query.trim() || searchable(e).includes(f.query.trim().toLowerCase()))
}

type DetailTab = 'Details' | 'Input' | 'Output' | 'Approval' | 'Evidence'
function Operation({ event: e, locate, related, initialTab, original, reused }: {
  event: ActivityEvent; locate?: () => void; related?: () => void; initialTab?: DetailTab; original?: () => void; reused?: () => void
}) {
  const [tab, setTab] = useState<DetailTab>(initialTab ?? 'Details')
  const p = evidenceOf(e), times = timings(e)
  const extra = e as unknown as { mcp?: { server: string; tool: string; durationMs?: number }; search?: { names?: string[]; definitions?: number; standalone?: boolean } }
  const rows: [string, number][] = []
  for (const [label, at] of [['Request recorded', e.at], ['Check started', p?.checkAt], ['Prompt presented', p?.waitAt],
    ['User response', p?.waitEndedAt], ['Check resolved', p?.checkResolvedAt], ['Execution started', p?.executionAt],
    ['Execution finished', p?.finishedAt], ['Result recorded', e.completedAt]] as [string, number | undefined][]) {
    if (at != null && Number.isFinite(at)) rows.push([label, at])
  }
  rows.sort((a, b) => a[1] - b[1])
  return <div className="sa-detail">
    <div className="sa-detail-tabs" role="tablist" aria-label="Operation details" onKeyDown={e => {
      const tabs = ['Details', 'Input', 'Output', 'Approval', 'Evidence'] as DetailTab[]
      const index = tabs.indexOf(tab)
      const next = e.key === 'ArrowRight' ? (index + 1) % tabs.length : e.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
        : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1
      if (next < 0) return
      e.preventDefault(); setTab(tabs[next])
      e.currentTarget.querySelectorAll<HTMLButtonElement>('button')[next]?.focus()
    }}>
      {(['Details', 'Input', 'Output', 'Approval', 'Evidence'] as DetailTab[]).map(t =>
        <button key={t} role="tab" tabIndex={tab === t ? 0 : -1} aria-selected={tab === t} onClick={() => setTab(t)}>{t}</button>)}
    </div>
    <div role="tabpanel" className="sa-tab-body">
      {tab === 'Details' && <>
        {extra.mcp && <p>MCP · {extra.mcp.server} · {extra.mcp.tool}
          {extra.mcp.durationMs != null && ' · Reported duration ' + formatDuration(extra.mcp.durationMs)}</p>}
        {e.codeMode && <p>Literal calls in submitted code may not have run.</p>}
        {e.access?.length ? <p>Requested file operation · {e.access.map(a => a.sensitive ? 'Sensitive name match' : a.target).join(' · ')}</p> : null}
        <div className="sa-times">{metrics.filter(m => times[m.key] != null).map(m => <span key={m.key}>{m.label} <strong>{formatDuration(times[m.key]!)}</strong></span>)}</div>
        <ol className="sa-evidence-list">{rows.map(([label, at], i) => <li key={i}><time>{new Date(at).toLocaleTimeString([], { hour12: false })}.{String(Math.floor(at % 1000)).padStart(3, '0')}</time> {label}</li>)}</ol>
        <div className="sa-links">{locate && <button onClick={locate}>Locate in Aquarium</button>}{related && <button onClick={related}>Related files</button>}</div>
      </>}
      {tab === 'Input' && <><pre>{e.access?.some(a => a.sensitive) ? '[Sensitive request hidden]' : displayText(e.input) || 'Request content unavailable.'}</pre>
        {e.input.includes('[Truncated]') && <p>Request truncated in the source.</p>}</>}
      {tab === 'Output' && <><pre>{e.access?.some(a => a.sensitive) ? '[Sensitive output hidden]' : e.result == null ? 'No matching result recorded.' : displayText(e.result)}</pre>
        {e.result?.includes('[Truncated]') && <p>Output truncated in the source.</p>}
        {extra.search?.definitions != null && <p>{extra.search.definitions} returned tool definitions</p>}
        {extra.search?.names?.length ? <ul>{extra.search.names.map((name, i) => <li key={i}>{name}</li>)}</ul> : null}
        {extra.search?.standalone && <p>No matching request ID was recorded.</p>}</>}
      {tab === 'Approval' && (p ? <dl className="sa-facts">
        {([['Decision', p.decision], ['Actor', p.actor], ['Method', p.method], ['Applies to', p.scope],
          ['Lifetime', p.lifetime], ['Rule', p.rule], ['Source', p.source]] as [string, string | undefined][])
          .filter(([, value]) => value).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl> : <p>Approval history unavailable for this operation.</p>)}
      {tab === 'Approval' && p?.prompts?.length ? <ul>{p.prompts.map((prompt, i) =>
        <li key={i}>Prompt · {new Date(prompt.presentedAt).toLocaleString()} · {new Date(prompt.respondedAt).toLocaleString()}</li>)}</ul> : null}
      {tab === 'Approval' && <div className="sa-links">
        {original && <button onClick={original}>View original approval</button>}
        {reused && <button onClick={reused}>View operations using this grant</button>}
      </div>}
      {tab === 'Evidence' && <><p>{activitySource(e)} · {new Date(e.at).toLocaleString()}</p>
        <p>{p ? 'Decision source · ' + p.source : 'No linked approval record.'}</p>
        <p>File paths and code references describe requests. Outcomes require a matching result.</p></>}
    </div>
  </div>
}
function Summary({ snapshot, close, drill, inspect }: {
  snapshot: { events: ActivityEvent[]; checkedAt?: number; limited: boolean }; close: () => void
  drill: (filter: Partial<Filters>) => void; inspect: (e: ActivityEvent) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const summary = useMemo(() => summarizeActivity(snapshot.events), [snapshot])
  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => { if (dialog?.open) dialog.close() }
  }, [])
  const decisions = [...summary.decisions.entries()].filter(([key]) => key !== 'Unknown' || summary.hasApproval)
  return <dialog ref={ref} className="sa-summary" aria-labelledby="sa-summary-title" onCancel={e => { e.preventDefault(); close() }}>
    <header><h2 id="sa-summary-title">Approval &amp; Timing Summary</h2><button onClick={close} autoFocus>Close</button></header>
    <p>{snapshot.limited ? 'Retained records only' : 'Session records'} · {summary.operations.length} operations
      {snapshot.checkedAt != null && ' · Checked ' + clock(snapshot.checkedAt)}</p>
    <div className="sa-summary-section"><h3>Approval breakdown</h3>
      {summary.hasApproval ? decisions.map(([decision, events]) => <button className="sa-summary-row" key={decision} onClick={() => drill({ decision })}>
        <span>{decision}</span><strong>{events.length} ›</strong></button>) : <p>Approval history unavailable. Recorded settings do not establish past decisions.</p>}
    </div>
    <div className="sa-summary-section"><h3>Timing</h3>
      {summary.paired.length > 0 && <p>{summary.paired.length} of {summary.operations.length} operations have both check and execution intervals. Comparison uses these operations.</p>}
      {metrics.map(({ key, label }) => {
        const paired = (key === 'check' || key === 'execution') && summary.paired.length > 0
        const measured = (paired ? summary.paired : summary.measured).filter(x => x.times[key] != null)
        if (!measured.length) return null
        const sum = measured.reduce((n, x) => n + x.times[key]!, 0)
        const longest = [...measured].sort((a, b) => b.times[key]! - a.times[key]!)[0]
        const prompts = key === 'response' ? measured.flatMap(x => responseSamples(x.event)) : []
        const max = paired ? Math.max(...(['check', 'execution'] as const).map(k =>
          summary.paired.reduce((n, x) => n + x.times[k]!, 0)), 1) : Math.max(sum, 1)
        return <div key={key}><button className="sa-summary-row" onClick={() => drill({ metric: key, ...(paired ? { paired: true } : {}) })}>
          <span>{label} <small>· {measured.length} operations</small></span><strong>{formatDuration(sum)} ›</strong>
          <span className="sa-bar" aria-hidden="true"><i style={{ width: (100 * sum / max) + '%' }}/></span></button>
          {key === 'response' && !!prompts.length && <p>Average user response · {formatDuration(prompts.reduce((a, b) => a + b, 0) / prompts.length)} across {prompts.length} measured prompts</p>}
          <button className="sa-longest" onClick={() => inspect(longest.event)}>Longest · {action(longest.event)} · {formatDuration(longest.times[key]!)}</button></div>
      })}
      {!Object.values(summary.counts).some(Boolean) && <p>Separate timings and request-to-result intervals are unavailable.</p>}
      <p>Times are summed across operations. Concurrent work can overlap. User response may be part of a permission check.</p>
    </div>
  </dialog>
}

export function SessionActivity({ session, checkedAt, watching, onRefresh, onAquarium, onFiles, canLocate, reveal }: {
  session: Session; checkedAt?: number; watching?: boolean; onRefresh?: () => void
  onAquarium?: (e: ActivityEvent) => void; onFiles?: (e: ActivityEvent) => void; canLocate?: (e: ActivityEvent) => boolean; reveal?: ActivityEvent | null
}) {
  const liveRecords = useMemo(() => recordsOf(session), [session])
  const [frozen, setFrozen] = useState<ActivityEvent[] | null>(null)
  const records = frozen ?? liveRecords
  const summary = useMemo(() => summarizeActivity(records), [records])
  const [filters, setFilters] = useState<Filters>(initial)
  const [filterOpen, setFilterOpen] = useState(false)
  const [sort, setSort] = useState<'new' | 'old'>('new')
  const [limit, setLimit] = useState(40)
  const [closed, setClosed] = useState<Record<string, boolean>>({})
  const [expanded, setExpanded] = useState<Record<string, DetailTab>>({})
  const [snapshot, setSnapshot] = useState<{ events: ActivityEvent[]; checkedAt?: number; limited: boolean } | null>(null)
  const [previous, setPrevious] = useState<{ filters: Filters; scroll: number; limit: number; closed: Record<string, boolean>; expanded: Record<string, DetailTab>; frozen: ActivityEvent[] | null } | null>(null)
  const summaryButton = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const scrollTarget = useRef<number | null>(null)
  const focusEvent = useRef<string | null>(null)
  const turns = useMemo(() => turnsOf(records), [records])
  const matching = records.filter(e => matches(e, filters))
  const visible = new Set((sort === 'new' ? [...matching].reverse() : matching).slice(0, limit).map(idOf))
  const groups = (sort === 'new' ? [...turns].reverse() : turns).filter(t => t.events.some(e => visible.has(idOf(e))))
  const active = JSON.stringify(filters) !== JSON.stringify(initial)
  const tools = [...new Set(records.flatMap(toolNames))].sort()
  const evidence = summary.hasApproval
  const scroll = () => window.scrollY
  function update(next: Partial<Filters>) { setFilters(old => ({ ...old, ...next })); setLimit(40) }
  function reset() { setFilters(initial); setLimit(40); setFrozen(null); setPrevious(null) }
  function closeSummary() { setSnapshot(null); requestAnimationFrame(() => summaryButton.current?.focus({ preventScroll: true })) }
  function drill(next: Partial<Filters>) {
    setPrevious({ filters, scroll: scroll(), limit, closed, expanded, frozen })
    setFrozen(snapshot?.events ?? frozen); setSnapshot(null); setFilters({ ...initial, ...next }); setLimit(40); setClosed({}); setExpanded({})
    requestAnimationFrame(() => list.current?.scrollIntoView({ block: 'start' }))
  }
  function inspectExact(e: ActivityEvent, tab: DetailTab = 'Details') {
    setPrevious({ filters, scroll: scroll(), limit, closed, expanded, frozen })
    const turn = turns.find(t => t.events.some(x => idOf(x) === idOf(e)))
    setFrozen(snapshot?.events ?? frozen); setSnapshot(null); setFilters(initial); setLimit(records.length)
    setClosed(turn ? { [turn.id]: false } : {}); setExpanded({ [idOf(e)]: tab })
    focusEvent.current = idOf(e)
  }
  useEffect(() => {
    if (focusEvent.current) {
      const el = document.getElementById('sa-' + encodeURIComponent(focusEvent.current))
      el?.scrollIntoView({ block: 'center' }); focusEvent.current = null
    }
    if (scrollTarget.current != null) { window.scrollTo(0, scrollTarget.current); scrollTarget.current = null }
  })
  function restore() {
    if (!previous) return
    setFrozen(previous.frozen); setFilters(previous.filters); setLimit(previous.limit); setClosed(previous.closed); setExpanded(previous.expanded)
    scrollTarget.current = previous.scroll; setPrevious(null)
  }
  const revealId = reveal ? idOf(reveal) : null
  useEffect(() => {
    if (!revealId) return
    const turn = turns.find(t => t.events.some(e => idOf(e) === revealId))
    if (!turn) return
    setFilters(initial); setLimit(records.length); setClosed({ [turn.id]: false })
    setExpanded(old => ({ ...old, [revealId]: 'Details' }))
    focusEvent.current = revealId
  }, [revealId])
  const firstTurn = groups[0]?.id
  function toggleEvent(e: ActivityEvent, tab: DetailTab = 'Details') {
    const id = idOf(e)
    setExpanded(old => {
      const next = { ...old }
      if (old[id]) delete next[id]; else next[id] = tab
      return next
    })
  }
  return <section className="session-card sa-page" aria-label="Conversation and tools">
    <header className="sa-heading"><div><span className="passport-eyebrow">Session records</span><h2>Conversation &amp; Tools</h2></div>
      <div className="sa-links"><button ref={summaryButton} onClick={() => setSnapshot({ events: records, checkedAt, limited: session.limited })}>Approval &amp; Timing Summary</button>
        <span>{watching == null ? '' : watching ? 'Watching' : 'Paused'}{checkedAt != null && ' · ' + clock(checkedAt)}</span>
        {onRefresh && <button onClick={onRefresh}>Refresh</button>}</div></header>
    <div className="sa-chips" aria-label="Record types">
      {activityTypes.map(t => <button key={t.type} aria-pressed={filters.type === t.type} onClick={() => update({ type: filters.type === t.type ? 'all' : t.type })}>
        {t.label} <b>{summary.types[t.type] ?? 0}</b></button>)}
    </div>
    <div className="sa-chips sa-attention">
      {summary.errors > 0 && <button aria-pressed={filters.result === 'error'} onClick={() => update({ result: filters.result === 'error' ? 'all' : 'error' })}>{summary.errors} errors</button>}
      {summary.sensitive > 0 && <button aria-pressed={filters.sensitive} onClick={() => update({ sensitive: !filters.sensitive })}>{summary.sensitive} sensitive requests</button>}
      {evidence && (['Denied', 'Pending'] as const).map(d => {
        const n = summary.decisions.get(d)?.length ?? 0
        return n ? <button key={d} aria-pressed={filters.decision === d} onClick={() => update({ decision: filters.decision === d ? 'all' : d })}>{n} {d.toLowerCase()}</button> : null
      })}
    </div>
    {!evidence && <p className="sa-note">Approval history unavailable in these records.</p>}
    <div className="sa-search"><input type="search" aria-label="Search messages, commands, tools and results" placeholder="Search messages, commands, tools and results"
      value={filters.query} onChange={e => update({ query: e.target.value })}/>
      <button aria-expanded={filterOpen} onClick={() => setFilterOpen(!filterOpen)}>Filters</button>
      {active && <button onClick={reset}>Reset</button>}</div>
    {filterOpen && <div className="sa-filters">
      <label>Record type<select value={filters.type} onChange={e => update({ type: e.target.value as Filters['type'] })}><option value="all">All</option>
        {activityTypes.map(t => <option key={t.type} value={t.type}>{t.label}</option>)}</select></label>
      <label>Tool<select value={filters.tool} onChange={e => update({ tool: e.target.value })}><option value="">All</option>{tools.map(t => <option key={t}>{t}</option>)}</select></label>
      <label>Time<select value={filters.time} onChange={e => update({ time: e.target.value })}><option value="all">All</option>
        <option value="3600000">Last hour</option><option value="86400000">Last 24 hours</option><option value="604800000">Last 7 days</option></select></label>
      <label>Outcome<select value={filters.result} onChange={e => update({ result: e.target.value as Filters['result'] })}><option value="all">All</option>
        <option value="success">Success reported</option><option value="error">Error reported</option><option value="result">Result recorded</option><option value="missing">No result recorded</option></select></label>
      <label>File<input value={filters.file} onChange={e => update({ file: e.target.value })} placeholder="File name"/></label>
      <label className="sa-check"><input type="checkbox" checked={filters.sensitive} onChange={e => update({ sensitive: e.target.checked })}/> Sensitive only</label>
      {evidence && (['actor', 'method', 'scope', 'lifetime'] as const).map(field => {
        const values = [...new Set(summary.operations.map(e => evidenceOf(e)?.[field]).filter((v): v is string => !!v))]
        return values.length ? <label key={field}>{field === 'scope' ? 'Applies to' : field[0].toUpperCase() + field.slice(1)}
          <select value={filters[field] ?? ''} onChange={e => update({ [field]: e.target.value })}><option value="">All</option>
            {values.map(v => <option key={v}>{v}</option>)}</select></label> : null
      })}
      {(['check', 'execution'] as const).map(key => summary.counts[key] > 0 && <label key={key}>
        {key === 'check' ? 'Check time' : 'Execution'} longer than (seconds)
        <input type="number" min="0" step="any" value={filters[key] ?? ''} placeholder="Any"
          onChange={e => update({ [key]: e.target.value })}/></label>)}
      {evidence && <label>Decision<select value={filters.decision} onChange={e => update({ decision: e.target.value as Filters['decision'] })}>
        <option value="all">All</option>{[...summary.decisions.keys()].map(d => <option key={d}>{d}</option>)}</select></label>}
    </div>}
    <div className="sa-controls">
      {([['user', 'User'], ['assistant', 'Assistant'], ['tools', 'Tools']] as const).map(([key, label]) =>
        <label key={key}><input type="checkbox" checked={filters.category.includes(key)} onChange={() => update({
          category: filters.category.includes(key) ? filters.category.filter(c => c !== key) : [...filters.category, key]
        })}/> {label}</label>)}
      <div className="sa-links"><select aria-label="Turn order" value={sort} onChange={e => setSort(e.target.value as 'new' | 'old')}>
        <option value="new">Latest first</option><option value="old">Oldest first</option></select>
        <button onClick={() => setClosed(Object.fromEntries(groups.map(g => [g.id, !groups.every(x => closed[x.id] ?? x.id !== firstTurn)])) )}>
          {groups.length && groups.every(g => closed[g.id] ?? g.id !== firstTurn) ? 'Expand all' : 'Collapse all'}</button></div>
    </div>
    {previous && <div className="sa-links"><button onClick={restore}>Restore previous view</button>
      {filters.grantId && <button onClick={() => update({ grantId: undefined, decision: 'all' })}>Remove grant filter</button>}
      {filters.metric && <button onClick={() => update({ metric: undefined, paired: undefined })}>Remove timing filter</button>}
      {filters.decision !== 'all' && <button onClick={() => update({ decision: 'all' })}>Remove decision filter</button>}</div>}
    <div ref={list} className="sa-turns">
      {groups.map((turn, index) => {
        const isClosed = closed[turn.id] ?? turn.id !== firstTurn
        const shown = turn.events.filter(e => visible.has(idOf(e)))
        const ops = turn.events.filter(isOperation)
        return <section className="sa-turn" key={turn.id}>
          <button className="sa-turn-heading" aria-expanded={!isClosed} onClick={() => setClosed(old => ({ ...old, [turn.id]: !isClosed }))}>
            <span>{isClosed ? '▸' : '▾'} {turn.prompt ? 'Turn · ' + clock(turn.prompt.at) : 'Earlier context unavailable'}
              {isClosed && turn.prompt && <small>{preview(turn.prompt.input)}</small>}</span>
            <span>{ops.length} operations{shown.length !== turn.events.length && ' · Partial view'}</span>
          </button>
          {!isClosed && <div className="sa-turn-body">
            {turn.prompt && !shown.some(e => idOf(e) === idOf(turn.prompt!)) && <p className="sa-note">Context · {preview(turn.prompt.input)}</p>}
            {shown.map(e => {
            const id = idOf(e), op = toolEvent(e), tab = expanded[id], d = decisionOf(e), t = timings(e)
            return <article key={id} id={'sa-' + encodeURIComponent(id)} className={'sa-record kind-' + activityType(e)}>
              {!op ? <div className="sa-message"><strong>{action(e)}</strong><p>{e.input || 'Message unavailable.'}</p></div> :
                <><div className="sa-operation">
                  <button className="sa-action" aria-expanded={!!tab} onClick={() => toggleEvent(e)}>
                    <span className="sa-icon"><ActivityIcon type={activityType(e)}/></span><span><small>{clock(e.at)}</small><strong>{action(e)}</strong></span></button>
                  {evidence && <button className="sa-decision" onClick={() => setExpanded(old => ({ ...old, [id]: 'Approval' }))}>{d}</button>}
                  <span className={'sa-outcome ' + outcome(e)}>{activityStatus(e)}</span>
                  <span className="sa-timing">{t.check != null && formatDuration(t.check)}{t.execution != null && ' · ' + formatDuration(t.execution)}
                    {t.check == null && t.execution == null && t.total != null && 'Request to result ' + formatDuration(t.total)}</span>
                  <button className="sa-chevron" aria-label={tab ? 'Close details' : 'Open details'} onClick={() => toggleEvent(e)}>{tab ? '−' : '›'}</button>
                </div>
                {tab && <Operation key={id + tab} event={e} initialTab={tab}
                  original={d === 'Prior grant' && evidenceOf(e)?.originalId && records.some(x => idOf(x) === evidenceOf(e)?.originalId && decisionOf(x).startsWith('User · '))
                    ? () => inspectExact(records.find(x => idOf(x) === evidenceOf(e)?.originalId)!, 'Approval') : undefined}
                  reused={d.startsWith('User · ') && records.some(x => decisionOf(x) === 'Prior grant' && evidenceOf(x)?.originalId === id)
                    ? () => drill({ decision: 'Prior grant', grantId: id }) : undefined}
                  locate={onAquarium && (!canLocate || canLocate(e)) ? () => onAquarium(e) : undefined}
                  related={onFiles && e.access?.some(a => !a.sensitive) ? () => onFiles(e) : undefined}/>}</>}
            </article>
          })}</div>}
        </section>
      })}
      {!groups.length && <div className="sa-note">No records match these filters. <button onClick={reset}>Clear filters</button></div>}
    </div>
    {matching.length > limit && <button className="sa-more" onClick={() => setLimit(limit + 40)}>Show older activity</button>}
    {snapshot && <Summary snapshot={snapshot} close={closeSummary} drill={drill} inspect={inspectExact}/>}
  </section>
}
