import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import type { Agent, Sources } from './tank-data'
import { MonitoringSettingsDialog } from './monitoring-settings'
import type { ReactNode } from 'react'
import { AgentActivity } from './agent'
import { AgentPassport } from './passport'
import { AquariumView } from './aquarium'
import type { EventRef as AquariumRef } from './aquarium-selection'
import { parseSession } from './session'
import { fetchPassport } from './passport-data'
import type { Candidate, PassportMetadata } from './passport-data'
import type { Session } from './session'
import { NetworkView } from './network-view'
import { SessionGroups, SessionSelect } from './session-groups'
import { ActivityTimeline } from './activity-timeline'
import { SessionSources } from './session-sources'
import './dive.css'

type Log = { stream: string; source_at: string | null; text: string; truncated: boolean }
type Process = { pid: number; parent: number | null; name: string; state: string | null; started: string | null }
export type Seen = Process & { key: string; first: number; last: number; present: boolean }
type Metrics = {
  source_at: string | null; cpu_percent: number | null; memory: number | null; memory_limit: number | null
  rx: number | null; tx: number | null; block_read: number | null; block_write: number | null; pids: number | null
}
type Overview = {
  created_at: string | null; started_at: string | null; finished_at: string | null; state: string | null; restart_count: number | null
  memory_limit: number | null; cpu_limit: number | null; logging_driver: string | null
  runtime_user?: string | null; privileged?: boolean | null; readonly_root?: boolean | null
  no_new_privileges?: boolean | null; drop_all_capabilities?: boolean | null
  workspace_mounted?: boolean | null; workspace_writable?: boolean | null
  network_mode: string | null; networks: string[] | null; mounts: { kind: string | null; writable: boolean | null }[] | null
}
type Source<T> = { status: 'available'; data: T } | { status: 'unavailable' | 'interrupted' }
type Reading = {
  observed_ms: number; overview: Overview; logs: Source<{ records: Log[]; limited: boolean }> | null
  processes: Source<Process[]> | null; metrics: Source<Metrics> | null
}
type ReadingSource = 'logs' | 'processes' | 'metrics'
type SourceName = ReadingSource | 'metadata'
export type Event = {
  id: number; kind: 'Lifecycle' | 'Log' | 'Process'; source: SourceName
  container: string; runtime: string | null; observed: number; reported: string | null
  status: string; evidence: 'Reported' | 'Inferred'; detail: string; truncated?: boolean
  historical?: boolean; process?: Seen; prior?: string; current?: string
}
type Visibility = { status: string; last?: number; issue?: string }
type Gap = { source: SourceName; at: number; issue: string }
type Point = { time: number; data: Metrics }
type Snapshot = {
  overview?: Overview; activity: Event[]; processes: Seen[]; resources: Point[]
  visibility: Partial<Record<SourceName, Visibility>>; gaps: Gap[]; baseline: string[]; serial: number
}
const initial: Snapshot = { activity: [], processes: [], resources: [], visibility: {}, gaps: [], baseline: [], serial: 0 }
const names = ['logs', 'processes', 'metrics'] as const
const labels = { metadata: 'Container metadata', logs: 'Docker logs', processes: 'Processes', metrics: 'Resource metrics' }
const notes = {
  metadata: 'Docker reported the container state when Scuba checked. Changes between checks can be missed.',
  logs: 'Scuba reads a limited window of Docker logs. Output from a docker exec session can be missing. Masking is best-effort.',
  processes: 'Docker listed this process during a check. The process label and PIDs come from Docker. Short-lived processes can be missed and PIDs can be reused.',
  metrics: 'Docker stats snapshots. Counters cover the entire container.',
}
const missing = 'Unavailable'
const time = (value?: string | number | null) => value == null ? missing : new Date(value).toLocaleString()
const amount = (value?: number | null, unit = '') => value == null ? missing : value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + unit
const bytes = (value?: number | null) => {
  if (value == null) return missing
  const units = [' B', ' KiB', ' MiB', ' GiB', ' TiB']
  let index = 0
  while (value >= 1024 && index < units.length - 1) { value /= 1024; index++ }
  return amount(value, units[index])
}
function reconcile(old: Snapshot, id: string, data: Reading | undefined, problem?: string): Snapshot {
  const next = { ...old, visibility: { ...old.visibility } }
  const observed = data?.observed_ms ?? Date.now()
  const runtime = data ? data.overview.started_at : old.overview?.started_at ?? null
  const events: Event[] = []
  function add(kind: Event['kind'], source: SourceName, status: string, detail: string,
    evidence: Event['evidence'] = 'Reported', reported: string | null = null, context?: Partial<Pick<Event, 'truncated' | 'historical' | 'process' | 'prior' | 'current'>>) {
    events.push({ id: ++next.serial, container: id, runtime, kind, source, status, detail, evidence, observed, reported, ...context })
  }
  function visible(source: SourceName, status: string, issue?: string) {
    const last = old.visibility[source]
    const gap = status === 'Interrupted' || status === 'Disconnected' || (status === 'Unavailable' && last?.last != null)
    if (gap && issue && (last?.status !== status || last.issue !== issue) && problem !== 'Selected container removed.')
      next.gaps = [...next.gaps.slice(-19), { source, at: observed, issue }]
    next.visibility[source] = { status, issue, last: ['Sampled', 'Historical tail'].includes(status) ? observed : last?.last }
  }
  if (!data) {
    visible('metadata', 'Disconnected', problem)
    for (const source of names) if (old.visibility[source]) visible(source, 'Disconnected', problem)
    if (problem === 'Selected container removed.') add('Lifecycle', 'metadata', 'Removed', problem)
  } else {
    next.overview = data.overview
    const previousStart = old.overview?.started_at
    const restart = Boolean(previousStart && runtime && previousStart !== runtime)
    visible('metadata', 'Sampled')
    const prior = old.overview?.state ?? undefined
    const current = data.overview.state ?? undefined
    if (restart || (prior && current && prior !== current)) {
      const headline = restart ? 'New container run observed' : 'Container state changed'
      add('Lifecycle', 'metadata', current ?? 'State unavailable', headline, 'Reported',
        restart ? runtime : null, { prior, current })
    }
    if (restart) {
      next.baseline = []
      next.processes = []
      next.resources = []
      for (const source of names) if (old.visibility[source]) visible(source, 'Disconnected', 'Runtime changed.')
    }
    for (const source of names) {
      const result = data[source]
      if (!result) continue
      if (result.status !== 'available') visible(source, result.status === 'interrupted' ? 'Interrupted' : 'Unavailable',
        result.status === 'interrupted' ? 'The Docker check was interrupted. Activity may be missing.' : 'Docker did not provide this source.')
      else visible(source, source === 'logs' ? 'Historical tail' : 'Sampled',
        source === 'logs' && data.logs?.status === 'available' && data.logs.data.limited
          ? 'Log window reached a limit. Output may be missing.' : undefined)
    }
    if (data.logs?.status === 'available') {
      const historical = restart || old.visibility.logs?.status !== 'Historical tail'
      const counts = new Map<string, number>()
      const known = new Set(next.baseline)
      next.baseline = []
      for (const record of data.logs.data.records) {
        if (record.source_at && runtime && Date.parse(record.source_at) < Date.parse(runtime)) continue
        const base = JSON.stringify([record.source_at, record.stream, record.text])
        const occurrence = (counts.get(base) ?? 0) + 1
        counts.set(base, occurrence)
        const key = base + ':' + occurrence
        next.baseline.push(key)
        if (!known.has(key)) add('Log', 'logs', record.stream, record.text, 'Reported', record.source_at, { historical, truncated: record.truncated })
      }
    }
    if (data.processes?.status === 'available') {
      const past = next.processes
      const current = new Map(past.filter(row => row.present).map(row => [row.pid, row]))
      const contiguous = !restart && old.visibility.processes?.status === 'Sampled'
      const rows = data.processes.data.map(proc => {
        const previous = current.get(proc.pid)
        const same = previous && previous.name === proc.name && previous.started === proc.started
        const row = { ...proc, key: same ? previous.key : proc.pid + '@' + observed, first: same ? previous.first : observed, last: observed, present: true }
        if (!same && contiguous) add('Process', 'processes', 'Newly seen', proc.name + ' · PID ' + proc.pid, 'Inferred', null, { process: row })
        return row
      })
      const keys = new Set(rows.map(row => row.key))
      next.processes = [...rows, ...past.filter(row => !keys.has(row.key)).map(row => {
        if (row.present && contiguous) add('Process', 'processes', 'No longer observed', row.name + ' · PID ' + row.pid, 'Inferred', null, { process: row })
        return { ...row, present: false }
      })].slice(0, 512)
    }
    if (data.metrics?.status === 'available') next.resources = [...next.resources.slice(-29), { time: observed, data: data.metrics.data }]
  }
  next.activity = [...old.activity, ...events].slice(-300)
  return next
}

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
  return <section aria-label="Processes"><h2>Processes</h2><p>{notes.processes}</p>
    <label>Search processes<input type="search" value={query} onChange={event => search(event.target.value)} /></label>
    <ul className="process-tree">{roots.map(tree)}</ul>
    {current && <p>PID {current.pid} · Parent {current.parent ?? missing} · State {current.state ?? missing} · First observed {time(current.first)} · Last observed {time(current.last)}</p>}
  </section>
}

const activityTypes = ['Lifecycle', 'Log', 'Process'] as const
const countLabels = { Lifecycle: 'Container changes', Log: 'Log lines', Process: 'Process changes' }
const recentWindows = [5, 15, 60]
const shortTime = (value: number) => new Date(value).toLocaleTimeString()

function eventHeadline(row: Event) {
  if (row.kind === 'Log') return row.historical ? 'Log output already in Docker’s log window' : 'Newly seen Docker log output'
  if (row.kind === 'Process') return row.status === 'No longer observed' ? 'Process no longer seen' : 'Process newly seen'
  return row.detail
}

function InspectorEvidence({ event, process }: { event?: Event; process?: Seen }) {
  const seen = event?.process ?? process
  return <>
    {seen && <>
      <strong className="dive-inspector-value">{seen.name} · PID {seen.pid}</strong>
      <p>First seen {time(seen.first)}{seen.last !== seen.first && ' · Last seen ' + time(seen.last)}
        {seen.parent != null && ' · Parent PID ' + seen.parent}</p>
    </>}
    {event?.kind === 'Log' && <>
      <pre className="dive-inspector-output">{event.detail || 'Blank log line'}</pre>
      <p>{event.status === 'stdout' ? 'Standard output' : event.status === 'stderr' ? 'Standard error' : 'Docker stream: ' + event.status}
        {event.reported ? ' · ' + time(event.reported) : ' · Checked ' + time(event.observed) + ' (no log timestamp)'}</p>
      {event.truncated && <p>Scuba kept only part of this log line.</p>}
    </>}
    {event?.kind === 'Lifecycle' && <>
      {(event.prior || event.current) && <strong className="dive-inspector-value">
        {event.prior && event.current && event.prior !== event.current ? event.prior + ' → ' + event.current : event.current ?? event.prior}
      </strong>}
      <p>{event.reported ? 'Run began ' + time(event.reported) : 'Change observed ' + time(event.observed)}</p>
    </>}
    {event?.kind === 'Process' && event.status === 'No longer observed' &&
      <p>First check without this process: {time(event.observed)}. Its exit time and outcome are unknown.</p>}
  </>
}

export function ActivityExplorer({ activity, logsOnly, visibility, overview, processes = [], gaps = [], active = true, removed = false, target }: {
  activity: Event[]; logsOnly: boolean; visibility: Snapshot['visibility']; active?: boolean
  overview?: Overview; processes?: Seen[]; gaps?: Gap[]; removed?: boolean; target: string
}) {
  const [query, search] = useState('')
  const [kind, filterKind] = useState('')
  const [source, filterSource] = useState('')
  const [status, filterStatus] = useState('')
  const [windowMinutes, filterWindow] = useState(0)
  const [scope, setScope] = useState('')
  const [expanded, expand] = useState<number>()
  const [inspected, inspect] = useState<number | Seen>()
  const [paused, pause] = useState(false)
  const feed = useRef<HTMLDivElement>(null)
  const inspectorHeading = useRef<HTMLHeadingElement>(null)
  const resultsHeading = useRef<HTMLHeadingElement>(null)
  const inspectorOrigin = useRef<{ button: HTMLButtonElement; scroll: number } | null>(null)
  const focusedRow = useRef<HTMLElement | null>(null)
  const records = logsOnly ? activity.filter(row => row.kind === 'Log') : activity
  const firstRetained = activity[0]?.id
  const latest = activity.at(-1)?.observed ?? 0
  const options = Array.from(new Set([...records.map(row => row.status), status])).filter(Boolean).sort()
  const term = query.trim().toLowerCase()
  const shown = records.filter(row => (!kind || row.kind === kind) && (!scope || row.kind === scope)
    && (!source || row.source === source) && (!status || row.status === status)
    && (!windowMinutes || row.observed >= latest - windowMinutes * 60_000)
    && (!term || [row.detail, row.kind, labels[row.source], row.status, row.evidence].some(value => value.toLowerCase().includes(term))))
  const detail = activity.find(row => row.id === inspected)
  const currentProcess = typeof inspected === 'object' ? inspected : undefined
  const knownProcesses = processes.filter(row => row.present)
  const inlineExpired = expanded !== undefined && firstRetained !== undefined && expanded < firstRetained

  useLayoutEffect(() => {
    if (active && !paused && feed.current) feed.current.scrollTop = feed.current.scrollHeight
    if (active && focusedRow.current && !focusedRow.current.isConnected && document.activeElement === document.body) {
      resultsHeading.current?.focus({ preventScroll: true })
      focusedRow.current = null
    }
  }, [activity, active, paused, query, kind, source, status, windowMinutes, scope])

  useLayoutEffect(() => {
    if (inspected !== undefined) {
      inspectorHeading.current?.focus()
    } else if (inspectorOrigin.current) {
      const { button, scroll } = inspectorOrigin.current
      const target = button.isConnected ? button : resultsHeading.current
      target?.focus({ preventScroll: true })
      window.scrollTo({ top: scroll, behavior: 'instant' })
      inspectorOrigin.current = null
    }
  }, [inspected])

  function openInspector(value: number | Seen, button: HTMLButtonElement) {
    inspectorOrigin.current = { button, scroll: window.scrollY }
    pause(true)
    inspect(value)
  }

  function closeInspector() {
    inspect(undefined)
  }

  function clearFilters() {
    search('')
    filterKind('')
    filterSource('')
    filterStatus('')
    filterWindow(0)
    setScope('')
  }

  return <section className="dive-explorer" aria-label={logsOnly ? 'Logs' : 'Activity Explorer'}>
    <div className="dive-explorer-heading">
      <h2 ref={resultsHeading} tabIndex={-1}>{logsOnly ? 'Logs' : 'Activity Explorer'}</h2>
      <span>Docker evidence · Up to 300 retained observations</span>
    </div>
    {logsOnly && <p>{visibility.logs?.status ?? 'Logs not sampled'} · {time(visibility.logs?.last)}. {notes.logs} {visibility.logs?.issue}</p>}
    {!logsOnly && <div className="dive-summaries" aria-label="Retained activity by type">
      {activityTypes.map(type => <button key={type} aria-pressed={scope === type}
        onClick={() => setScope(scope === type ? '' : type)}>
        <strong>{activity.filter(row => row.kind === type).length}</strong> {countLabels[type]}
      </button>)}
    </div>}
    {!logsOnly && <div className="dive-baseline">
      {overview?.state && <span>{removed ? 'Before removal' : 'Last known state'}: <strong>{overview.state}</strong></span>}
      {visibility.processes?.last != null && <details>
        <summary>{knownProcesses.length} processes in the last successful check</summary>
        {knownProcesses.length ? <ul>{knownProcesses.map(process => <li key={process.key}>
          <button onClick={event => openInspector(process, event.currentTarget)}>{process.name} · PID {process.pid}</button>
        </li>)}</ul> : <p>Docker returned no processes in that check.</p>}
      </details>}
    </div>}
    {!logsOnly && gaps.length > 0 && <details className="dive-gaps">
      <summary>Source interruptions ({gaps.length})</summary>
      <ul>{gaps.map((gap, index) => <li key={index}>
        {labels[gap.source]} · {time(gap.at)}. {gap.issue}
      </li>)}</ul>
    </details>}
    <div className="dive-controls dive-filters">
      <label>Search {logsOnly ? 'logs' : 'activity'}<input type="search" value={query} onChange={event => search(event.target.value)} /></label>
      {!logsOnly && <label>Activity type<select value={kind} onChange={event => filterKind(event.target.value)}>
        <option value="">All types</option>{activityTypes.map(type => <option key={type}>{type}</option>)}
      </select></label>}
      {!logsOnly && <label>Source<select value={source} onChange={event => filterSource(event.target.value)}>
        <option value="">All sources</option>{(Object.keys(labels) as SourceName[]).map(value => <option key={value} value={value}>{labels[value]}</option>)}
      </select></label>}
      <label>Status<select value={status} onChange={event => filterStatus(event.target.value)}>
        <option value="">All statuses</option>{options.map(value => <option key={value}>{value}</option>)}
      </select></label>
      <label>Time window<select value={windowMinutes} onChange={event => filterWindow(Number(event.target.value))}>
        <option value={0}>All retained time</option>{recentWindows.map(value => <option key={value} value={value}>{value} min before latest</option>)}
      </select></label>
      <button onClick={clearFilters}>Clear filters</button>
    </div>
    <div className="dive-feed-toolbar">
      <span role="status">{shown.length} of {records.length} retained{scope && ' · ' + scope}</span>
      <button aria-pressed={paused} onClick={() => pause(!paused)}>{paused ? 'Resume scrolling' : 'Pause scrolling'}</button>
      <button onClick={() => { pause(false); if (feed.current) feed.current.scrollTop = feed.current.scrollHeight }}>Follow latest</button>
    </div>
    {inlineExpired && <p role="status">The expanded observation expired from the retained window.</p>}
    <div ref={feed} className="activity-list dive-feed" tabIndex={0} role="region" aria-label="Observed activity" data-paused={paused}
      onFocusCapture={event => { focusedRow.current = event.target === event.currentTarget ? null : event.target }}
      onBlurCapture={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focusedRow.current = null }}>
      {shown.length ? <table className="dive-table">
        <thead><tr><th scope="col">Observed</th><th scope="col">Source</th><th scope="col">Activity</th>
          <th scope="col">Summary</th><th scope="col">Status</th><th scope="col">Details</th></tr></thead>
        <tbody>{shown.map(row => <Fragment key={row.id}>
          <tr>
            <td><time dateTime={new Date(row.observed).toISOString()}>{shortTime(row.observed)}</time></td>
            <td>{labels[row.source]}</td><td>{row.kind}</td>
            <td><button className="dive-expand" aria-expanded={expanded === row.id} aria-controls={expanded === row.id ? 'observation-' + row.id : undefined}
              onClick={() => { pause(true); expand(expanded === row.id ? undefined : row.id) }}><span>{row.detail || 'Empty record'}</span></button></td>
            <td>{row.kind === 'Log' ? (row.historical ? 'Earlier output' : 'Newly seen') : row.status}</td>
            <td><button className="dive-inspect" aria-label={'Inspect ' + row.kind.toLowerCase() + ' observation ' + row.id}
              onClick={event => openInspector(row.id, event.currentTarget)}>Inspect</button></td>
          </tr>
          {expanded === row.id && <tr className="dive-inline"><td colSpan={6}>
            <div id={'observation-' + row.id}>
              <h3>Selected observation</h3>
              <InspectorEvidence event={row} />
            </div>
          </td></tr>}
        </Fragment>)}</tbody>
      </table> : <p className="dive-empty">{records.length ? 'No matching observations.'
        : logsOnly && visibility.logs?.status === 'Historical tail' ? 'No output in the observed log window.'
          : removed ? 'No workload activity was retained before removal.'
            : visibility.metadata?.status === 'Disconnected'
              ? visibility.metadata.issue ?? 'Scuba could not check the selected container.'
            : visibility.logs?.status === 'Unavailable' || visibility.logs?.status === 'Interrupted'
              ? 'No workload activity to show. Docker logs could not be read. See Visibility for source details.'
              : visibility.logs?.last != null || visibility.processes?.last != null
                ? 'Quiet so far. No log output or changes were found in the checks available here.'
                : 'No workload activity yet. Check now for a snapshot, or start monitoring to look for changes.'}</p>}
    </div>
    {inspected !== undefined && <section className="dive-inspector" aria-label="Inspector" onKeyDown={event => {
      if (event.key === 'Escape') { event.stopPropagation(); closeInspector() }
    }}>
      <div className="dive-explorer-heading">
        <h3 ref={inspectorHeading} tabIndex={-1}>Inspector</h3>
        <button onClick={closeInspector}>Close Inspector</button>
      </div>
      {detail || currentProcess ? <>
        <h4>{detail ? eventHeadline(detail) : 'Process seen in a Docker check'}</h4>
        <InspectorEvidence event={detail} process={currentProcess} />
        <details className="dive-evidence">
          <summary>How Scuba knows</summary>
          <p>{notes[detail?.source ?? 'processes']}</p>
          {detail?.reported && <p>Received by Scuba {time(detail.observed)}</p>}
          {detail?.kind === 'Lifecycle' && !detail.reported && <p>The actual transition time was not reported.</p>}
          <p>Container ID <code>{target}</code></p>
        </details>
      </> : <p role="status">This observation expired from the retained window.</p>}
    </section>}
  </section>
}

export const diveViews = ['Overview', 'Aquarium', 'Sessions', 'Explore', 'Permissions', 'Network', 'Monitoring'] as const
export type DiveView = typeof diveViews[number]

export function Dive({ id, agent, engine, image, view, onViewChange, settingsRequest, removed, refresh, environment, live, setLive, enabled, enable }: {
  id: string; agent: Agent; engine: string; image: string; view: DiveView; onViewChange: (view: DiveView) => void
  settingsRequest: number; removed: boolean; refresh?: number; environment: ReactNode
  live: boolean; setLive: Dispatch<SetStateAction<boolean>>; enabled: Sources; enable: Dispatch<SetStateAction<Sources>>
}) {
  const [snapshot, update] = useState(initial)
  const [gone, setGone] = useState(false)
  const [busy, setBusy] = useState(false)
  const [manual, requestSample] = useState(0)
  const [interval, setIntervalSeconds] = useState(10)
  const [explore, setExplore] = useState('Activity')
  const [monitor, setMonitor] = useState('Coverage')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const lastSettingsRequest = useRef(settingsRequest)
  useEffect(() => {
    if (settingsRequest !== lastSettingsRequest.current) {
      lastSettingsRequest.current = settingsRequest
      setSettingsOpen(true)
    }
  }, [settingsRequest])
  const [selection, setSelection] = useState<string | null>(null)
  const [loadedSession, setLoadedSession] = useState<{ key: string; session: Session }>()
  const [passport, setPassport] = useState<PassportMetadata>()
  const [passportLoading, setPassportLoading] = useState(true)
  const [passportError, setPassportError] = useState('')
  const [passportCheckedAt, setPassportCheckedAt] = useState<number>()
  const [settingsCheckedAt, setSettingsCheckedAt] = useState<number>()
  const [watching, setWatching] = useState(true)
  const [aquariumSelection, setAquariumSelection] = useState<AquariumRef | null>(null)
  const [aquariumVisited, setAquariumVisited] = useState(false)
  useEffect(() => { if (view === 'Aquarium') setAquariumVisited(true) }, [view])
  const [profileChoice, setProfileChoice] = useState<string | null>(null)
  const [passportRefresh, refreshPassport] = useState(0)
  const passportTag = useRef<{ request: string; tag: string } | null>(null)
  const passportReturn = useRef<{ key: string; scroll: number } | null>(null)
  const previousView = useRef(view)
  const pinnedFiles = useRef(new Set<string>())
  const pinnedRun = useRef<string | null>(null)
  const aquariumOpen = view === 'Aquarium'
  const catalog = view === 'Overview' || !selection
  useLayoutEffect(() => {
    const old = previousView.current
    previousView.current = view
    if (old === view) return
    if (view === 'Overview' && passportReturn.current) {
      const { key, scroll } = passportReturn.current
      const button = document.getElementById('passport-dive-' + key)
      button?.focus({ preventScroll: true })
      window.scrollTo({ top: scroll, behavior: 'instant' })
    } else if (old === 'Overview') window.scrollTo({ top: 0, behavior: 'instant' })
  }, [view])
  useEffect(() => {
    if (removed || gone) return
    const request = id + '|' + agent + '|' + engine + '|' + profileChoice + '|' + (selection ?? '') + '|' + catalog
    const paused = !watching && !catalog
    if (paused && passportTag.current?.request === request) return
    if (passportTag.current?.request !== request || catalog) setPassportLoading(true)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const tag = !catalog && passportTag.current?.request === request ? passportTag.current.tag : null
        const response = await fetchPassport(id, controller.signal, tag, selection, agent, engine, profileChoice, catalog)
        if (controller.signal.aborted) return
        if (!response.data) {
          setPassportCheckedAt(Date.now())
          setPassportError('')
          return
        }
        const { session_text, ...rawMetadata } = response.data
        const metadata: PassportMetadata = rawMetadata
        const checked = Date.now()
        if (metadata.settings_checked) setSettingsCheckedAt(checked)
        if (metadata.settings_checked) metadata.settings = metadata.settings?.map(section => ({ ...section, checked_at: checked }))
        let parsed: Session | undefined
        if (session_text) {
          try {
            const candidate = parseSession(session_text)
            const expected = metadata.agent === 'codex' ? 'Codex CLI' : metadata.agent === 'claude' ? 'Claude Code' : undefined
            const expectedId = metadata.session_files.find(file => file.key === metadata.session_key)?.session_id
            if (candidate.provider !== expected || (expectedId && candidate.id.toLowerCase() !== expectedId.toLowerCase()))
              throw new Error('Session identity mismatch')
            candidate.limited ||= metadata.session_limited
            parsed = candidate
          } catch { metadata.parseError = true }
        }
        setPassport(previous => {
          if (!previous) return metadata
          if (['discovery_unavailable', 'not_running'].includes(metadata.session_status)) {
            return { ...metadata, session_files: previous.session_files, session_count: previous.session_count,
              session_key: previous.session_key, session_modified_ms: previous.session_modified_ms,
              session_during_run: previous.session_during_run,
              settings: metadata.settings_checked ? metadata.settings : previous.settings }
          }
          const priorFiles = new Map(previous.session_files.map(file => [file.key, file]))
          const priorSettings = new Map((previous.settings ?? []).map(section => [section.key, section]))
          const settings = metadata.settings_checked ? metadata.settings?.map(section => {
            const prior = priorSettings.get(section.key)
            return section.status === 'unavailable' && prior && ['ready', 'unset', 'partial', 'stale'].includes(prior.status)
              && prior.source === section.source ? { ...prior, status: 'stale', note: section.note } : section
          }) : previous.settings
          return { ...metadata,
            settings,
            session_files: metadata.session_files.map(file => {
              const prior = priorFiles.get(file.key)
              return !file.metadata_checked && prior?.metadata_checked && prior.modified_ms === file.modified_ms
                ? { ...file, title: prior.title, workspace: prior.workspace, metadata_checked: true } : file
            }) }
        })
        const unavailable = metadata.parseError || ['discovery_unavailable', 'read_unavailable', 'not_running', 'selection_missing'].includes(metadata.session_status) || Boolean(selection && !metadata.session_files.some(file => file.key === selection))
        passportTag.current = parsed && response.etag ? { request, tag: response.etag } : null
        if (parsed && metadata.session_key) setLoadedSession({ key: metadata.session_key, session: parsed })
        else if (!unavailable && !catalog) setLoadedSession(undefined)
        setPassportCheckedAt(Date.now())
        setPassportError(unavailable ? 'The session source is unavailable. Previously shown data may be stale.' : '')
      } catch {
        if (!controller.signal.aborted) setPassportError('Refresh failed. Previously shown data may be stale.')
      } finally {
        if (!controller.signal.aborted) {
          setPassportLoading(false)
          if (!paused) timer = setTimeout(() => void load(), aquariumOpen ? 2000 : 15000)
        }
      }
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [id, removed, gone, refresh, aquariumOpen, watching, selection, catalog, profileChoice, passportRefresh, agent, engine])
  const sessionFiles = passport?.session_files ?? []
  const activeKey = selection
  const session = loadedSession?.key === activeKey ? loadedSession.session : undefined
  const activeFile = sessionFiles.find(file => file.key === activeKey)
  function selectSession(key: string | null) {
    if (key !== selection) setAquariumSelection(null)
    pinnedFiles.current = new Set(sessionFiles.map(file => file.session_id ?? file.key))
    pinnedRun.current = passport?.started_at ?? null
    setSelection(key); setWatching(true)
    const file = sessionFiles.find(item => item.key === key)
  }
  function openDive(key: string) {
    const file = sessionFiles.find(item => item.key === key)
    if (!file) return
    passportReturn.current = { key, scroll: window.scrollY }
    selectSession(key); onViewChange('Aquarium')
  }
  function selectProfile(user: string | null) {
    setProfileChoice(user); setSelection(null); setLoadedSession(undefined); setPassport(undefined)
    passportTag.current = null; setPassportError(''); setSettingsCheckedAt(undefined); refreshPassport(n => n + 1)
  }
  const sessionControls = { files: sessionFiles, selection, activeKey, onSelect: selectSession }
  const passportCandidate: Candidate | undefined = passport?.agent ? { agent: passport.agent,
    user: profileChoice ?? passport.profile?.user ?? null, evidence: passport.identity_source ?? 'Entrypoint' } : undefined
  const newSessions = selection && sessionFiles.some(file => !pinnedFiles.current.has(file.session_id ?? file.key))
  const appliedManual = useRef(0)
  const appliedRefresh = useRef<number | undefined>(undefined)
  const loaded = useRef(false)
  const collecting = live && !removed && !gone

  useEffect(() => {
    if (removed || gone) return
    const oneShot = manual !== appliedManual.current
    if (!collecting && !oneShot && loaded.current && refresh === appliedRefresh.current) return
    appliedManual.current = manual
    appliedRefresh.current = refresh
    loaded.current = true
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let nextSample = 0
    async function read() {
      const params = new URLSearchParams()
      const due = Date.now() >= nextSample
      if (oneShot || collecting) for (const source of names) {
        if (enabled[source] && (source === 'logs' || due)) params.set(source, 'true')
      }
      if (due) nextSample = Date.now() + interval * 1000
      const token = document.querySelector<HTMLMetaElement>('meta[name="scuba-session"]')?.content ?? ''
      try {
        const response = await fetch('/api/observe/' + id + '?' + params, { signal: controller.signal, headers: { 'x-scuba-session': token } })
        if (controller.signal.aborted) return
        if (response.status === 404) {
          update(old => reconcile(old, id, undefined, 'Selected container removed.'))
          setGone(true)
          setLive(false)
          return
        }
        if (!response.ok) throw new Error(response.status === 403 ? 'Docker access denied.' : 'Could not check the container in Docker.')
        const data: Reading = await response.json()
        if (!controller.signal.aborted) update(old => reconcile(old, id, data))
      } catch (error) {
        if (!controller.signal.aborted) update(old => reconcile(old, id, undefined, error instanceof Error ? error.message : undefined))
      } finally {
        if (!controller.signal.aborted) {
          setBusy(false)
          if (collecting) timer = setTimeout(() => void read(), 3000)
        }
      }
    }
    void read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [id, removed, gone, collecting, enabled, interval, manual, refresh])

  const { overview, visibility, resources, processes, activity } = snapshot
  const last = resources.at(-1), metrics = last?.data
  const utilization = metrics?.memory != null && metrics.memory_limit ? metrics.memory / metrics.memory_limit * 100 : null
  const runtimeEnd = overview?.state === 'running' ? metrics?.source_at : overview?.finished_at
  const elapsed = runtimeEnd && overview?.started_at ? (Date.parse(runtimeEnd) - Date.parse(overview.started_at)) / 1000 : NaN
  const uptime = Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed) : null

  return <div className="dive">
    {settingsOpen && <MonitoringSettingsDialog live={live} onLiveChange={setLive}
      sources={enabled} onSourcesChange={enable} interval={interval} onIntervalChange={setIntervalSeconds}
      onClose={() => setSettingsOpen(false)}/>}
    {view !== 'Overview' && <nav className="dive-controls dive-views" aria-label="Agent views">
      {diveViews.map(tab =>
        <button key={tab} aria-pressed={view === tab} onClick={() => onViewChange(tab)}>{tab === 'Overview' ? 'Agent Passport' : tab}</button>)}
    </nav>}
    {(['Aquarium', 'Permissions'].includes(view) ||
      (view === 'Explore' && ['Activity', 'Tool calls', 'Commands', 'Files'].includes(explore))) &&
      <SessionSelect {...sessionControls} />}
    {view !== 'Overview' && newSessions && <p className="passport-warning" role="status">New sessions were found. Your selected session remains pinned.
      <button onClick={() => onViewChange('Overview')}>Browse sessions</button></p>}
    {view !== 'Overview' && selection && pinnedRun.current && passport?.started_at && pinnedRun.current !== passport.started_at &&
      <p className="passport-warning" role="status">The container restarted. The selected session may predate this run.</p>}
    {(view === 'Aquarium' || aquariumVisited) && <div hidden={view !== 'Aquarium'}>
      <AquariumView key={activeKey ?? 'none'} visible={view === 'Aquarium'} session={session} duringRun={activeFile?.during_run}
        sourceError={passportError} sourceRemoved={removed || gone} watching={watching}
        onWatchingChange={setWatching} checkedAt={passportCheckedAt} selection={aquariumSelection}
        onSelect={setAquariumSelection} onAll={() => onViewChange('Sessions')}
        onSources={() => onViewChange('Permissions')}/>
    </div>}
    <div hidden={view !== 'Overview'}>
      <AgentPassport overview={overview ?? passport?.container} candidate={passportCandidate}
        passport={passport} loading={passportLoading} error={passportError}
        removed={removed || gone} checkedAt={settingsCheckedAt} sessionControls={sessionControls}
        profileChoice={profileChoice} onProfile={selectProfile} onDive={openDive} onRefresh={() => refreshPassport(n => n + 1)} />
    </div>
    {view === 'Sessions' && <section className="passport-panel">
      <h2>Session records</h2>
      {(sessionFiles.length > 0 || selection) ? <SessionGroups {...sessionControls}>
        {session ? <>
          <dl className="passport-facts">
            <dt>Session ID</dt><dd>{session.id}</dd>
            <dt>Provider</dt><dd>{session.provider}</dd>
            <dt>Last recorded model</dt><dd>{session.model || missing}</dd>
            <dt>Recorded workspace</dt><dd>{session.cwd || missing}</dd>
          </dl>
          <details className="scuba-session-sources"><summary>Data sources</summary>
            <SessionSources session={session} records={session.timelineEvents ?? session.events}
              checkedAt={passportCheckedAt} settings={passport?.settings}
              settingsCheckedAt={settingsCheckedAt} duringRun={activeFile?.during_run}/>
          </details>
          <ActivityTimeline key={session.id} session={session} />
        </> : <p role="status">{passportLoading ? 'Loading selected session…' : passportError || 'Session unavailable.'}</p>}
      </SessionGroups> : <p role="status">{passportLoading ? 'Discovering sessions…' : passportError || 'No session files found.'}</p>}
    </section>}
    {(view === 'Monitoring' || removed || gone || visibility.metadata?.status === 'Disconnected') && <>
      <p className="dive-health" role="status">{removed || gone || overview?.state === 'exited' || overview?.state === 'dead'
        ? 'This container has stopped or was removed. Previously collected activity remains available.'
        : collecting ? visibility.metadata?.status === 'Disconnected' ? 'Disconnected. Retrying selected container.' : 'Docker monitoring is on'
        : 'Docker monitoring is off. Showing previously collected activity.'}</p>
      {view === 'Monitoring' && <div className="dive-controls">
        <button disabled={removed || gone || busy} onClick={() => setLive(!live)}>{collecting ? 'Stop monitoring' : 'Start monitoring'}</button>
        <button disabled={collecting || removed || gone || busy} onClick={() => { setBusy(true); requestSample(manual + 1) }}>Check now</button>
      </div>}
    </>}
    {view === 'Explore' && <section><h2>Explore</h2>
      <p>Look through the agent’s actions and the information available from its environment.</p>
      <nav className="dive-controls" aria-label="Explore sections">
        {['Activity', 'Tool calls', 'Commands', 'Files', 'Processes', 'Container logs'].map(tab =>
          <button key={tab} aria-pressed={explore === tab} onClick={() => setExplore(tab)}>{tab}</button>)}
      </nav>
    </section>}
    {view === 'Monitoring' && <nav className="dive-controls" aria-label="Monitoring sections">
      {['Coverage', 'Environment', 'Resources', 'Settings'].map(tab =>
        <button key={tab} aria-pressed={monitor === tab} onClick={() => setMonitor(tab)}>{tab}</button>)}
    </nav>}
    {view === 'Monitoring' && monitor === 'Settings' && <section><h2>Settings</h2>
    <details className="dive-sampling"><summary>Sampling options</summary>
      <label>Process and metric interval<select value={interval} disabled={collecting || busy} onChange={event => setIntervalSeconds(Number(event.target.value))}>
        {[6, 10, 15, 30].map(value => <option key={value} value={value}>{value} seconds minimum</option>)}
      </select></label>
    <fieldset disabled={collecting || busy}><legend>Optional Docker sources</legend>
      {names.map(source => <label key={source}><input type="checkbox" checked={enabled[source]}
        onChange={event => enable({ ...enabled, [source]: event.target.checked })} />{labels[source]}</label>)}
    </fieldset>
    </details>
    </section>}
    {view !== 'Overview' && view !== 'Sessions' && <AgentActivity session={session} view={view} explore={explore} />}
    {view === 'Explore' && explore === 'Container logs' && <ActivityExplorer key="logs" activity={activity} logsOnly visibility={visibility} removed={removed || gone} target={id} />}
    <div key="activity" hidden={view !== 'Explore' || explore !== 'Activity'}>
      <ActivityExplorer activity={activity} logsOnly={false} visibility={visibility} active={view === 'Explore' && explore === 'Activity'}
        overview={overview} processes={processes} gaps={snapshot.gaps} removed={removed || gone} target={id} />
    </div>
    {view === 'Monitoring' && monitor === 'Environment' && <section><h2>Environment</h2>{environment}
    <dl className="dive-data">
      <dt>Short ID</dt><dd><code>{id.slice(0, 12)}</code></dd>
      <dt>Observed state</dt><dd>{overview?.state ?? missing}</dd>
      <dt>Created</dt><dd>{time(overview?.created_at)}</dd>
      <dt>Runtime started</dt><dd>{time(overview?.started_at)}</dd>
      <dt>{overview?.state === 'running' ? 'Uptime at stats sample' : 'Last reported runtime duration'}</dt><dd>{amount(uptime, ' s')}</dd>
      <dt>Restarts reported</dt><dd>{amount(overview?.restart_count)}</dd>
      <dt>Configured CPU / memory limit</dt><dd>{amount(overview?.cpu_limit, ' cores')} / {bytes(overview?.memory_limit)}</dd>
      <dt>Logging driver</dt><dd>{overview?.logging_driver ?? missing}</dd>
      <dt>Mount summary</dt><dd>{overview?.mounts?.map(mount => (mount.kind ?? 'Mount') + ' (' + (mount.writable == null ? 'access unavailable' : mount.writable ? 'writable' : 'read-only') + ')').join(', ') || (overview?.mounts ? 'None' : missing)}</dd>
      <dt>Metadata last observed</dt><dd>{time(visibility.metadata?.last)}</dd>
    </dl>
    </section>}
    {view === 'Monitoring' && monitor === 'Resources' && <section><h2>Resources</h2>
    <p>Docker sample {time(metrics?.source_at)} · Received {time(last?.time)}{!collecting || visibility.metrics?.status !== 'Sampled' ? ' · Historical if available' : ''}</p>
    <dl className="dive-data">
      <dt>CPU</dt><dd>{amount(metrics?.cpu_percent, '%')}</dd>
      <dt>Memory / sample limit</dt><dd>{bytes(metrics?.memory)} / {bytes(metrics?.memory_limit)} ({amount(utilization, '%')})</dd>
      <dt>Block read / written</dt><dd>{bytes(metrics?.block_read)} / {bytes(metrics?.block_write)} cumulative</dd>
      <dt>Processes / threads</dt><dd>{amount(metrics?.pids)}</dd>
    </dl>
    {resources.length > 1 && <details><summary>Recent resource samples ({resources.length})</summary><ol>
      {resources.map((point, index) => <li key={index}>{time(point.time)} · CPU {amount(point.data.cpu_percent, '%')} · Memory {bytes(point.data.memory)} · RX {bytes(point.data.rx)} · TX {bytes(point.data.tx)}
        {point.data.memory != null && point.data.memory_limit != null && point.data.memory_limit > 0 &&
          <meter className="sample-meter" aria-label={'Memory utilization at ' + time(point.time)} min={0}
            max={point.data.memory_limit} value={Math.min(point.data.memory, point.data.memory_limit)} />}
      </li>)}
    </ol></details>}
    </section>}
    {view === 'Explore' && explore === 'Processes' && <><p>{visibility.processes?.status ?? 'Processes not sampled'} · {time(visibility.processes?.last)}{!collecting ? ' · Historical if available' : ''}</p>
      <Processes key={overview?.started_at} rows={processes} currentSample={collecting && visibility.processes?.status === 'Sampled'} /></>}
    {view === 'Network' && <NetworkView mode={overview?.network_mode} networks={overview?.networks}
      samples={resources} status={enabled.metrics ? visibility.metrics?.status : "Disabled"} collecting={collecting}/>}
    {view === 'Monitoring' && monitor === 'Coverage' && <section><h2>Coverage</h2><ul>{(Object.keys(labels) as SourceName[]).map(source => {
      const reading = visibility[source]
      return <li key={source}><strong>{labels[source]}</strong> · {source !== 'metadata' && !enabled[source] ? 'Disabled' :
        reading?.status === 'Sampled' && !collecting ? 'Historical sample' : reading?.status ?? 'Awaiting observation'} · Last success {time(reading?.last)}
        <p>{notes[source]} {reading?.issue}</p></li>
    })}<li>Agent session records · {passport?.session_status ?? 'Awaiting discovery'}</li>
      <li>File operations and approval decisions · Unavailable</li></ul>
      <p>Session files are discovered automatically from the selected container profile and refreshed every 15 seconds.</p>
    </section>}
  </div>
}
