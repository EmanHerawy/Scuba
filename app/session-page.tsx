import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { AgentEvent, Session } from './session'
import type { SessionFile, SettingSection } from './passport-data'
import { SessionSources, TokenFacts } from './session-sources.tsx'
import { groupSessionFiles } from './session-index'
import { sessionName, shortSessionId } from './session-groups'
import { AquariumView } from './aquarium'
import type { RelatedSessionLoader } from './aquarium-linked-sessions'
import { recordRef, resolveEvent } from './aquarium-selection'
import type { EventRef as AquariumRef } from './aquarium-selection'
import { RecordDetail } from './record-detail'
import { SessionActivity } from './session-activity'
import type { InsightRequest } from './session-activity'
import { SessionInsights } from './session-insights'
import type { InsightSnapshot, InsightTab, InsightTarget } from './session-insights'
import { recordsOf } from './session-activity-data'
import { sumUsage } from './session-insights-data'
import { InstructionsMemory, useMemoryCatalog } from './instructions-memory'
import type { MemoryLocation } from './instructions-memory'
import type { MemorySource } from './session-memory-data'
import { SessionAccess } from './session-access'
import { entryStatus } from './access-records.ts'
import { aquariumGraph } from './aquarium-layout'
import { resolveNode } from './aquarium-selection'
import { ActivityIcon } from './activity-icon'
import { activityPreview, activitySource, activityStatus, activityTitle, activityType, activityTypes } from './activity-presentation'
import type { ActivityType } from './activity-presentation'
import { outcome, searchable, toolEvent } from './activity-filters'
import type { Outcome } from './activity-filters'
import { capabilities, eventRef, folderGroups, sameEvent, scriptCommandResults, sessionRecords, usage } from './session-overview-data'
import type { EventRef, FolderGroup, UsedTool } from './session-overview-data'
import agentPortrait from './art/agent-portrait.png?no-inline'
import './session-page.css'
import './detail-modal.css'
import { sessionTabs } from './session-navigation'
import type { SessionTab } from './session-navigation'
export { sessionTabs } from './session-navigation'
export type { SessionTab } from './session-navigation'

type Filters = { query: string; type: ActivityType | 'all'; result: Outcome | 'all' }
const emptyFilters: Filters = { query: '', type: 'all', result: 'all' }
type Panel = { kind: 'event'; ref: EventRef } | { kind: 'folder'; key: string }
  | { kind: 'permissions' | 'tools' | 'mcp' | 'usage' | 'sources' }

const date = (at?: number) => at == null || !Number.isFinite(at) ? 'Unavailable' : new Date(at).toLocaleString()
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const age = (at?: number) => at == null ? 'Not checked' : Math.max(0, Math.floor((Date.now() - at) / 1000)) + 's ago'
function span(at?: number) {
  if (at == null) return 'Unavailable'
  const minutes = Math.max(0, Math.floor(at / 60000))
  return minutes ? Math.floor(minutes / 60) + 'h ' + minutes % 60 + 'm' : Math.max(0, Math.floor(at / 1000)) + 's'
}
function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className="session-facts">{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
}
function LinkRow({ label, value, onClick }: { label: string; value: ReactNode; onClick: () => void }) {
  return <button className="session-link-row" onClick={onClick}><span>{label}</span><strong>{value}</strong><span aria-hidden="true">›</span></button>
}
function FactSection({ title, children }: { title: string; children: ReactNode }) {
  return <details className="session-fact-section" open={window.matchMedia('(min-width: 901px)').matches}>
    <summary><h3>{title}</h3></summary>{children}
  </details>
}

function SessionPicker({ files, activeKey, selection, onSelect }: {
  files: SessionFile[]; activeKey: string | null; selection: string | null; onSelect: (key: string) => void
}) {
  const groups = groupSessionFiles(files)
  const group = groups.find(item => item.files.some(file => file.key === activeKey))
  return <div className="session-page-picker">
    <label>Switch session
      <select value={group?.files[0].key ?? selection ?? ''} onChange={e => onSelect(e.target.value)}>
        {!group && <option value={selection ?? ''}>{selection ? 'Selected source unavailable' : 'No sessions found'}</option>}
        {groups.map(item => <option key={item.identity} value={item.files[0].key}>{sessionName(item.files[0])}</option>)}
      </select>
    </label>
    {group && group.files.length > 1 && <label>Source file
      <select value={activeKey ?? ''} onChange={e => onSelect(e.target.value)}>
        {group.files.map((file, index) => <option key={file.key} value={file.key}>
          {index === 0 ? 'Latest file' : 'Other file'} · {date(file.modified_ms)}</option>)}
      </select>
    </label>}
    {group && !group.files.find(file => file.key === activeKey)?.during_run &&
      <span className="session-page-warning">File predates this container run</span>}
  </div>
}

export function SessionPage(props: {
  session?: Session; files: SessionFile[]; selection: string | null; activeKey: string | null
  onSelect: (key: string) => void; loadRelatedSession?: RelatedSessionLoader; tab: SessionTab; onTab: (tab: SessionTab) => void
  loading: boolean; error: string; checkedAt?: number; removed: boolean; duringRun?: boolean
  settings?: SettingSection[]; settingsCheckedAt?: number; profileHome?: string
  watching: boolean; onWatchingChange: (value: boolean) => void; onRefresh: () => void
  initialSelection?: AquariumRef | null; memorySource?: MemorySource
}) {
  return <div className="session-page">
    <SessionPicker files={props.files} selection={props.selection} activeKey={props.activeKey} onSelect={props.onSelect}/>
    <nav className="session-page-tabs" aria-label="Session views">
      {sessionTabs.map(tab => <button key={tab} aria-current={props.tab === tab ? 'page' : undefined}
        onClick={() => props.onTab(tab)}>{tab}</button>)}
    </nav>
    {props.session ? <SessionContent key={props.activeKey} {...props} session={props.session}/>
      : <section className="session-card"><h2>Session unavailable</h2>
        <p role="status">{props.loading ? 'Loading the selected session…' : props.error || 'The selected session source could not be read.'}</p>
        <button onClick={props.onRefresh}>Retry</button></section>}
  </div>
}

function SessionContent({ session, tab, onTab, checkedAt, error, removed, duringRun, settings: userSettings, settingsCheckedAt, watching, onWatchingChange, onRefresh, initialSelection, memorySource, files, onSelect, profileHome, loadRelatedSession }: {
  session: Session; tab: SessionTab; onTab: (tab: SessionTab) => void; checkedAt?: number
  files: SessionFile[]; onSelect: (key: string) => void; loadRelatedSession?: RelatedSessionLoader
  error: string; removed: boolean; duringRun?: boolean; watching: boolean
  settings?: SettingSection[]; settingsCheckedAt?: number; profileHome?: string
  onWatchingChange: (value: boolean) => void; onRefresh: () => void
  initialSelection?: AquariumRef | null; memorySource?: MemorySource
}) {
  const records = useMemo(() => sessionRecords(session), [session])
  const used = useMemo(() => capabilities(records), [records])
  const folders = useMemo(() => folderGroups(records), [records])
  const totals = useMemo(() => usage(records), [records])
  const scriptCommands = useMemo(() => scriptCommandResults(records), [records])
  const tokens = useMemo(() => session.insights?.usage.length ? sumUsage(session.insights.usage) : undefined, [session])
  const graph = useMemo(() => aquariumGraph(session), [session])
  const [memoryOpen, setMemoryOpen] = useState<{ session: Session; source?: MemorySource; location?: MemoryLocation } | null>(null)
  const [memoryRoute, setMemoryRoute] = useState<{ session: Session; source?: MemorySource; location: MemoryLocation } | null>(null)
  const memoryOrigin = useRef<{ element: HTMLElement | null; x: number; y: number } | null>(null)
  const catalog = useMemoryCatalog(memoryOpen ? memoryOpen.source : memorySource, tab === 'Overview' || !!memoryOpen)
  const [insights, setInsights] = useState<InsightSnapshot | null>(null)
  const [insightRoute, setInsightRoute] = useState<InsightSnapshot | null>(null)
  const [insightRequest, setInsightRequest] = useState<InsightRequest | null>(null)
  const insightOrigin = useRef<{ element: HTMLElement | null; entry: string; x: number; y: number } | null>(null)
  const requestNumber = useRef(0)
  const [filters, setFilters] = useState<Filters>(emptyFilters)
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [limit, setLimit] = useState(40)
  const [activityReveal, setActivityReveal] = useState<EventRef | null>(null)
  const [selected, setSelected] = useState<EventRef | null>(null)
  const [aquariumSelection, setAquariumSelection] = useState<AquariumRef | null>(null)
  const [aquariumVisited, setAquariumVisited] = useState(tab === 'Aquarium')
  const [fromAquarium, setFromAquarium] = useState(false)
  const [stack, setStack] = useState<Panel[]>([])
  const [focusFiles, setFocusFiles] = useState(0)
  const [copied, setCopied] = useState('')
  const modalTitle = useId()
  const dialog = useRef<HTMLDialogElement>(null)
  const origin = useRef<HTMLElement | null>(null)
  const panel = stack.at(-1)
  const selectedEvent = selected && records.find(event => sameEvent(event, selected))
  const matches = records.filter(event => (filters.type === 'all' || activityType(event) === filters.type)
    && (filters.result === 'all' || (toolEvent(event) && outcome(event) === filters.result))
    && (!filters.query.trim() || searchable(event).includes(filters.query.trim().toLowerCase())))
  const activeFilters = filters.type !== 'all' || filters.result !== 'all' || !!filters.query

  useEffect(() => { if (tab === 'Aquarium') setAquariumVisited(true) }, [tab])
  useEffect(() => {
    if (!initialSelection) return
    setAquariumSelection(initialSelection)
    const event = resolveEvent(session, initialSelection)
    if (event) setSelected(eventRef(event))
  }, [initialSelection])

  useLayoutEffect(() => {
    const el = dialog.current
    if (!el || !panel) return
    if (!el.open) {
      origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      el.showModal()
      el.querySelector<HTMLButtonElement>('.session-inspector-top button:last-child')?.focus()
    }
    else el.querySelector<HTMLElement>('.session-panel-title')?.focus()
  }, [panel])
  function openInsights(originTab: 'Overview' | 'Activity', initial: InsightTab = 'Approval & Timing', entry: string = originTab) {
    if (insightRoute) { returnToInsights(initial); return }
    const element = document.activeElement instanceof HTMLElement ? document.activeElement : null
    insightOrigin.current = { element, entry, x: window.scrollX, y: window.scrollY }
    setInsights({ session, events: recordsOf(session), checkedAt, limited: session.limited, origin: originTab, tab: initial })
  }
  function closeInsights() {
    setInsights(null)
    const saved = insightOrigin.current
    insightOrigin.current = null
    if (saved) requestAnimationFrame(() => {
      const fallback = document.querySelector<HTMLElement>('[data-insights-entry="' + saved.entry + '"]')
      const el = saved.element?.isConnected && saved.element.getClientRects().length ? saved.element : fallback
      el?.focus({ preventScroll: true }); window.scrollTo(saved.x, saved.y)
    })
  }
  function navigateInsight(target: InsightTarget, activeTab: InsightTab) {
    if (!insights) return
    setInsightRoute({ ...insights, tab: activeTab }); setInsights(null)
    setInsightRequest({ id: ++requestNumber.current, events: insights.events, target })
    onTab('Activity')
  }
  function returnToInsights(next?: InsightTab) {
    if (!insightRoute) return
    setInsightRequest(null); setInsightRoute(null)
    onTab(insightRoute.origin)
    setInsights({ ...insightRoute, tab: next ?? insightRoute.tab })
  }
  useEffect(() => {
    if (tab !== 'Activity' && insightRoute && !insights) {
      setInsightRoute(null); setInsightRequest(null); insightOrigin.current = null
    }
  }, [tab, insightRoute, insights])
  function openMemory() {
    if (memoryRoute) { returnToMemory(); return }
    memoryOrigin.current = { element: document.activeElement instanceof HTMLElement ? document.activeElement : null,
      x: window.scrollX, y: window.scrollY }
    setMemoryOpen({ session, source: memorySource })
  }
  function closeMemory() {
    setMemoryOpen(null)
    const saved = memoryOrigin.current
    memoryOrigin.current = null
    if (saved) requestAnimationFrame(() => {
      const el = saved.element?.isConnected && saved.element.getClientRects().length
        ? saved.element : document.querySelector<HTMLElement>('[data-memory-entry]')
      el?.focus({ preventScroll: true }); window.scrollTo(saved.x, saved.y)
    })
  }
  function memoryActivity(event: AgentEvent, location: MemoryLocation) {
    if (!memoryOpen) return
    setMemoryRoute({ ...memoryOpen, location }); setMemoryOpen(null)
    setInsightRequest({ id: ++requestNumber.current, events: recordsOf(memoryOpen.session), target: { event } })
    onTab('Activity')
  }
  function returnToMemory() {
    if (!memoryRoute) return
    setInsightRequest(null); setMemoryRoute(null)
    onTab('Overview'); setMemoryOpen(memoryRoute)
  }
  useEffect(() => {
    if (tab !== 'Activity' && memoryRoute && !memoryOpen) {
      setMemoryRoute(null); setInsightRequest(null); memoryOrigin.current = null
    }
  }, [tab, memoryRoute, memoryOpen])
  function closePanel() {
    dialog.current?.close()
    setStack([])
    const element = origin.current
    if (element?.isConnected) element.focus({ preventScroll: true })
    origin.current = null
  }
  function openPanel(next: Panel) {
    setStack(old => [...old, next])
  }
  function inspect(event: AgentEvent) {
    const ref = eventRef(event); setSelected(ref); setAquariumSelection(recordRef(event)); openPanel({ kind: 'event', ref })
  }
  function changeTab(next: SessionTab) { closePanel(); onTab(next) }
  function openFiles() { setFocusFiles(n => n + 1); changeTab('Access') }
  function openAquarium(ref?: EventRef | null) {
    setActivityReveal(null)
    if (ref) {
      setSelected(ref)
      const event = records.find(item => sameEvent(item, ref))
      if (event) setAquariumSelection(recordRef(event))
    }
    changeTab('Aquarium')
  }
  function selectAquarium(ref: AquariumRef | null) {
    setAquariumSelection(ref)
    const event = resolveEvent(session, ref)
    setSelected(event ? eventRef(event) : null)
  }
  function updateFilters(next: Partial<Filters>) { setFilters(old => ({ ...old, ...next })); setLimit(40) }
  async function copyId() {
    try { await navigator.clipboard.writeText(session.id); setCopied('Copied') }
    catch { setCopied('Copy unavailable') }
  }
  const spanValue = session.firstEventAt != null && session.lastEventAt != null
    ? span(session.lastEventAt - session.firstEventAt) : 'Unavailable'
  const settings: [string, ReactNode][] = session.provider === 'Claude Code'
    ? [['Permission mode', session.mode || 'Unavailable']]
    : [['Approval policy', session.approvalPolicy || 'Unavailable'], ['Command sandbox', session.sandbox || 'Unavailable'],
      ...(session.agentNetwork ? [['Agent network', session.agentNetwork] as [string, ReactNode]] : [])]
  const errors = totals.errors
  const showActivity = (compact: boolean) => <section className={compact ? 'session-card session-recent' : 'session-card session-full-activity'}>
    <div className="session-section-heading"><div><span className="passport-eyebrow">Session records</span>
      <h2>{compact ? 'Recent activity' : 'Activity'}</h2></div>
      {!compact && fromAquarium && <button onClick={() => changeTab('Aquarium')}>Back to Aquarium</button>}
      {compact && <div className="session-health" role="status"><i className={error || removed || !watching ? '' : 'on'}/>
        {removed ? 'Source unavailable' : error ? 'Refresh failed' : watching ? 'Watching' : 'Source paused'} · {age(checkedAt)}</div>}
    </div>
    {compact && <div className="session-attention">
      {errors > 0 && <button onClick={() => updateFilters({ ...emptyFilters, result: filters.result === 'error' ? 'all' : 'error' })}>
        {errors} reported {errors === 1 ? 'error' : 'errors'}</button>}

    </div>}
    <div className="session-search-row">
      <label className="session-search"><span className="passport-sr">Search activity</span>
        <input type="search" placeholder="Search activity" value={filters.query} onChange={e => updateFilters({ query: e.target.value })}/></label>
      <button aria-expanded={filtersOpen} onClick={() => setFiltersOpen(!filtersOpen)}>Filters{activeFilters ? ' · Active' : ''}</button>
    </div>
    {filtersOpen && <div className="session-filter-fields">
      <label>Record type<select value={filters.type} onChange={e => updateFilters({ type: e.target.value as Filters['type'] })}>
        <option value="all">All types</option>{activityTypes.map(type => <option key={type.type} value={type.type}>{type.label}</option>)}
      </select></label>
      <label>Outcome<select value={filters.result} onChange={e => updateFilters({ result: e.target.value as Filters['result'] })}>
        <option value="all">All outcomes</option><option value="success">Success reported</option>
        <option value="error">Error reported</option><option value="result">Result recorded</option><option value="missing">No result recorded</option>
      </select></label>
    </div>}
    {activeFilters && <button className="session-clear" onClick={() => { setFilters(emptyFilters); setLimit(40) }}>Clear filters</button>}
    <div className="session-record-list">{matches.slice(0, compact ? 8 : limit).map(event =>
      <button className={'session-record kind-' + activityType(event)} key={event.key + ':' + event.at}
        aria-pressed={sameEvent(event, selected)}
        onClick={() => inspect(event)}>
        <span className="session-record-icon"><ActivityIcon type={activityType(event)}/></span>
        <span className="session-record-text"><strong>{activityTitle(event)}</strong>
          <small>{activityPreview(event).replace(/\s+/g, ' ').slice(0, 120) || activitySource(event)}</small></span>
        <span className="session-record-meta"><time dateTime={new Date(event.at).toISOString()} title={date(event.at)}>{clock(event.at)}</time>
          {toolEvent(event) && <small className={outcome(event) === 'error' ? 'error' : ''}>{activityStatus(event)}</small>}</span>
        <span aria-hidden="true" className="session-chevron">›</span>
      </button>)}
      {!matches.length && <p className="session-empty">No records match these filters.</p>}
    </div>
    <div className="session-section-actions">
      {compact ? <button onClick={() => changeTab('Activity')}>View all activity</button> :
        matches.length > limit && <button onClick={() => setLimit(limit + 40)}>Show older records</button>}
      {compact && <button onClick={() => openAquarium(selected)}>Open Aquarium</button>}
      {!compact && <small>{matches.length} matching records</small>}
    </div>
  </section>

  return <>
    {(error || removed || duringRun === false || session.limited) && <p className="session-page-warning" role="status">
      {removed ? 'Showing the last collected session. The container is unavailable. ' : error ? error + ' ' : ''}
      {duringRun === false && 'This file predates the current container run. '}
      {session.limited && 'Some records were omitted. Counts cover retained records.'}
    </p>}
    {tab === 'Overview' && <div className="session-layout">
      <section className="session-card session-profile"><div className="session-profile-heading"><span className="passport-eyebrow">Session</span><h2>Overview</h2>
        <div className="session-identity"><img src={agentPortrait} alt="" width="78" height="78"/>
          <div><h3>{'Session · ' + shortSessionId(session.id)}</h3><p>{session.provider}</p></div></div></div>
        <FactSection title="Session details">
          <Facts rows={[
            ['Model · last recorded', session.model || 'Unavailable'],
            ['Started', date(session.started)], ['Observed span', spanValue],
            ['Last event', date(session.lastEventAt)]
          ]}/>
          <div className="session-copy"><code title={session.id}>{shortSessionId(session.id)}</code>
            <button onClick={() => void copyId()}>Copy ID</button><small role="status">{copied}</small></div>
        </FactSection>
        <FactSection title="Workspace">
          <Facts rows={[['Recorded directory', session.cwd || 'Unavailable']]}/>
        </FactSection>
        <FactSection title="Permissions">
          <Facts rows={settings}/><LinkRow label="Recorded settings" value="Details" onClick={() => openPanel({ kind: 'permissions' })}/>
        </FactSection>
        <FactSection title="Instructions & Memory">
          <button data-memory-entry className="session-link-row" onClick={openMemory}>
            <span>Instructions &amp; Memory</span><strong>{catalog.data ? catalog.data.files.filter(f => f.kind === 'Instructions').length + ' instructions · '
              + catalog.data.files.filter(f => f.kind === 'Memory').length + ' memory' : catalog.status === 'loading' ? 'Checking' : 'Inspect'}</strong><span>›</span>
          </button>
        </FactSection>
        <FactSection title="Capabilities">
          <p className="session-note">In retained records</p>
          <button data-insights-entry="Overview" className="session-link-row" onClick={() => openInsights('Overview')}>
            <span>Session Insights</span><strong>Inspect</strong><span>›</span>
          </button>
          <LinkRow label="Tools used" value={used.tools.length} onClick={() => openPanel({ kind: 'tools' })}/>
          <LinkRow label="MCP tools used" value={used.mcp.length} onClick={() => openPanel({ kind: 'mcp' })}/>
        </FactSection>
        <button className="session-data-button" onClick={() => openPanel({ kind: 'sources' })}>Data sources</button>
      </section>
      <div className="session-main-column">{showActivity(true)}
        <section className="session-card"><div className="session-section-heading"><div><span className="passport-eyebrow">File activity</span>
          <h2>Workspace &amp; folders</h2></div></div>
          <p className="session-note">Reported successful operations and other requests are shown separately.</p>
          {folders.length ? folders.slice(0, 4).map(folder => <FolderRow key={folder.key} folder={folder}
            onClick={() => openPanel({ kind: 'folder', key: folder.key })}/>) : <p className="session-empty">No file requests in retained records.</p>}
          <div className="session-section-actions"><button onClick={openFiles}>View all files</button></div>
        </section>
        <section className="session-card"><span className="passport-eyebrow">Retained records</span><h2>Session usage</h2>
          <div className="session-usage-grid">
            {([['User requests', totals.user], ['Tool calls', totals.tools], ['Commands', totals.commands]] as const)
              .map(([label, count]) => <button key={label} onClick={() => openPanel({ kind: 'usage' })}><strong>{count}</strong><span>{label}</span></button>)}
          </div>
          <button data-insights-entry="Token Usage" className="session-link-row" onClick={() => openInsights('Overview', 'Token Usage', 'Token Usage')}>
            <span>Token usage</span><strong>{tokens?.total != null ? tokens.total.toLocaleString() + ' total' : tokens ? 'Reported counters' : 'Not recorded'}</strong><span>›</span>
          </button>
          <p className="session-note">Commands count direct requests and execution records. Tool calls count requests. Token counts come from recorded usage.
            {scriptCommands > 0 && ' Scripts also reported ' + scriptCommands + ' command results, which may overlap with execution records.'}</p>
        </section>
      </div>
    </div>}
    <div hidden={tab !== 'Activity'}>
      {insightRoute && <button onClick={() => returnToInsights()}>Back to Session Insights</button>}
      {memoryRoute && <button onClick={returnToMemory}>Back to Instructions &amp; Memory</button>}
      {fromAquarium && <button onClick={() => changeTab('Aquarium')}>Back to Aquarium</button>}
      {fromAquarium && aquariumSelection && !selectedEvent && <p className="session-page-warning" role="status">The selected Aquarium event is no longer in the retained source.</p>}
      <SessionActivity session={session} checkedAt={checkedAt} watching={watching} onRefresh={onRefresh}
        onInsights={() => openInsights('Activity')} insightRequest={insightRequest}
        reveal={activityReveal ? records.find(e => sameEvent(e, activityReveal)) || null : fromAquarium ? selectedEvent || null : null}
        canLocate={e => !!resolveNode(graph, recordRef(e))}
        onAquarium={e => { setFromAquarium(false); openAquarium(eventRef(e)) }}
        onFiles={openFiles}/>
    </div>
    <section hidden={tab !== 'Access'} className="session-card"><span className="passport-eyebrow">Session records</span>
      <h2>Access</h2><p className="session-note">Explore file interactions and web requests. Results are shown when the session recorded them.</p>
      <SessionAccess records={records} active={tab === 'Access'} focusFiles={focusFiles} checkedAt={checkedAt} stale={!!error || removed} limited={session.limited}
        onActivity={ref => { setActivityReveal(ref); setFromAquarium(false); changeTab('Activity') }}
        onWebActivity={() => {
          const event = records.find(e => activityType(e) === 'web')
          setActivityReveal(event ? eventRef(event) : null); setFromAquarium(false); changeTab('Activity')
        }}
        onSources={() => openPanel({ kind: 'sources' })}/>
    </section>
    {(tab === 'Aquarium' || aquariumVisited) && <div hidden={tab !== 'Aquarium'}>
      <AquariumView session={session} duringRun={duringRun} sourceError={error}
        files={files} loadRelatedSession={loadRelatedSession}
        onOpenRelated={id => {
          const file = files.filter(f => f.session_id?.toLowerCase() === id.toLowerCase())
            .sort((a, b) => b.modified_ms - a.modified_ms)[0]
          if (file) { onTab('Activity'); onSelect(file.key) }
        }}
        sourceRemoved={removed} watching={watching} onWatchingChange={onWatchingChange} checkedAt={checkedAt}
        visible={tab === 'Aquarium'} selection={aquariumSelection} onSelect={selectAquarium}
        onAll={() => { setFromAquarium(true); changeTab('Activity') }} onSources={() => openPanel({ kind: 'sources' })}/>
    </div>}
    {memoryOpen && <InstructionsMemory session={memoryOpen.session} source={memoryOpen.source} catalog={catalog}
      initial={memoryOpen.location} close={closeMemory} onActivity={memoryActivity}/>}
    {insights && <SessionInsights snapshot={insights} close={closeInsights} navigate={navigateInsight}/>}
    <dialog ref={dialog} className="session-inspector session-detail-modal" aria-labelledby={modalTitle} onCancel={e => { e.preventDefault(); closePanel() }} onClick={e => { if (e.target === e.currentTarget) closePanel() }}>
      {panel && <><div className="session-inspector-top">
        {stack.length > 1 && <button onClick={() => setStack(old => old.slice(0, -1))}>Back</button>}
        <h2 id={modalTitle} className="session-panel-title" tabIndex={-1}>{panel.kind === 'event' ? 'Record details' : panel.kind === 'folder' ? 'Folder activity'
          : panel.kind === 'permissions' ? 'Recorded settings' : panel.kind === 'tools' ? 'Tools used'
          : panel.kind === 'mcp' ? 'MCP tools used' : panel.kind === 'usage' ? 'Session usage' : 'Data sources'}</h2>
        <button onClick={closePanel} autoFocus>Close</button></div>
        <div className="session-inspector-body">
          {panel.kind === 'event' && (() => {
            const event = records.find(item => sameEvent(item, panel.ref))
            return event ? <><div className="session-record-heading"><div><span className="passport-eyebrow">{activitySource(event)}</span>
              <h3>{activityTitle(event)}</h3><p className="session-note">{date(event.at)}</p></div>
              {toolEvent(event) && <span className={'session-record-status' + (outcome(event) === 'error' ? ' is-error' : '')}>{activityStatus(event)}</span>}</div>
              <div className="timeline session-record-detail"><RecordDetail event={event}/></div>
              <div className="session-section-actions"><button onClick={() => openAquarium(panel.ref)}>Open Aquarium</button>
                <button onClick={() => changeTab('Activity')}>View all activity</button></div></>
              : <p className="session-empty">This record is no longer in the retained source.</p>
          })()}
          {panel.kind === 'permissions' && <><p className="session-note">Last recorded session settings · {date(session.settingsAt)}</p>
            <Facts rows={settings}/>{!!session.approvalDetails?.length && <Facts rows={session.approvalDetails.map(detail => {
              const split = detail.lastIndexOf(': '); return split < 0 ? [detail, 'Recorded'] : [detail.slice(0, split), detail.slice(split + 2)]
            })}/>}
            <p className="session-note">These settings do not establish who approved an action. See Activity for linked approval evidence.</p></>}
          {(panel.kind === 'tools' || panel.kind === 'mcp') && <><p className="session-note">Distinct identities in retained records.</p>
            {(panel.kind === 'tools' ? used.tools : used.mcp).map(row => <ToolRows key={row.name} row={row} onInspect={inspect}/>)}
            {!(panel.kind === 'tools' ? used.tools : used.mcp).length && <p className="session-empty">No matching invocations in retained records.</p>}</>}
          {panel.kind === 'folder' && (() => {
            const folder = folders.find(item => item.key === panel.key)
            return folder ? <><h3>{folder.label}</h3><p className="session-note">{folder.scope === 'primary' ? 'Recorded directory' :
              folder.scope === 'outside' ? 'Outside recorded directory' : 'Location unresolved'} · Requests may include unknown outcomes.</p>
              {folder.entries.map(({ event, access, reported }, index) => <button className="session-link-row" key={event.key + ':' + index}
                onClick={() => openPanel({ kind: 'event', ref: eventRef(event) })}><span>{access.operation} · {access.target}
                  <small>{reported ? 'Success reported' : event.commandStatus === 'declined'
                    || (event.kind === 'Command' && event.execution && event.exit != null && !event.reportedByCode)
                    ? entryStatus(event) : 'Request · outcome unverified'} · {clock(event.at)}</small></span><span>›</span></button>)}
              <div className="session-section-actions"><button onClick={openFiles}>View all files</button></div></>
              : <p className="session-empty">Folder records are no longer available.</p>
          })()}
          {panel.kind === 'usage' && <><p className="session-note">Counts in retained records. Commands count direct requests and execution records.
            {scriptCommands > 0 && ' Scripts also reported ' + scriptCommands + ' command results, which may overlap with execution records.'}</p>
            <Facts rows={[[ 'User requests', totals.user ], [ 'Tool calls', totals.tools ], [ 'Commands', totals.commands ]]}/>
            <h3>Token usage</h3><TokenFacts session={session}/>
            {records.filter(event => event.kind === 'User request' || toolEvent(event)).map(event =>
              <button className="session-link-row" key={event.key + ':' + event.at} onClick={() => inspect(event)}>
                <span>{activityTitle(event)} · {clock(event.at)}</span><span>›</span></button>)}</>}
          {panel.kind === 'sources' && <>
            <SessionSources session={session} records={records} checkedAt={checkedAt} settings={userSettings}
              settingsCheckedAt={settingsCheckedAt} duringRun={duringRun} files={files}
              profileHome={profileHome}
              onSelect={key => { onTab('Overview'); onSelect(key) }}/>
            <p className="session-note">A profile file can contain work from another run. File requests and reported outcomes do not independently establish filesystem changes.</p>
            <div className="session-section-actions"><button onClick={onRefresh}>Retry source</button></div></>}
        </div></>}
    </dialog>
  </>
}

function FolderRow({ folder, onClick, selected = false }: { folder: FolderGroup; onClick: () => void; selected?: boolean }) {
  return <button className="session-folder-row" aria-pressed={selected} onClick={onClick}><span><strong>{folder.label}</strong>
    <small>{folder.scope === 'primary' ? 'Recorded directory' : folder.scope === 'outside' ? 'Outside directory' : 'Location unknown'}</small></span>
    <span className="session-folder-counts">{Object.values(folder.counts).some(Boolean)
      ? Object.entries(folder.counts).filter(([, n]) => n > 0).map(([name, n]) => <span key={name}>{name} {n}</span>)
      : null}{folder.requests > 0 && <span>{folder.requests} requests</span>}</span><b aria-hidden="true">›</b>
  </button>
}
function ToolRows({ row, onInspect }: { row: UsedTool; onInspect: (event: AgentEvent) => void }) {
  return <details className="session-tool-row"><summary><strong>{row.name}</strong> · {row.calls} calls</summary>
    <p className="session-note">Last use {date(row.last)} · {row.errors} errors reported</p>
    {row.events.map(event => <button className="session-link-row" key={event.key + ':' + event.at} onClick={() => onInspect(event)}>
      <span>{activityTitle(event)} · {clock(event.at)}</span><span>›</span></button>)}
  </details>
}
