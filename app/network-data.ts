export type NetworkSample = { time: number; data: { source_at: string | null; rx: number | null; tx: number | null } }
export type NetworkInterval = { from: number; to: number; seconds: number; received: number; sent: number }

export function networkInterval(before?: NetworkSample, after?: NetworkSample): NetworkInterval | null {
  if (!before?.data.source_at || !after?.data.source_at) return null
  const from = Date.parse(before.data.source_at), to = Date.parse(after.data.source_at)
  const a = before.data, b = after.data
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from ||
      a.rx == null || a.tx == null || b.rx == null || b.tx == null ||
      ![a.rx, a.tx, b.rx, b.tx].every(n => Number.isFinite(n) && n >= 0) ||
      b.rx < a.rx || b.tx < a.tx) return null
  return { from, to, seconds: (to - from) / 1000, received: b.rx - a.rx, sent: b.tx - a.tx }
}
