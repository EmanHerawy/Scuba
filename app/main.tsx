import { Dive } from './dive'
import type { DiveView } from './dive'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { TankDialog } from './tank-dialog'
import { ViewTank } from './view-tank'
import { age, agentNames, destination, tankRead, targetsFor, withEngine } from './tank-data'
import type { Agent, Container, Discovery, DiscoveryState, Inventory, Sources } from './tank-data'
import './style.css'
import './tanks.css'
import './view-tank.css'
import tankWater from './art/tank-water.png?no-inline'
import tankFish from './art/tank-fish.png?no-inline'

type Failure = 'denied' | 'unsupported' | 'unavailable' | 'removed'
const messages: Record<Failure, string> = {
  denied: 'Scuba cannot access this Docker engine. Check that your current user has access to the selected local Docker socket.',
  unsupported: 'This Docker endpoint is unsupported. Select a local Unix socket and relaunch Scuba.',
  unavailable: 'Docker is unavailable.',
  removed: 'This container was removed.',
}
async function inventoryRead(signal: AbortSignal): Promise<Inventory> {
  const token = document.querySelector<HTMLMetaElement>('meta[name="scuba-session"]')?.content ?? ''
  const response = await fetch('/api/inventory', { signal, headers: { 'x-scuba-session': token } })
  if (response.ok) return response.json()
  const error: unknown = await response.json().catch(() => null)
  throw typeof error === 'string' && Object.hasOwn(messages, error) ? error : 'unavailable'
}
const motionPreferenceKey = 'scuba:tanks-motion'
function readMotionPreference() {
  try { return localStorage.getItem(motionPreferenceKey) !== 'off' } catch { return true }
}

function TankHeroArtwork() {
  return <div className="tank-hero-art" aria-hidden="true">
    <img className="tank-hero-reef" src={tankWater} alt="" draggable={false}/>
    <img className="tank-hero-fish" src={tankFish} alt="" draggable={false}/>
  </div>
}

function TankWater({ fish = 1 }: { fish?: number }) {
  const artwork = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = artwork.current
    if (!element || !('IntersectionObserver' in window)) return
    let visible = false
    const update = () => { element.dataset.active = String(visible && !document.hidden) }
    const observer = new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; update() })
    observer.observe(element)
    document.addEventListener('visibilitychange', update)
    return () => { observer.disconnect(); document.removeEventListener('visibilitychange', update) }
  }, [])
  return <div className="tank-water" ref={artwork} aria-hidden="true">
    <img className="tank-illustration" src={tankWater} alt="" draggable={false}/>
    {Array.from({ length: Math.min(fish, 3) }, (_, i) =>
      <div key={i} className={'tank-swimmer tank-swimmer-' + i}><img src={tankFish} alt="" draggable={false}/></div>)}
    {!fish && <span className="tank-question">?</span>}
  </div>
}

function TankCard({ container, discovery, stale, canOpen, onSelect }: {
  container: Container; discovery?: DiscoveryState; stale: boolean; canOpen: boolean; onSelect: () => void
}) {
  const targets = targetsFor(discovery)
  const route = canOpen ? destination(container, discovery) : 'details'
  const destinationName = route === 'passport' ? 'Open ' + agentNames[targets[0].agent] + ' passport'
    : route === 'picker' ? 'Choose an agent' : 'View tank details'
  const description = container.state !== 'running' ? 'Container stopped'
    : targets.length > 1 ? targets.length + ' harnesses'
      : targets.length ? agentNames[targets[0].agent]
        : discovery?.outcome === 'pending' ? 'Checking agents…'
          : discovery?.outcome === 'unavailable' ? 'Agent check unavailable' : 'No agent found'
  const evidence = targets.length === 1 ? targets[0].evidence : targets.length > 1
    ? targets.map(t => agentNames[t.agent]).join(' · ') : 'No confirmed executable'
  return <li><button className="tank-card" data-stale={stale} id={'container-' + container.id}
    aria-label={destinationName + ' · ' + container.name} onClick={onSelect}>
    <span className="tank-card-heading"><strong>{container.name}</strong>
      <span className="tank-card-state" data-state={container.state}>{container.state}</span></span>
    <TankWater fish={targets.length}/>
    <span className="tank-card-body"><span className="tank-card-agent">{description}<span aria-hidden="true"> ›</span></span>
      {stale && <span className="tank-card-stale">Last known</span>}
      <span className="tank-card-evidence">{evidence}</span>
      <span className="tank-card-image"><code>{container.image}</code><code>{container.id.slice(0, 8)}</code></span>
    </span>
  </button></li>
}

function App() {
  const [inventory, setInventory] = useState<Inventory>()
  const [error, setError] = useState<Failure>()
  const [loading, setLoading] = useState(true)
  const [refreshRevision, setRefreshRevision] = useState(0)
  const [discoveries, setDiscoveries] = useState<Record<string, DiscoveryState>>({})
  const [query, setQuery] = useState('')
  const [state, setState] = useState('')
  const [scope, setScope] = useState<'agents' | 'all'>('agents')
  const [selection, setSelection] = useState<{ container: Container; agent: Agent; engine: string }>()
  const [panel, setPanel] = useState<{ container: Container; engine: string | null }>()
  const [picker, setPicker] = useState<{ container: Container; engine: string }>()
  const [runtime, setRuntime] = useState<{ id: string; started: string | null; restarted: boolean }>()
  const [diveView, setDiveView] = useState<DiveView>('Overview')
  const [sessionLabel, setSessionLabel] = useState('Session')
  const [settingsRequest, setSettingsRequest] = useState(0)
  const [live, setLive] = useState(true)
  const [interval, setIntervalSeconds] = useState(10)
  const [enabled, enable] = useState<Sources>({ logs: true, processes: true, metrics: true })
  const [motion, setMotion] = useState(readMotionPreference)
  const request = useRef<AbortController | null>(null)
  const search = useRef<HTMLInputElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const returnTo = useRef<{ id: string; scroll: number } | null>(null)

  async function refresh() {
    if (request.current) return
    const controller = new AbortController()
    request.current = controller
    setLoading(true)
    try {
      const next = await inventoryRead(controller.signal)
      if (!controller.signal.aborted) { setInventory(next); setError(undefined); setRefreshRevision(n => n + 1) }
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure as Failure)
    } finally {
      if (request.current === controller) { request.current = null; setLoading(false) }
    }
  }
  useEffect(() => {
    void refresh()
    return () => { request.current?.abort(); request.current = null }
  }, [])

  // Limit concurrent Docker discovery requests.
  useEffect(() => {
    if (!inventory) return
    const controller = new AbortController()
    const containers = inventory.containers
    const engine = inventory.engine_id
    setDiscoveries(Object.fromEntries(containers.map(c => [c.id, { id: c.id, outcome: 'pending' as const }])))
    let next = 0
    async function worker() {
      while (!controller.signal.aborted) {
        const container = containers[next++]
        if (!container) return
        let result: DiscoveryState
        try { result = await tankRead<Discovery>(withEngine('/api/tanks/' + container.id + '/discovery', engine), controller.signal) }
        catch { result = { id: container.id, outcome: 'unavailable' } }
        if (controller.signal.aborted) return
        if (result.id === container.id) setDiscoveries(old => {
          const prior = old[container.id]
          if (prior && 'checked_ms' in prior && 'checked_ms' in result && prior.checked_ms > result.checked_ms) return old
          return { ...old, [container.id]: result }
        })
      }
    }
    for (let i = 0; i < Math.min(4, containers.length); i++) void worker()
    return () => controller.abort()
  }, [inventory])

  const selectedId = selection?.container.id
  const sameEngine = !selection || inventory?.engine_id === selection.engine
  const current = (sameEngine ? inventory?.containers.find(c => c.id === selectedId) : undefined) ?? selection?.container
  const removed = Boolean(selection && inventory && (!sameEngine || !inventory.containers.some(c => c.id === selectedId)))
  useEffect(() => {
    if (!selectedId || !selection || removed) return
    const controller = new AbortController()
    void tankRead<{ started_at: string | null }>(withEngine('/api/runtime/' + selectedId, selection.engine), controller.signal)
      .then(result => {
        if (!controller.signal.aborted) setRuntime(old => ({ id: selectedId, started: result.started_at,
          restarted: old?.id === selectedId && Boolean(old.restarted || (old.started && result.started_at && old.started !== result.started_at)) }))
      }).catch(() => {})
    return () => controller.abort()
  }, [selectedId, selection?.engine, removed, refreshRevision])
  useLayoutEffect(() => {
    if (selectedId) { detailHeading.current?.focus(); window.scrollTo(0, 0) }
    else if (returnTo.current) {
      const { id, scroll } = returnTo.current
      const action = document.getElementById('container-' + id)
      ;(action ?? heading.current)?.focus({ preventScroll: true })
      window.scrollTo(0, action ? scroll : 0)
      returnTo.current = null
    }
  }, [selectedId])

  function openPassport(container: Container, agent: Agent) {
    if (!returnTo.current) returnTo.current = { id: container.id, scroll: window.scrollY }
    const engine = panel?.engine ?? picker?.engine ?? inventory?.engine_id
    if (!engine) return
    setPanel(undefined); setPicker(undefined); setDiveView('Overview'); setRuntime(undefined); setSelection({ container, agent, engine })
  }
  function choose(container: Container) {
    const discovery = discoveries[container.id]
    const engine = inventory?.engine_id ?? null
    const route = engine ? destination(container, discovery) : 'details'
    if (route === 'passport') openPassport(container, targetsFor(discovery)[0].agent)
    else if (route === 'picker' && engine) setPicker({ container, engine })
    else setPanel({ container, engine })
  }
  function updateDiscovery(result: Discovery) {
    setDiscoveries(old => ({ ...old, [result.id]: result }))
  }
  function toggleMotion() {
    const next = !motion
    setMotion(next)
    try { localStorage.setItem(motionPreferenceKey, next ? 'on' : 'off') } catch { /* current view remains available */ }
  }
  const containers = inventory?.containers ?? []
  const states = Array.from(new Set([state, ...containers.map(c => c.state)])).filter(Boolean).sort()
  const detected = containers.filter(c => c.state === 'running' && targetsFor(discoveries[c.id]).length > 0)
  const completed = containers.filter(c => discoveries[c.id] && discoveries[c.id].outcome !== 'pending').length
  const hints = containers.filter(c => discoveries[c.id]?.outcome === 'hint').length
  const unavailable = containers.filter(c => discoveries[c.id]?.outcome === 'unavailable').length
  const term = query.trim().toLowerCase()
  const filtered = (scope === 'agents' ? detected : containers).filter(c =>
    (!state || c.state === state) && (c.name.toLowerCase().includes(term) || c.id.toLowerCase().startsWith(term)))
  const observation = inventory && (error ? 'Last successful check ' : 'Checked ') + age(inventory.observed_ms)
  const pickerTargets = picker && picker.engine === inventory?.engine_id ? targetsFor(discoveries[picker.container.id]) : []

  return <>
    <header className={selection ? 'passport-header' : 'tank-header'}>
      <span className="mask" aria-hidden="true"/>Scuba
      <span className="tank-engine" role="status" data-connected={!loading && !error}>
        {!loading && !error ? 'Local Docker · Connected' : 'Docker'}
      </span>
      {selection && current && <button className="view-tank-trigger" onClick={() => setPanel({ container: current, engine: selection.engine })}>View Tank</button>}
      {selection && <button className="passport-settings" aria-label="Open monitoring settings"
        onClick={() => setSettingsRequest(n => n + 1)}>⚙</button>}
    </header>
    <main className={selection ? 'dive-page passport-page' : 'tanks'} data-motion={motion}>
      {!selection && (loading || error) && <div className="connection" role="status">
        Docker · {loading ? 'Connecting to local Docker…' : error ? (inventory ? 'Updates paused. ' : '') + messages[error] : ''}
        {observation && <div>{observation}</div>}
      </div>}
      {selection && current ? <>
        <h1 className="passport-sr" ref={detailHeading} tabIndex={-1}>{current.name} · {agentNames[selection.agent]} passport</h1>
        <nav className="passport-breadcrumb" aria-label="Breadcrumb">
          <button aria-label="Back to Tanks" onClick={() => { setSelection(undefined); setRuntime(undefined); setDiveView('Overview') }}>Tanks</button>
          <span aria-hidden="true">/</span><span>{current.name}</span><span aria-hidden="true">/</span>
          {diveView === 'Session' ? <>
            <button onClick={() => setDiveView('Overview')}>{agentNames[selection.agent]}</button>
            <span aria-hidden="true">/</span><strong aria-current="page">{sessionLabel}</strong>
          </> : <strong aria-current="page">{diveView === 'Overview' ? agentNames[selection.agent] : diveView}</strong>}
          <button className="passport-refresh" disabled={loading} onClick={() => void refresh()}>{error ? 'Retry' : 'Refresh'}</button>
        </nav>
        {(removed || error || runtime?.restarted) && <p role="status">{removed ? messages.removed : error ? 'Updates paused. ' + messages[error!] : 'New run detected.'}</p>}
        <Dive key={current.id + selection.agent} id={current.id} agent={selection.agent} engine={selection.engine}
          view={diveView} onViewChange={setDiveView} onSessionChange={setSessionLabel}
          settingsRequest={settingsRequest} removed={removed}
          refresh={inventory?.observed_ms} live={live} setLive={setLive} enabled={enabled} enable={enable}
          interval={interval} setIntervalSeconds={setIntervalSeconds}
          onOpenMonitoring={() => setPanel({ container: current, engine: selection.engine })}/>
      </> : <>
        <div className="tank-hero">
          <div className="tank-hero-copy"><h1 ref={heading} tabIndex={-1}>Tanks</h1><p>Choose a tank to dive into.</p></div>
          <TankHeroArtwork/>
        </div>
        <div className="controls tank-controls">
          <label className="tank-search"><span className="tank-sr">Search</span><input ref={search} type="search"
            placeholder="Search by container name or ID" value={query} onChange={e => setQuery(e.target.value)}/></label>
          <label><span className="tank-sr">State</span><select value={state} onChange={e => setState(e.target.value)}>
            <option value="">All states</option>{states.map(s => <option key={s}>{s}</option>)}
          </select></label>
          <button className="tank-refresh" disabled={loading} onClick={() => void refresh()}>{error ? 'Retry' : 'Refresh'}</button>
        </div>
        <div className="tank-scope-line">
          <div className="tank-scopes" aria-label="Container scope">
            <button aria-pressed={scope === 'agents'} onClick={() => setScope('agents')}>Agents detected · {detected.length}</button>
            <button aria-pressed={scope === 'all'} onClick={() => setScope('all')}>All containers · {containers.length}</button>
          </div>
          {inventory && <span role="status">{completed < containers.length ? 'Checking harnesses · ' + completed + ' of ' + containers.length + ' complete'
            : error ? 'Last known inventory' : containers.length + ' checked · ' + age(inventory.observed_ms)}</span>}
        </div>
        {inventory && !error && containers.length === 0 && <p>No containers found.</p>}
        {inventory && containers.length > 0 && filtered.length === 0 && <div className="tank-empty">
          <p>{scope === 'agents' && detected.length === 0 ? 'No confirmed matches' + (hints ? ' · ' + hints + ' hints' : '') +
            (unavailable ? ' · ' + unavailable + ' unavailable' : '') + '.' : 'No containers match your search.'}</p>
          {scope === 'agents' && <button onClick={() => setScope('all')}>Show all containers</button>}
        </div>}
        {(query || state) && <button className="tank-clear" onClick={() => { setQuery(''); setState(''); search.current?.focus() }}>Clear filters</button>}
        {filtered.length > 0 && <ul className="tank-grid">
          {filtered.map(c => <TankCard key={c.id} container={c} discovery={discoveries[c.id]} stale={Boolean(error)}
            canOpen={Boolean(inventory?.engine_id)} onSelect={() => choose(c)}/>)}
        </ul>}
        <footer className="tank-footer" role="status">
          {inventory && (error ? 'Last known · ' : '') + filtered.length + ' of ' + containers.length + ' containers'}
          {!error && observation && <span>{observation}</span>}
        </footer>
        <button className="tank-motion" aria-pressed={!motion} onClick={toggleMotion}>Disable motion</button>
      </>}
    </main>
    {picker && <TankDialog label={'Choose an agent · ' + picker.container.name} onClose={() => setPicker(undefined)}>
      <div className="tank-picker-heading"><h2>Choose an agent · {picker.container.name}</h2>
        <button onClick={() => setPicker(undefined)}>Close</button></div>
      {pickerTargets.map(target => <button className="tank-picker-target" key={target.agent} onClick={() => openPassport(picker.container, target.agent)}>
        <strong>{agentNames[target.agent]}</strong><span>{target.evidence} ›</span></button>)}
    </TankDialog>}
    {panel && <ViewTank key={panel.container.id} container={panel.container} engine={panel.engine} enabled={enabled} live={live} interval={interval}
      discovery={panel.engine === inventory?.engine_id && discoveries[panel.container.id] && 'checked_ms' in discoveries[panel.container.id]
        ? discoveries[panel.container.id] as Discovery : undefined}
      onClose={() => setPanel(undefined)} onDiscovery={updateDiscovery}
      onOpen={!selection && panel.engine && panel.engine === inventory?.engine_id
        ? agent => openPassport(panel.container, agent) : undefined}/>}
  </>
}
createRoot(document.getElementById('root')!).render(<App/>)
