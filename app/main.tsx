import { Dive } from './dive'
import type { DiveView } from './dive'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './style.css'
import './tanks.css'
import tankWater from './art/tank-water.png?no-inline'
import tankFish from './art/tank-fish.png?no-inline'

type Container = { id: string; name: string; image: string; state: string }
type Inventory = { observed_ms: number; containers: Container[] }
type Failure = 'denied' | 'unsupported' | 'unavailable' | 'removed'
type Runtime = { id: string; startedAt: string | null; restarted: boolean; error?: Failure; observedMs: number }

const messages: Record<Failure, string> = {
  denied: 'Scuba cannot access this Docker engine. Check that your current user has access to the selected local Docker socket.',
  unsupported: 'This Docker endpoint is unsupported. Select a local Unix socket and relaunch Scuba.',
  unavailable: 'Docker is unavailable.',
  removed: 'This container was removed.',
}

async function read<T>(url: string, signal: AbortSignal): Promise<T> {
  const token = document.querySelector<HTMLMetaElement>('meta[name="scuba-session"]')?.content ?? ''
  const response = await fetch(url, { signal, headers: { 'x-scuba-session': token } })
  if (response.ok) return response.json()
  const error: unknown = await response.json().catch(() => null)
  throw typeof error === 'string' && Object.hasOwn(messages, error) ? error : 'unavailable'
}

function time(milliseconds: number) {
  return new Date(milliseconds).toLocaleString()
}

const motionPreferenceKey = 'scuba:tanks-motion'

function readMotionPreference() {
  try {
    return localStorage.getItem(motionPreferenceKey) !== 'off'
  } catch {
    return true
  }
}

function TankWater() {
  const artwork = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const element = artwork.current
    if (!element || !('IntersectionObserver' in window)) return
    let visible = false
    const update = () => {
      element.dataset.active = String(visible && !document.hidden)
    }
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting
      update()
    })
    observer.observe(element)
    document.addEventListener('visibilitychange', update)
    return () => {
      observer.disconnect()
      document.removeEventListener('visibilitychange', update)
    }
  }, [])
  return <div className="tank-water" ref={artwork} aria-hidden="true">
    <img className="tank-illustration" src={tankWater} alt="" draggable={false} />
    <div className="tank-swimmer"><img src={tankFish} alt="" draggable={false} /></div>
  </div>
}

function App() {
  const [inventory, setInventory] = useState<Inventory>()
  const [error, setError] = useState<Failure>()
  const [loading, setLoading] = useState(true)
  const [query, setQuery] = useState('')
  const [state, setState] = useState('')
  const [selection, setSelection] = useState<Container>()
  const [diveView, setDiveView] = useState<DiveView>('Overview')
  const [settingsRequest, setSettingsRequest] = useState(0)
  const [runtime, setRuntime] = useState<Runtime>()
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
      const next = await read<Inventory>('/api/inventory', controller.signal)
      if (controller.signal.aborted) return
      setInventory(next)
      setError(undefined)
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure as Failure)
    } finally {
      if (request.current === controller) {
        request.current = null
        setLoading(false)
      }
    }
  }

  useEffect(() => {
    void refresh()
    return () => {
      request.current?.abort()
      request.current = null
    }
  }, [])

  const id = selection?.id
  const target = inventory?.containers.find(container => container.id === id)
  const observedMs = inventory?.observed_ms

  useEffect(() => {
    if (!target || !id || observedMs === undefined) return
    const controller = new AbortController()
    const commit = (startedAt: string | null, error?: Failure) => {
      if (controller.signal.aborted) return
      setRuntime(previous => {
        const last = previous?.id === id ? previous : undefined
        return {
          id, observedMs, error,
          startedAt: error ? last?.startedAt ?? null : startedAt,
          restarted: Boolean(last?.restarted || (last?.startedAt && startedAt && last.startedAt !== startedAt)),
        }
      })
    }
    void read<{ started_at: string | null }>('/api/runtime/' + id, controller.signal)
      .then(result => commit(result.started_at), failure => commit(null, failure as Failure))
    return () => controller.abort()
  }, [target, id, observedMs])

  useLayoutEffect(() => {
    if (id) {
      detailHeading.current?.focus()
      window.scrollTo(0, 0)
    } else if (returnTo.current) {
      const { id, scroll } = returnTo.current
      const action = document.getElementById('container-' + id)
      const focus = action ?? heading.current
      focus?.focus({ preventScroll: true })
      window.scrollTo(0, action ? scroll : 0)
      returnTo.current = null
    }
  }, [id])

  const [motion, setMotion] = useState(readMotionPreference)
  function toggleMotion() {
    const next = !motion
    setMotion(next)
    try {
      localStorage.setItem(motionPreferenceKey, next ? 'on' : 'off')
    } catch {
      // The control remains available for the current view.
    }
  }
  const containers = inventory?.containers ?? []
  const states = Array.from(new Set([state, ...containers.map(container => container.state)])).filter(Boolean).sort()
  const term = query.trim().toLowerCase()
  const filtered = containers.filter(container =>
    (!state || container.state === state)
    && (container.name.toLowerCase().includes(term) || container.id.toLowerCase().startsWith(term))
  )
  function clear() {
    setQuery('')
    setState('')
    search.current?.focus()
  }
  const selectedRuntime = runtime?.id === id ? runtime : undefined
  const removed = selection && (!target || (selectedRuntime?.observedMs === observedMs && selectedRuntime?.error === 'removed'))
  const current = target ?? selection
  const observation = inventory && (error ? 'Last seen ' : 'Last observed ') + time(inventory.observed_ms)

  return <>
    <header className={selection ? 'passport-header' : 'tank-header'}>
      <span className="mask" aria-hidden="true" />Scuba
      {<span className="tank-engine" role="status" data-connected={!loading && !error}>
        {!loading && !error ? 'Local Docker' : 'Docker'}
      </span>}
      {selection && <button className="passport-settings" aria-label="Open monitoring settings"
        onClick={() => setSettingsRequest(value => value + 1)}>⚙</button>}
    </header>
    <main className={selection ? 'dive-page passport-page' : 'tanks'} data-motion={selection ? undefined : motion}>
      {(!selection && (loading || error)) && <div className="connection" role="status">
        Docker · {loading ? 'Connecting to local Docker…' : error ? (inventory ? 'Updates paused. ' : '') + messages[error] : 'Connected'}
        {observation && <div>{observation}</div>}
      </div>}
      {selection && current ? <>
        <h1 className="passport-sr" ref={detailHeading} tabIndex={-1}>{current.name} agent profile</h1>
        <nav className="passport-breadcrumb" aria-label="Breadcrumb">
          <button aria-label="Back to Tanks" onClick={() => { setSelection(undefined); setRuntime(undefined) }}>Tanks</button>
          <span aria-hidden="true">/</span><span>{current.name}</span><span aria-hidden="true">/</span><strong aria-current="page">{diveView}</strong>
          <button className="passport-refresh" disabled={loading} onClick={() => void refresh()}>{error ? 'Retry' : 'Refresh'}</button>
        </nav>
        {(removed || error || selectedRuntime?.error || selectedRuntime?.restarted) && <p role="status">
          {removed ? messages.removed : error ? 'Updates paused. ' + messages[error] : selectedRuntime?.error
            ? messages[selectedRuntime.error] : 'New run detected.'}
        </p>}
        <Dive key={current.id} id={current.id} image={current.image} view={diveView} onViewChange={setDiveView} settingsRequest={settingsRequest} removed={Boolean(removed)} refresh={observedMs} environment={<details className="dive-identity"><summary>Container identity</summary>
            <dl className="card">
              <dt>Full ID</dt><dd><code>{current.id}</code></dd>
              <dt>Image</dt><dd>{current.image}</dd>
              <dt>State</dt><dd>{current.state}</dd>
              <dt>Started</dt><dd>{removed ? 'Unavailable' : selectedRuntime?.error
                ? (selectedRuntime.startedAt ? 'Last known ' + time(Date.parse(selectedRuntime.startedAt)) : 'Unavailable')
                : selectedRuntime?.observedMs === observedMs && selectedRuntime?.startedAt
                  ? time(Date.parse(selectedRuntime.startedAt)) : selectedRuntime?.observedMs === observedMs ? 'Unavailable' : 'Checking…'}</dd>
              <dt>Source</dt><dd>Docker</dd>
              <dt>Freshness</dt><dd>{removed ? 'Removed' : error ? 'Stale' : selectedRuntime?.error ? 'Runtime details unavailable' : 'Inventory observed ' + time(observedMs ?? 0)}</dd>
            </dl>
          </details>} />
      </> : <>
        <div className="tank-hero">
          <TankWater />
          <h1 ref={heading} tabIndex={-1}>Tanks</h1>
          <p>Choose a container to inspect.</p>
        </div>
        <div className="controls tank-controls">
          <label className="tank-search"><span className="tank-sr">Search</span><input ref={search} type="search" placeholder="Find a container by name or ID" value={query} onChange={event => setQuery(event.target.value)} /></label>
          <label><span className="tank-sr">State</span><select value={state} onChange={event => setState(event.target.value)}>
            <option value="">All states</option>
            {states.map(value => <option key={value}>{value}</option>)}
          </select></label>
          <button className="tank-refresh" disabled={loading} onClick={() => void refresh()} aria-label={error ? 'Retry' : 'Refresh'}>
            {error ? 'Retry' : <span className="tank-sr">Refresh</span>}
          </button>
        </div>
        {inventory && !error && (containers.length === 0
          ? <p>No fish in sight. No containers found.</p>
          : filtered.length === 0 && <p>No containers match your search.</p>)}
        {(query || state) && <button onClick={clear}>Clear filters</button>}
        {filtered.length > 0 && <div className="tank-table">
          <div className="tank-columns" aria-hidden="true"><b>Container</b><b>Image</b><b>Status</b><b>Available sources</b></div>
          <ul className="inventory">
          {filtered.map(container => {
            const action = container.state === 'running' ? 'Dive in' : 'Inspect'
            return <li key={container.id} className="card">
              <div className="tank-identity"><i className="tank-cube" aria-hidden="true"/><div>
                <strong className="tank-name">{container.name}</strong><code>{container.id.slice(0, 12)}</code>
              </div></div>
              <code className="tank-image">{container.image}</code>
              <div className="tank-state" data-state={container.state}>{container.state}</div><div>Docker</div>
              <button id={'container-' + container.id} aria-label={action + ' ' + container.name}
                onClick={() => {
                  returnTo.current = { id: container.id, scroll: window.scrollY }
                  setDiveView('Overview')
                  setSelection(container)
                }}>{action}</button>
            </li>
          })}
          </ul>
        </div>}
        <footer className="tank-footer">
          <span role="status">{inventory && (error ? 'Last known inventory · ' : '') + filtered.length + ' of ' + containers.length + ' containers'}</span>
          {!error && observation && <span>{observation}</span>}
        </footer>
        <button className="tank-motion" aria-pressed={!motion} onClick={toggleMotion}>Disable motion</button>
      </>}
    </main>
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
