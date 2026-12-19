import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent, PointerEvent } from 'react'
import type { Session } from './session'
import { ActivityIcon } from './activity-icon'
import { activityTypes } from './activity-presentation'
import { aquariumGraph } from './aquarium-layout'
import type { AquariumEdge, AquariumNode } from './aquarium-layout'
import { aquariumExample } from './aquarium-example'
import fish from './art/tank-fish.png?no-inline'
import './aquarium.css'

const rulerHeight = 48
const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const date = (at: number) => new Date(at).toLocaleString()
const kindName = (node: AquariumNode) => activityTypes.find(item => item.type === node.type)?.singular ?? 'Activity'

function Edge({ edge, passed }: { edge: AquariumEdge; passed: boolean }) {
  const { from, to, inferred } = edge
  const left = Math.min(from.x, to.x) - 6, top = Math.min(from.y, to.y) - 6
  const width = Math.abs(to.x - from.x) + 12, height = Math.abs(to.y - from.y) + 12
  const x1 = from.x - left, x2 = to.x - left, y1 = from.y - top, y2 = to.y - top
  const middle = (x1 + x2) / 2
  return <svg className={'aq-edge' + (inferred ? ' inferred' : '') + (passed ? ' passed' : '')}
    style={{ left, top: top + rulerHeight }} width={width} height={height} aria-hidden="true">
    <path d={`M ${x1} ${y1} C ${middle} ${y1}, ${middle} ${y2}, ${x2} ${y2}`} />
  </svg>
}

type Viewport = { left: number; top: number; width: number; height: number }
function AquariumCanvas({ session, example, closeExample }: { session: Session; example: boolean; closeExample: () => void }) {
  const graph = useMemo(() => aquariumGraph(session), [session])
  const scroll = useRef<HTMLDivElement>(null)
  const pendingFocus = useRef<number | null>(null)
  const drag = useRef<{ x: number; y: number; left: number; top: number; id: number } | null>(null)
  const frame = useRef(0)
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

  function center(node: AquariumNode) {
    const el = scroll.current
    if (!el) return
    el.scrollTo({ left: Math.max(0, node.x * zoom - el.clientWidth * .55),
      top: Math.max(0, node.y * zoom - el.clientHeight * .48) })
    measure()
  }
  useLayoutEffect(() => {
    if (active) center(active)
    // Follow changes in the active record and zoom only. Panning stays manual.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, zoom])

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
      <div><span className="aq-kicker">Session trail</span><h2>Aquarium</h2></div>
      <div className="aq-session">{example ? 'Example session' : session.provider + ' · ' + session.id.slice(0, 8)}{session.limited && ' · Partial record'}</div>
      {example && <button onClick={closeExample}>Exit example</button>}
    </div>
    <div className="aq-controls">
      <button className="aq-follow" aria-pressed={follow} onClick={followLatest}><span aria-hidden="true">●</span> Follow latest</button>
      <button onClick={togglePlay} disabled={!graph.nodes.length}>{playing ? 'Ⅱ Pause' : '▶ Play trail'}</button>
      <label className="aq-scrub"><span className="aq-sr">Trail position</span>
        <input type="range" min={0} max={Math.max(0, graph.nodes.length - 1)} value={active?.index ?? 0}
          disabled={!graph.nodes.length} onChange={e => { const node = graph.nodes[Number(e.target.value)]; if (node) choose(node) }} />
      </label>
      <time className="aq-current" dateTime={active ? new Date(active.at).toISOString() : undefined}>{active ? clock(active.at) : '—'}</time>
      <div className="aq-zoom" aria-label="Aquarium zoom">
        <button aria-label="Zoom out" disabled={zoom <= .75} onClick={() => setZoom(z => Math.max(.75, z - .25))}>−</button>
        <span>{Math.round(zoom * 100)}%</span>
        <button aria-label="Zoom in" disabled={zoom >= 1.5} onClick={() => setZoom(z => Math.min(1.5, z + .25))}>+</button>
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
            aria-label={kindName(node) + ' · ' + node.label + ' · ' + clock(node.at) + (node.inferred ? ' · found in code' : '')}
            aria-pressed={node.id === activeId} aria-describedby={(hover ?? focused) === node.id ? 'aq-tooltip' : undefined}
            onMouseEnter={() => setHover(node.id)} onMouseLeave={() => setHover(null)}
            onFocus={() => setFocused(node.id)} onBlur={() => setFocused(null)} onClick={() => choose(node)}>
            <ActivityIcon type={node.type}/><span>{node.label}</span>
          </button>)}
          {active && active.x >= bounds.left && active.x <= bounds.right && active.y >= bounds.top && active.y <= bounds.bottom &&
            <img className="aq-fish" src={fish} alt="" draggable={false}
              style={{ left: active.x - 90, top: active.y + rulerHeight - 77 }} />}
          {hovered && <div id="aq-tooltip" className="aq-tooltip" role="tooltip"
            style={{ left: Math.max(8, hovered.x - 125), top:
              (hovered.y + rulerHeight + 150) * zoom > viewport.top + viewport.height && (hovered.y + rulerHeight - 120) * zoom > viewport.top + rulerHeight * zoom
                ? hovered.y + rulerHeight - 115 : hovered.y + rulerHeight + 25 }} >
            <strong>{kindName(hovered)} <time>{clock(hovered.at)}</time></strong>
            <p>{hovered.summary}</p>{hovered.status && <small>{hovered.status}</small>}
          </div>}
        </div>
      </div>
      {!graph.nodes.length && <div className="aq-empty">No recorded events in this session.</div>}
    </div>
    <div className="aq-caption">
      <span>Scroll in both directions or drag the water to explore.</span>
      <span>Paths show record order. Depth groups consecutive requests. Dashed branches come from code. Time spacing is expanded.</span>
    </div>
  </section>
}

export function AquariumView({ sessions }: { sessions: Session[] }) {
  const [example, setExample] = useState(false)
  const session = example ? aquariumExample : sessions[0]
  if (!session) return <section className="aq-panel" aria-label="Session aquarium">
    <div className="aq-heading"><div><span className="aq-kicker">Session trail</span><h2>Aquarium</h2></div></div>
    <div className="aq-window aq-empty-window"><div className="aq-empty">
      <strong>No session trail available</strong><p>Scuba will show the latest recorded session here.</p>
      <button onClick={() => setExample(true)}>Preview example trail</button>
    </div></div>
  </section>
  return <AquariumCanvas key={session.id} session={session} example={example} closeExample={() => setExample(false)} />
}
