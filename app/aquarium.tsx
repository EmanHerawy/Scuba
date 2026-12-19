import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import type { Session } from './session'
import { shortSessionId } from './session-groups'
import { ActivityIcon } from './activity-icon'
import type { ActivityType } from './activity-presentation'
import { aquariumGraph } from './aquarium-layout'
import { JourneyFish } from './aquarium-scene'
import type { AquariumEdge, AquariumNode } from './aquarium-layout'
import { aquariumExample } from './aquarium-example'
import './aquarium.css'

const rulerHeight = 48
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const date = (at: number) => new Date(at).toLocaleString()
const names: Record<ActivityType, string> = {
  read: 'File read request', change: 'File change request', command: 'Command request',
  mcp: 'MCP tool request', assistant: 'Model interaction', user: 'User message',
  web: 'Web tool request', tool: 'Tool request'
}
const creatures: Partial<Record<ActivityType, string>> = {
  read: 'oyster', change: 'oyster', command: 'shell', mcp: 'octopus', assistant: 'jellyfish'
}
const kindName = (node: AquariumNode) => names[node.type]

function Creature({ type }: { type: ActivityType }) {
  const creature = creatures[type]
  return creature
    ? <span className={'aq-creature aq-creature-' + creature} aria-hidden="true" />
    : <span className="aq-neutral" aria-hidden="true"><ActivityIcon type={type}/></span>
}

function Edge({ edge, passed }: { edge: AquariumEdge; passed: boolean }) {
  const { from, to, inferred, kind } = edge
  const left = Math.min(from.x, to.x) - 6, top = Math.min(from.y, to.y) - 6
  const width = Math.abs(to.x - from.x) + 12, height = Math.abs(to.y - from.y) + 12
  const x1 = from.x - left, x2 = to.x - left, y1 = from.y - top, y2 = to.y - top
  const middle = (x1 + x2) / 2
  const midY = (y1 + y2) / 2
  const path = kind === 'branch'
    ? `M ${x1} ${y1} C ${x1 + 28} ${y1}, ${x1 + 28} ${midY}, ${x1 + 48} ${midY} L ${x2 - 30} ${midY} Q ${x2} ${midY}, ${x2} ${y2}`
    : `M ${x1} ${y1} C ${middle} ${y1}, ${middle} ${y2}, ${x2} ${y2}`
  return <svg className={'aq-edge ' + kind + (inferred ? ' inferred' : '') + (passed ? ' passed' : '')}
    style={{ left, top: top + rulerHeight }} width={width} height={height} aria-hidden="true">
    <path d={path} />
  </svg>
}

type Viewport = { left: number; top: number; width: number; height: number }
function tooltipPosition(node: AquariumNode, viewport: Viewport, zoom: number): CSSProperties {
  const width = Math.max(120, Math.min(250, viewport.width / zoom - 16))
  const left = Math.max(viewport.left / zoom + 8,
    Math.min(node.x - width / 2, (viewport.left + viewport.width) / zoom - width - 8))
  const bottom = (viewport.top + viewport.height) / zoom
  const topLimit = viewport.top / zoom + rulerHeight + 8
  const below = node.y + rulerHeight + 85
  const above = node.y + rulerHeight - 200
  const preferred = below + 190 <= bottom || above < topLimit ? below : above
  return { left, top: Math.max(topLimit, Math.min(preferred, bottom - 190)), width }
}
type LiveProps = {
  watching: boolean; onWatchingChange: (watching: boolean) => void; checkedAt?: number
  sourceError?: string; sourceRemoved?: boolean
}

function LiveControl({ watching, onWatchingChange, checkedAt, sourceError, sourceRemoved }: LiveProps) {
  return <>
    <button className={'aq-live' + (watching && !sourceRemoved ? ' is-watching' : '')} disabled={sourceRemoved}
      onClick={() => onWatchingChange(!watching)}>{watching ? 'Ⅱ Pause live' : '▶ Go live'}</button>
    <span className="aq-live-status">
      <span className={'aq-live-dot' + (watching && !sourceError && !sourceRemoved ? ' on' : '')} aria-hidden="true" />
      {sourceRemoved ? 'Container unavailable' : !watching ? 'Live paused' : sourceError ? 'Waiting for source' : checkedAt == null ? 'Connecting…' : 'Live · checks about every 2s'}
      {checkedAt != null && <time dateTime={new Date(checkedAt).toISOString()}> · Checked {clock(checkedAt)}</time>}
    </span>
  </>
}

function AquariumCanvas({ session, example, closeExample, duringRun, ...live }: {
  session: Session; example: boolean; closeExample: () => void; duringRun?: boolean | null
} & LiveProps) {
  const { watching, onWatchingChange, sourceError, sourceRemoved } = live
  const graph = useMemo(() => aquariumGraph(session), [session])
  const scroll = useRef<HTMLDivElement>(null)
  const pendingFocus = useRef<number | null>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number; id: number } | null>(null)
  const frame = useRef(0)
  const previousActive = useRef<string | null>(null)
  const pendingFrame = useRef<{ node: AquariumNode; scale: number } | null>(null)
  const lastFollowed = useRef<string | null>(null)
  const [newRecords, setNewRecords] = useState(0)
  const [viewport, setViewport] = useState<Viewport>({ left: 0, top: 0, width: 1000, height: 600 })
  const [selected, setSelected] = useState<string | null>(null)
  const [follow, setFollow] = useState(true)
  const [playing, setPlaying] = useState(false)
  const [hover, setHover] = useState<string | null>(null)
  const [focused, setFocused] = useState<string | null>(null)
  const [zoom, setZoom] = useState(1)
  const active = follow ? graph.nodes[graph.latest] : graph.nodes.find(node => node.id === selected) ?? graph.nodes[0]
  const activeId = active?.id
  const hovered = graph.nodes.find(node => node.id === (hover ?? focused))

  function measure() {
    const el = scroll.current
    if (el) setViewport({ left: el.scrollLeft, top: el.scrollTop, width: el.clientWidth, height: el.clientHeight })
  }
  useLayoutEffect(() => {
    const el = scroll.current
    if (!el) return
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => { observer.disconnect(); cancelAnimationFrame(frame.current) }
  }, [])

  function center(node: AquariumNode, animate = false) {
    const el = scroll.current
    if (!el) return
    const x = node.x * zoom, y = (node.y + rulerHeight) * zoom
    if (x >= el.scrollLeft + 90 && x <= el.scrollLeft + el.clientWidth - 90 &&
        y >= el.scrollTop + rulerHeight * zoom + 65 && y <= el.scrollTop + el.clientHeight - 65) {
      measure()
      return
    }
    el.scrollTo({ left: Math.max(0, x - el.clientWidth * .55),
      top: Math.max(0, y - el.clientHeight * .48),
      behavior: animate && !window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' })
    measure()
  }
  function turnFrame(node: AquariumNode) {
    const el = scroll.current
    if (!el) return
    const turn = graph.nodes.filter(item => item.turn === node.turn)
    const left = Math.min(...turn.map(item => item.x)), right = Math.max(...turn.map(item => item.x))
    const top = Math.min(...turn.map(item => item.y)), bottom = Math.max(...turn.map(item => item.y))
    const scale = Math.max(.55, Math.min(1, (el.clientWidth - 28) / (right - left + 265),
      (el.clientHeight - 20) / (bottom - top + 210 + rulerHeight)))
    return { scale: Math.round(scale * 100) / 100,
      left: Math.max(0, (left - 125) * scale - 12), top: Math.max(0, (top - 90) * scale - 12),
      fits: (right - left + 265) * scale <= el.clientWidth &&
        (bottom - top + 210 + rulerHeight) * scale <= el.clientHeight }
  }
  function frameTurn(node: AquariumNode, _scale: number) {
    const el = scroll.current, frame = turnFrame(node)
    if (!el || !frame) return
    if (frame.fits) el.scrollTo({ left: frame.left, top: frame.top, behavior: 'auto' })
    else center(node)
    measure()
  }
  function fitTurn() {
    if (!active) return
    const frame = turnFrame(active)
    if (!frame) return
    if (frame.scale === zoom) frameTurn(active, zoom)
    else { pendingFrame.current = { node: active, scale: frame.scale }; setZoom(frame.scale) }
  }
  useLayoutEffect(() => {
    if (active) {
      const frame = turnFrame(active)
      if (frame) {
        pendingFrame.current = { node: active, scale: frame.scale }
        if (frame.scale !== 1) setZoom(frame.scale)
      }
    }
    // Frame the current turn when the journey opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  useLayoutEffect(() => {
    const pending = pendingFrame.current
    if (pending) {
      if (pending.scale !== zoom) return
      pendingFrame.current = null
      frameTurn(pending.node, zoom)
    } else if (active) center(active, follow && previousActive.current != null && previousActive.current !== active.id)
    previousActive.current = active?.id ?? null
    // Panning stays manual between changes in the active record.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, zoom])

  useEffect(() => {
    const latest = graph.nodes[graph.latest]
    if (!latest) return
    const previous = lastFollowed.current
    if (follow || !previous) {
      lastFollowed.current = latest.id
      setNewRecords(0)
    } else if (previous !== latest.id) {
      const index = graph.nodes.findIndex(node => node.id === previous)
      const count = index < 0 ? 1 : graph.nodes.slice(index + 1, latest.index + 1).filter(node => !node.inferred).length
      setNewRecords(n => n + Math.max(1, count))
      lastFollowed.current = latest.id
    }
  }, [graph, follow])

  useLayoutEffect(() => {
    if (pendingFocus.current == null) return
    const button = document.getElementById('aq-node-' + pendingFocus.current)
    if (button) { button.focus({ preventScroll: true }); pendingFocus.current = null }
  }, [viewport])

  useEffect(() => {
    if (!playing || !active) return
    const timer = setTimeout(() => {
      if (active.index >= graph.nodes.length - 1) { setPlaying(false); return }
      setSelected(graph.nodes[active.index + 1].id)
    }, 1400)
    return () => clearTimeout(timer)
  }, [playing, active, graph.nodes])

  function choose(node: AquariumNode, focus = false) {
    setFollow(false); setPlaying(false); setSelected(node.id)
    if (focus) { pendingFocus.current = node.index; center(node) }
    else if (node.id === activeId) center(node)
  }
  function followLatest() {
    if (follow) { setFollow(false); setSelected(activeId ?? null) }
    else { setPlaying(false); setFollow(true); setHover(null); const node = graph.nodes[graph.latest]; if (node) center(node) }
  }
  function togglePlay() {
    if (playing) { setPlaying(false); return }
    if (!graph.nodes.length) return
    const start = !active || active.index >= graph.nodes.length - 1 ? graph.nodes[0] : active
    setFollow(false); setSelected(start.id); setPlaying(true); setHover(null)
    center(start)
  }
  function keyboard(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') { setHover(null); setFocused(null); return }
    if (!(e.target instanceof HTMLButtonElement) || !e.target.classList.contains('aq-node')) return
    const focused = Number(e.target.id.replace('aq-node-', ''))
    const index = e.key === 'ArrowRight' ? focused + 1
      : e.key === 'ArrowLeft' ? focused - 1
      : e.key === 'Home' ? 0 : e.key === 'End' ? graph.nodes.length - 1 : null
    if (index == null) return
    e.preventDefault()
    const node = graph.nodes[Math.max(0, Math.min(graph.nodes.length - 1, index))]
    if (node) { setHover(null); choose(node, true) }
  }
  function onScroll() {
    if (frame.current) return
    frame.current = requestAnimationFrame(() => { frame.current = 0; measure() })
  }
  function pointerDown(e: PointerEvent<HTMLDivElement>) {
    if (e.pointerType !== 'mouse' || e.button !== 0 || (e.target as Element).closest('button')) return
    const el = e.currentTarget
    drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop, id: e.pointerId }
    el.setPointerCapture(e.pointerId)
  }
  function pointerMove(e: PointerEvent<HTMLDivElement>) {
    const state = drag.current
    if (!state) return
    const dx = e.clientX - state.x, dy = e.clientY - state.y
    if (Math.abs(dx) + Math.abs(dy) > 4) { setFollow(false); setPlaying(false); setHover(null) }
    e.currentTarget.scrollLeft = state.left - dx
    e.currentTarget.scrollTop = state.top - dy
  }
  function pointerUp(e: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return
    drag.current = null
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId)
  }

  // Keep the scene responsive for long sessions by rendering the nearby nodes and paths.
  const bounds = {
    left: viewport.left / zoom - 350, right: (viewport.left + viewport.width) / zoom + 350,
    top: viewport.top / zoom - rulerHeight - 300, bottom: (viewport.top + viewport.height) / zoom + 300
  }
  const visibleNodes = graph.nodes.filter(n => n.x >= bounds.left && n.x <= bounds.right && n.y >= bounds.top && n.y <= bounds.bottom)
  const visibleEdges = graph.edges.filter(({ from: a, to: b }) =>
    Math.max(a.x, b.x) >= bounds.left && Math.min(a.x, b.x) <= bounds.right &&
    Math.max(a.y, b.y) >= bounds.top && Math.min(a.y, b.y) <= bounds.bottom)
  const ticks = graph.ticks.filter(tick => tick.x >= bounds.left && tick.x <= bounds.right)
  const worldStyle: CSSProperties = { width: graph.width, height: graph.height + rulerHeight, zoom }
  return <section className="aq-panel" aria-label="Session aquarium">
    <div className="aq-heading">
      <div><span className="aq-kicker">Session journey</span><h2>Aquarium</h2></div>
      <div className="aq-session" title={example ? undefined : session.id}>{example ? 'Example session'
        : session.provider + ' · ' + shortSessionId(session.id)}{session.limited && ' · Partial record'}</div>
      {example && <button onClick={closeExample}>Exit example</button>}
    </div>
    {!example && <p className="aq-source-note" role="status">
      {sourceRemoved ? 'Showing the last collected profile session. The container is unavailable.'
        : sourceError ? sourceError
        : duringRun === false ? 'This profile file predates the current container run.'
        : 'Selected profile session. Its association with this container run is unverified.'}
    </p>}
    <div className="aq-legend" aria-label="Aquarium legend">
      <span><i className="aq-legend-fish" aria-hidden="true"/> Fish · session</span>
      {([['read', 'Oyster reef · file operations'], ['command', 'Shell · commands'],
        ['mcp', 'Octopus · MCP'], ['assistant', 'Jellyfish · model']] as [ActivityType, string][]).map(([type, text]) =>
        <span key={type}><Creature type={type}/>{text}</span>)}
    </div>
    <div className="aq-controls">
      {!example && <LiveControl {...live} onWatchingChange={value => {
        onWatchingChange(value)
        if (value) { setPlaying(false); setFollow(true); setHover(null) }
        else setPlaying(false)
      }} />}
      <button className="aq-follow" aria-pressed={follow} onClick={followLatest}><span aria-hidden="true">●</span> {newRecords && !follow && watching ? 'Follow latest · ' + newRecords + ' new' : 'Follow latest'}</button>
      <button onClick={togglePlay} disabled={!graph.nodes.length}>{playing ? 'Ⅱ Pause journey' : '▶ Play journey'}</button>
      <label className="aq-scrub"><span className="aq-sr">Trail position</span>
        <input type="range" min={0} max={Math.max(0, graph.nodes.length - 1)} value={active?.index ?? 0}
          disabled={!graph.nodes.length} onChange={e => { const node = graph.nodes[Number(e.target.value)]; if (node) choose(node) }} />
      </label>
      <time className="aq-current" dateTime={active ? new Date(active.at).toISOString() : undefined}>{active ? clock(active.at) : '—'}</time>
      <div className="aq-zoom" aria-label="Aquarium zoom">
        <button onClick={fitTurn} disabled={!active}>Fit turn</button>
        <button aria-label="Zoom out" disabled={zoom <= .55} onClick={() => setZoom(z => Math.max(.55, Math.round((z - .15) * 100) / 100))}>−</button>
        <span>{Math.round(zoom * 100)}%</span>
        <button aria-label="Zoom in" disabled={zoom >= 1.5} onClick={() => setZoom(z => Math.min(1.5, Math.round((z + .15) * 100) / 100))}>+</button>
      </div>
    </div>
    <div className="aq-window">
      <div className="aq-scroll" ref={scroll} tabIndex={0} role="region" aria-label="Scrollable aquarium trail"
        onScroll={onScroll} onWheel={() => { setFollow(false); setPlaying(false) }}
        onTouchStart={() => { setFollow(false); setPlaying(false) }}
        onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp}
        onKeyDown={keyboard}>
        <div className="aq-world" style={worldStyle}>
          <div className="aq-ruler" aria-label="Recorded event times">
            <span className="aq-ruler-title">Time</span>
            {ticks.map((tick, index) => <span key={tick.x + ':' + index} className="aq-tick" style={{ left: tick.x }}>
              <time dateTime={new Date(tick.at).toISOString()} title={date(tick.at)}>{clock(tick.at)}</time>
            </span>)}
          </div>
          {visibleEdges.map(edge => <Edge key={edge.from.id + '>' + edge.to.id} edge={edge} passed={!!active && edge.to.index <= active.index} />)}
          {visibleNodes.map(node => <button key={node.id} id={'aq-node-' + node.index}
            className={`aq-node aq-${node.type}` + (node.id === activeId ? ' active' : '') + (node.inferred ? ' inferred' : '')}
            style={{ left: node.x, top: node.y + rulerHeight }}
            aria-label={kindName(node) + ' · ' + node.label + ' · ' + clock(node.at)
              + (node.outcome ? ' · ' + node.outcome.label : '') + (node.inferred ? ' · inferred' : '')}
            aria-pressed={node.id === activeId} aria-describedby={(hover ?? focused) === node.id ? 'aq-tooltip' : undefined}
            onMouseEnter={() => setHover(node.id)} onMouseLeave={() => setHover(null)}
            onFocus={() => setFocused(node.id)} onBlur={() => setFocused(null)} onClick={() => choose(node)}>
            <Creature type={node.type}/><span className="aq-node-label">{node.label}</span>
            {node.outcome && <span className={'aq-node-outcome ' + node.outcome.tone}>{node.outcome.label}</span>}
          </button>)}
          {active && <>
            {!example && watching && follow && <span key={active.id + ':' + active.status} className="aq-ripple" aria-hidden="true"
              style={{ left: active.x, top: active.y + rulerHeight }} />}
            <JourneyFish node={active} nodes={graph.nodes} traceLive={follow && !example} rulerHeight={rulerHeight} swimming={playing || (!example && watching && follow)} />
          </>}
          {hovered && <div id="aq-tooltip" className="aq-tooltip" role="tooltip"
            style={tooltipPosition(hovered, viewport, zoom)}>
            <strong>{kindName(hovered)} <time>{clock(hovered.at)}</time></strong>
            <p>{hovered.summary}</p>{hovered.status && <small>{hovered.status}</small>}
            {hovered.grouped && <small>Grouped with the preceding message · relationship inferred</small>}
          </div>}
        </div>
      </div>
      {!graph.nodes.length && <div className="aq-empty">No recorded events in this session.</div>}
    </div>
    <div className="aq-caption">
      <span>Scroll in both directions or drag the water. Play journey to follow the fish.</span>
      <span>Bright bubbles show time order. Branches connect related requests. Dashed lines indicate inferred links. Time spacing is expanded.</span>
    </div>
  </section>
}

export function AquariumView({ session: selectedSession, duringRun, ...live }: {
  session?: Session; duringRun?: boolean | null
} & LiveProps) {
  const [example, setExample] = useState(false)
  const session = example ? aquariumExample : selectedSession
  if (!session) return <section className="aq-panel" aria-label="Session aquarium">
    <div className="aq-heading"><div><span className="aq-kicker">Session journey</span><h2>Aquarium</h2></div></div>
    <div className="aq-controls"><LiveControl {...live} /></div>
    <div className="aq-window aq-empty-window"><div className="aq-empty">
      <strong>No session trail available</strong><p>{live.sourceError ?? 'Scuba will show the selected session here.'}</p>
      <button onClick={() => setExample(true)}>Preview example trail</button>
    </div></div>
  </section>
  return <AquariumCanvas key={session.id} session={session} example={example} closeExample={() => setExample(false)}
    duringRun={duringRun} {...live} />
}
