import { useEffect, useRef, useState } from 'react'
import { ActivityExplorer, Processes } from './dive'
import type { Event, Seen } from './dive'
import { NetworkView } from './network-view'
import { TankDialog } from './tank-dialog'
import { age, agentNames, bytes, tankRead, withEngine } from './tank-data'
import type { Agent, Container, Details, Discovery, Metrics, Sample, Sources } from './tank-data'

type Tab = 'Overview' | 'Storage' | 'Network' | 'Processes'
type Status = 'Sampled' | 'Historical tail' | 'Unavailable' | 'Interrupted'
type Point = { time: number; data: Metrics }
const date = (v?: string | null) => v && Number.isFinite(Date.parse(v)) ? new Date(v).toLocaleString(undefined, { timeZoneName: 'short' }) : 'Unavailable'
const flag = (v?: boolean | null) => v == null ? 'Unavailable' : v ? 'Yes' : 'No'
const number = (v?: number | null, unit = '') => v == null ? 'Unavailable' : v.toLocaleString(undefined, { maximumFractionDigits: 1 }) + unit
const access = (v?: boolean | null) => v == null ? 'Access unavailable' : v ? 'Read / write' : 'Read only'

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return <div className="view-tank-row"><dt>{label}</dt><dd>{children}</dd></div>
}

export function ViewTank({ container, engine, discovery, enabled, live, onClose, onDiscovery, onOpen }: {
  container: Container; engine: string | null; discovery?: Discovery; enabled: Sources; live: boolean; onClose: () => void
  onDiscovery: (result: Discovery) => void; onOpen?: (agent: Agent) => void
}) {
  const [tab, setTab] = useState<Tab>('Overview')
  const [logsOpen, setLogsOpen] = useState(false)
  const [details, setDetails] = useState<Details>()
  const [detailError, setDetailError] = useState('')
  const [revision, setRevision] = useState(0)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState('')
  const [copyStatus, setCopyStatus] = useState('')
  const [paths, setPaths] = useState<Record<string, string>>({})
  const [pathError, setPathError] = useState('')
  const [samples, setSamples] = useState<Point[]>([])
  const [rows, setRows] = useState<Seen[]>([])
  const [events, setEvents] = useState<Event[]>([])
  const [sourceStatus, setSourceStatus] = useState<Partial<Record<keyof Sources, Status>>>({})
  const [success, setSuccess] = useState<Partial<Record<keyof Sources, number>>>({})
  const [sampleError, setSampleError] = useState('')
  const [manual, setManual] = useState(0)
  const run = useRef<string | null>(null)
  const oneShot = useRef(false)
  const closeButton = useRef<HTMLButtonElement>(null)
  const checkRequest = useRef<AbortController | null>(null)
  const id = container.id

  useEffect(() => {
    const controller = new AbortController()
    void tankRead<Details>(withEngine('/api/tanks/' + id + '/details', engine), controller.signal).then(result => {
      if (controller.signal.aborted || result.id !== id) return
      setDetails(result); setDetailError('')
    }).catch(error => { if (!controller.signal.aborted) setDetailError(error.message) })
    return () => controller.abort()
  }, [id, engine, revision])

  useEffect(() => () => checkRequest.current?.abort(), [])

  useEffect(() => {
    if (!details) return
    const baseline = details.overview
    const controller = new AbortController()
    const params = new URLSearchParams()
    const running = details.overview.state === 'running'
    if (enabled.metrics && running) params.set('metrics', 'true')
    if (enabled.processes && running && tab === 'Processes' && !logsOpen) params.set('processes', 'true')
    if (enabled.logs && logsOpen) params.set('logs', 'true')
    if (engine) params.set('engine', engine)
    if (!['metrics', 'processes', 'logs'].some(source => params.has(source)) || (!live && !oneShot.current)) return
    let timer: ReturnType<typeof setTimeout>
    async function sample() {
      try {
        const result = await tankRead<Sample>('/api/observe/' + id + '?' + params, controller.signal)
        if (controller.signal.aborted) return
        const currentRun = result.overview.started_at
        if (result.overview.state !== baseline.state || currentRun !== baseline.started_at)
          setRevision(n => n + 1)
        if (run.current && currentRun && run.current !== currentRun) {
          setSamples([]); setRows([]); setEvents([]); setSuccess({}); setSourceStatus({})
        }
        run.current = currentRun
        setSampleError('')
        for (const source of ['metrics', 'processes', 'logs'] as const) {
          const value = result[source]
          if (!value) continue
          setSourceStatus(old => ({ ...old, [source]: value.status === 'available'
            ? source === 'logs' ? 'Historical tail' : 'Sampled'
            : value.status === 'interrupted' ? 'Interrupted' : 'Unavailable' }))
          if (value.status === 'available') setSuccess(old => ({ ...old, [source]: result.observed_ms }))
        }
        if (result.metrics?.status === 'available') {
          const data = result.metrics.data
          setSamples(old => [...old.slice(-29), { time: result.observed_ms, data }])
        }
        if (result.processes?.status === 'available') {
          const observed = result.observed_ms
          const processes = result.processes.data
          setRows(old => processes.map(proc => {
            const previous = old.find(row => row.pid === proc.pid && row.name === proc.name && row.started === proc.started)
            return { ...proc, key: proc.pid + '@' + (proc.started ?? observed), first: previous?.first ?? observed, last: observed, present: true }
          }))
        }
        if (result.logs?.status === 'available') {
          const observed = result.observed_ms
          setEvents(result.logs.data.records.map((record, index) => ({
            id: index + 1, kind: 'Log', source: 'logs', container: id, runtime: currentRun,
            observed, reported: record.source_at, status: record.stream, evidence: 'Reported',
            detail: record.text, truncated: record.truncated, historical: true,
          })))
        }
      } catch (error) {
        if (!controller.signal.aborted) setSampleError(error instanceof Error ? error.message : 'Docker sample unavailable.')
      } finally {
        if (!controller.signal.aborted) oneShot.current = false
        if (!controller.signal.aborted && live) timer = setTimeout(() => void sample(), 10000)
      }
    }
    void sample()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [id, engine, details, enabled, live, tab, logsOpen, manual])

  async function checkProcesses() {
    if (checking || !enabled.processes) return
    const controller = new AbortController()
    checkRequest.current = controller
    setChecking(true); setCheckError('')
    try {
      const result = await tankRead<Discovery>(withEngine('/api/tanks/' + id + '/check', engine), controller.signal)
      if (!controller.signal.aborted && result.id === id) onDiscovery(result)
    } catch (error) {
      if (!controller.signal.aborted) setCheckError(error instanceof Error ? error.message : 'Process check unavailable.')
    } finally { if (!controller.signal.aborted) setChecking(false) }
  }
  async function reveal(key: string) {
    if (paths[key]) { setPaths(old => { const next = { ...old }; delete next[key]; return next }); return }
    setPathError('')
    try {
      const result = await tankRead<{ path: string }>(withEngine('/api/tanks/' + id + '/mount/' + key, engine))
      setPaths(old => ({ ...old, [key]: result.path }))
    } catch { setPathError('The Docker host path could not be read.') }
  }
  async function copyId() {
    try { await navigator.clipboard.writeText(id); setCopyStatus('ID copied') }
    catch { setCopyStatus('Copy unavailable. Select the full ID below.'); }
  }
  function refresh() {
    oneShot.current = true
    setRevision(n => n + 1); setManual(n => n + 1)
  }
  const overview = details?.overview
  const state = overview?.state ?? container.state
  const started = overview?.started_at
  const end = state === 'running' ? samples.at(-1)?.data.source_at : overview?.finished_at
  const elapsed = started && end ? (Date.parse(end) - Date.parse(started)) / 1000 : NaN
  const uptime = Number.isFinite(elapsed) && elapsed >= 0 ? Math.floor(elapsed) : null
  const metric = samples.at(-1)?.data
  const sampleAge = (source: keyof Sources) => success[source] ? age(success[source]!) : 'No sample'
  const status = (source: keyof Sources) => !enabled[source] ? 'Disabled' : sourceStatus[source] ?? 'Awaiting sample'
  const names = ['Overview', 'Storage', 'Network', 'Processes'] as const
  const historical = !live || state !== 'running' || Boolean(sampleError)
  const targets = discovery?.outcome === 'confirmed' ? discovery.targets : []

  return <TankDialog wide label={'Tank details · ' + container.name} onClose={onClose}>
    <div className="view-tank-head">
      <div className="view-tank-title"><span className="passport-eyebrow">Tank details</span>
        <button ref={closeButton} className="view-tank-close" onClick={onClose}>Close <span aria-hidden="true">×</span></button></div>
      <div className="view-tank-name"><h2>{container.name}</h2><span className="view-tank-badge" data-state={state}>{state}</span></div>
      <div className="view-tank-image"><code>{container.image}</code><code>{id.slice(0, 8)}</code>
        <button onClick={() => void copyId()}>Copy ID</button></div>
      {copyStatus && <p role="status">{copyStatus} {copyStatus.startsWith('Copy unavailable') && <code>{id}</code>}</p>}
      {started && <p className="view-tank-time">Started {date(started)}{uptime != null && ' · ' + (state === 'running' ? 'Uptime at sample ' : 'Last run ') + number(uptime, 's')}</p>}
      <nav className="view-tank-tabs" aria-label="Tank details">
        {names.map(name => <button key={name} aria-current={tab === name ? 'page' : undefined}
          onClick={() => { setTab(name); setLogsOpen(false) }}>{name}</button>)}
      </nav>
    </div>
    <div className="view-tank-body">
      {detailError && <p className="view-tank-warning" role="status">{detailError}{details && ' Showing last checked metadata.'}</p>}
      {!details && !detailError && <p role="status">Checking Docker metadata…</p>}
      {tab === 'Overview' && details && <div className="view-tank-overview">
        <section><h3>Environment</h3><dl>
          <Row label="Image platform">{details.platform ?? 'Unavailable'}</Row>
          <Row label="Configured user">{overview?.runtime_user || 'Unavailable'}</Row>
          <Row label="Working directory">{details.working_dir || 'Unavailable'}</Row>
          <Row label="Privileged">{flag(overview?.privileged)}</Row>
          <Row label="Read-only root filesystem">{flag(overview?.readonly_root)}</Row>
          <Row label="Restarts">{number(overview?.restart_count)}</Row>
          {state !== 'running' && <Row label="Finished">{date(overview?.finished_at)}</Row>}
        </dl></section>
        <section><h3>Resources <small>· {status('metrics')} · {sampleAge('metrics')}</small></h3><dl>
          <Row label="CPU usage">{number(metric?.cpu_percent, '%')}</Row>
          <Row label="Configured CPU limit">{number(overview?.cpu_limit, ' cores')}</Row>
          <Row label="Memory used / sample limit">{bytes(metric?.memory)} / {bytes(metric?.memory_limit)}</Row>
          <Row label="Configured memory cap">{bytes(overview?.memory_limit)}</Row>
          <Row label="Processes and threads">{number(metric?.pids)}{details.pids_limit != null && ' / ' + number(details.pids_limit)}</Row>
        </dl>{historical && metric && <p className="view-tank-note">Resource values are historical.</p>}</section>
        <section><h3>Access boundaries</h3><dl>
          <Row label="Mounts"><button onClick={() => setTab('Storage')}>{number(details.mount_count)} · Storage ›</button></Row>
          <Row label="Network mode"><button onClick={() => setTab('Network')}>{overview?.network_mode || 'Unavailable'} · Network ›</button></Row>
          <Row label="Published bindings"><button onClick={() => setTab('Network')}>{number(details.binding_count)} ›</button></Row>
          <Row label="Capability changes"><details><summary>View</summary><p>Added · {details.cap_add?.join(', ') || (details.cap_add ? 'None configured' : 'Unavailable')}</p>
            <p>Dropped · {details.cap_drop?.join(', ') || (details.cap_drop ? 'None configured' : 'Unavailable')}</p>
            <p className="view-tank-note">Docker configuration. Effective kernel capabilities may differ.</p></details></Row>
          <Row label="Security options"><details><summary>View</summary><p>{details.security_options?.join(', ') || (details.security_options ? 'No recognized options' : 'Unavailable')}</p>
            <p className="view-tank-note">Only recognized option names are shown.</p></details></Row>
          <Row label="Environment variable names"><details><summary>{number(details.env_count)} names</summary>
            <p>{details.env_names?.join(', ') || (details.env_names ? 'None reported' : 'Unavailable')}</p>
            {details.env_count != null && details.env_names && details.env_count > details.env_names.length && <p>Showing {details.env_names.length} of {details.env_count}</p>}
          </details></Row>
        </dl></section>
        {onOpen && <section><h3>Agent discovery</h3>
          {targets.length > 0 ? <><p>Choose a confirmed profile.</p><div className="view-tank-actions">{targets.map(target =>
            <button key={target.agent} onClick={() => onOpen(target.agent)}>{agentNames[target.agent]} · {target.evidence} ›</button>)}</div></>
            : <p className="view-tank-note">{discovery?.image_hint ? 'Image hint · ' + agentNames[discovery.image_hint] + '. Profile unconfirmed.' : 'No confirmed profile is available.'}</p>}
          {state === 'running' && <button disabled={checking || !enabled.processes} onClick={() => void checkProcesses()}>
            {checking ? 'Checking…' : 'Check running processes'}</button>}
          {!enabled.processes && <p className="view-tank-note">Process collection is disabled in monitoring settings.</p>}
          {checkError && <p role="status">{checkError}</p>}
        </section>}
      </div>}
      {tab === 'Storage' && details && <section><h3>Storage · {number(details.mount_count)} mounts</h3>
        <p className="view-tank-note">Docker mount configuration. Writable mounts may still have user permission restrictions.</p>
        {details.mounts ? <ul className="view-tank-mounts">{details.mounts.map(mount => <li key={mount.key}>
          <strong>{mount.destination ?? 'Destination unavailable'}</strong><span>{access(mount.writable)} · {mount.kind ?? 'Unknown type'}</span>
          {mount.kind === 'bind' && <div><span>{paths[mount.key] ?? 'Docker host path hidden'}</span>
            <button onClick={() => void reveal(mount.key)}>{paths[mount.key] ? 'Hide path' : 'Show path'}</button></div>}
          {mount.kind === 'volume' && <span>Volume · {mount.volume ?? 'Unavailable'}</span>}
        </li>)}</ul> : <p>Mount configuration unavailable.</p>}
        {details.mount_count != null && details.mounts && details.mount_count > details.mounts.length &&
          <p>Showing {details.mounts.length} of {details.mount_count} mounts.</p>}
        {pathError && <p role="status">{pathError}</p>}
        <dl><Row label="Root filesystem">{overview?.readonly_root == null ? 'Unavailable' : overview.readonly_root ? 'Read only' : 'Writable'}</Row></dl>
      </section>}
      {tab === 'Network' && details && <>
        <section><h3>Network configuration</h3><dl>
          <Row label="Mode">{overview?.network_mode || 'Unavailable'}</Row>
          <Row label="Internet access">Unverified</Row>
        </dl>
        <h4>Networks</h4>
        {details.networks ? <ul>{details.networks.map(network => <li key={network.name}>{network.name} · IPv4 {network.ipv4 ?? 'Unavailable'} · IPv6 {network.ipv6 ?? 'Unavailable'}</li>)}</ul> : <p>Membership unavailable.</p>}
        {details.network_count != null && details.networks && details.network_count > details.networks.length &&
          <p>Showing {details.networks.length} of {details.network_count} networks.</p>}
        <h4>Published bindings</h4>
        {details.bindings?.length ? <div className="view-tank-table"><table><thead><tr><th>Host address</th><th>Host port</th><th>Container port</th><th>Protocol</th></tr></thead>
          <tbody>{details.bindings.map((binding, i) => <tr key={i}><td>{binding.host ?? 'Default'}</td><td>{binding.host_port ?? 'Unavailable'}</td>
            <td>{binding.container_port}</td><td>{binding.protocol.toUpperCase()}</td></tr>)}</tbody></table></div>
          : <p>{details.bindings ? 'No published bindings reported.' : 'Port bindings unavailable.'}</p>}
        {details.binding_count != null && details.bindings && details.binding_count > details.bindings.length &&
          <p>Showing {details.bindings.length} of {details.binding_count} bindings.</p>}
        <p className="view-tank-note">Internet reachability has not been measured.</p></section>
        <NetworkView mode={overview?.network_mode} networks={details.networks?.map(n => n.name)}
          samples={samples.map(point => ({ time: point.time, data: point.data }))} status={status('metrics')} collecting={live && enabled.metrics}/>
      </>}
      {tab === 'Processes' && details && !logsOpen && <section>
        <p className="view-tank-note">{status('processes')} · {sampleAge('processes')}{historical && rows.length > 0 ? ' · Historical' : ''}</p>
        {!enabled.processes && <p>Process collection is disabled in monitoring settings.</p>}
        <Processes rows={rows} currentSample={!historical && sourceStatus.processes === 'Sampled'}/>
        <button onClick={() => setLogsOpen(true)}>View container logs ›</button>
      </section>}
      {tab === 'Processes' && details && logsOpen && <section>
        <button onClick={() => setLogsOpen(false)}>‹ Back to processes</button>
        <p className="view-tank-note">{status('logs')} · {sampleAge('logs')}</p>
        {!enabled.logs && <p>Log collection is disabled in monitoring settings.</p>}
        <ActivityExplorer activity={events} logsOnly visibility={{ logs: { status: status('logs'), last: success.logs } }}
          target={id} removed={state !== 'running'}/>
      </section>}
      {sampleError && <p role="status" className="view-tank-warning">{sampleError} Previously sampled values may be historical.</p>}
    </div>
    <footer className="view-tank-footer"><span>Metadata {details ? 'checked ' + age(details.checked_ms) : 'unavailable'}</span>
      <button onClick={refresh}>Refresh</button></footer>
  </TankDialog>
}
