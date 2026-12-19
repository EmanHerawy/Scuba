import { useLayoutEffect, useRef } from 'react'
import type { AquariumNode } from './aquarium-layout'
import fish from './art/tank-fish.png?no-inline'

// Follow the same curve used by the journey's time-order trail.
export function JourneyFish({ node, nodes, rulerHeight, swimming, traceLive }: {
  node: AquariumNode; nodes: AquariumNode[]; rulerHeight: number; swimming: boolean; traceLive: boolean
}) {
  const image = useRef<HTMLImageElement>(null)
  const point = (item: AquariumNode) => ({ x: item.x - 66, y: item.y + rulerHeight })
  const initial = useRef(point(node))
  const position = useRef(point(node))
  const previous = useRef(node.index)
  const frame = useRef(0)
  useLayoutEffect(() => {
    const el = image.current
    if (!el) return
    cancelAnimationFrame(frame.current)
    const from = position.current, to = point(node), last = previous.current
    const distance = Math.abs(node.index - last)
    previous.current = node.index
    function place(x: number, y: number) {
      position.current = { x, y }
      if (el) { el.style.left = x + 'px'; el.style.top = y + 'px' }
    }
    if (!distance || (!traceLive && distance > 2) || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      place(to.x, to.y)
      return
    }
    // Follow the intervening recorded steps when a live poll brings several at once.
    const steps = traceLive && node.index > last && distance <= 12
      ? nodes.slice(last + 1, node.index + 1).map(point) : [to]
    const points = [from, ...steps]
    const duration = Math.min(2000, 680 * steps.length), started = performance.now()
    function move(now: number) {
      const progress = Math.min(1, (now - started) / duration) * steps.length
      const index = Math.min(steps.length - 1, Math.floor(progress))
      const t = Math.min(1, progress - index), p = t * t * (3 - 2 * t), q = 1 - p
      const a = points[index], b = points[index + 1], middle = (a.x + b.x) / 2
      const x = q ** 3 * a.x + 3 * q ** 2 * p * middle + 3 * q * p ** 2 * middle + p ** 3 * b.x
      const y = q ** 3 * a.y + 3 * q ** 2 * p * a.y + 3 * q * p ** 2 * b.y + p ** 3 * b.y
      place(x, y)
      if (progress < steps.length) frame.current = requestAnimationFrame(move)
    }
    frame.current = requestAnimationFrame(move)
    return () => cancelAnimationFrame(frame.current)
    // Position follows the selected node.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.id, node.x, node.y, node.index, rulerHeight])
  return <img ref={image} className={'aq-fish' + (swimming ? ' swimming' : '')} src={fish} alt="" draggable={false}
    style={{ left: initial.current.x, top: initial.current.y }} />
}
