import { useState } from 'react'
import { AppendixModal } from './appendix-modal'
import { ApprovalTiming } from './activity-summary'
import type { Drill } from './activity-summary'
import { contextPercent, contextRuns, sumUsage, usageGroups } from './session-insights-data'
import type { Compaction, ContextSample, SessionInsightsData, TokenValues } from './session-insights-data'
import type { Session } from './session'
import type { ActivityEvent } from './session-activity-data'
import { shortSessionId } from './session-groups'
import './session-insights.css'

export const insightTabs = ['Approval & Timing', 'Token Usage', 'Context & Compaction'] as const
export type InsightTab = typeof insightTabs[number]
export type InsightSnapshot = {
  session: Session; events: ActivityEvent[]; checkedAt?: number; limited: boolean
  origin: 'Overview' | 'Activity'; tab: InsightTab
}
export type InsightTarget = { filter?: Drill; event?: ActivityEvent; keys?: number[] }
const exact = (v?: number) => v == null ? 'Unavailable' : v.toLocaleString()
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const metrics = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'] as const
const labels = { input: 'Input', output: 'Output', cacheRead: 'Cache read', cacheWrite: 'Cache write', total: 'Reported total' }
const metricLabel = (key: typeof metrics[number], source: 'codex' | 'claude') =>
  key === 'input' && source === 'claude' ? 'Uncached input' : labels[key]
function scopeKeys(snapshot: InsightSnapshot, by: 'turn' | 'model', value?: number | string) {
  const data = snapshot.session.insights
  if (!data) return []
  return snapshot.events.filter(e => (e.kind === 'Tool call' || e.kind === 'Command') && !(e as ActivityEvent & { search?: { standalone?: boolean } }).search?.standalone
    && data.scopes[data.source === 'claude' ? Math.floor(e.key / 1000) : e.key]?.[by] === value).map(e => e.key)
}
function TokenUsage({ snapshot, navigate }: { snapshot: InsightSnapshot; navigate: (target: InsightTarget) => void }) {
  const data = snapshot.session.insights
  if (!data?.usage.length) return <p className="insight-empty">Token usage is unavailable in the retained records.</p>
  const values = sumUsage(data.usage)
  const shown = metrics.filter(k => values[k] != null)
  return <>
    <div className="insight-metrics">{shown.map(k => <div key={k}><span>{metricLabel(k, data.source)}</span><strong>{exact(values[k])}</strong></div>)}</div>
    <p className="insight-note">{data.source === 'codex'
      ? 'Codex input includes cached input. Cache figures are subsets and are shown separately.'
      : 'Claude input is uncached input. Cache reads and writes are reported separately.'}</p>
    {data.partial && <p className="insight-note">Partial usage evidence · Some counter intervals or attribution are unavailable.</p>}
    {!!data.resets && <p className="insight-note">Counter resets observed · {data.resets}. Totals cover the retained counter segments.</p>}
    {!!data.repeats && <p className="insight-note">Repeated samples ignored · {data.repeats}.</p>}
    {(['turn', 'model'] as const).map(by => {
      const groups = usageGroups(data, by)
      if (!groups.some(g => g[by] != null)) return null
      const maxima: TokenValues = {}
      for (const k of shown) maxima[k] = Math.max(1, ...groups.map(g => g.values[k] ?? 0))
      const turnOrder = Object.keys(data.turns).map(Number).sort((a, b) => a - b)
      return <section className="insight-section" key={by}>
        <h3>Usage by {by}</h3>
        <div className="insight-table" role="table" aria-label={'Usage by ' + by}>
          <div className="insight-table-head" role="row"><span role="columnheader">{by === 'turn' ? 'Turn' : 'Model'}</span>
            {shown.map(k => <span role="columnheader" key={k}>{metricLabel(k, data.source)}</span>)}</div>
          {groups.map(g => {
            const value = g[by]
            const label = value == null ? 'Unassigned' : by === 'turn' ? 'Turn ' + String(turnOrder.indexOf(Number(value)) + 1).padStart(2, '0') : String(value)
            const keys = value == null ? [] : scopeKeys(snapshot, by, value)
            return <div className="insight-table-row" role="row" key={g.key}>
              <span role="cell">{keys.length ? <button onClick={() => navigate({ keys })}>{label} ›</button> : label}</span>
              {shown.map(k => <span role="cell" className="insight-bar" key={k} title={exact(g.values[k])}>
                <i style={{ width: ((g.values[k] ?? 0) / (maxima[k] ?? 1) * 100) + '%' }}/><small>{metricLabel(k, data.source)}</small><b>{exact(g.values[k])}</b></span>)}
            </div>
          })}
        </div>
      </section>
    })}
    {data.usage.some(s => s.responseId) && <details className="insight-samples">
      <summary>Recorded model responses</summary>
      {data.usage.filter(s => s.responseId).slice(-100).reverse().map(s => <div className="insight-evidence" key={s.segment + ':' + s.responseId}>
        <strong>{s.responseId}</strong><p>{time(s.at)} · {s.model ?? 'Unassigned'}</p>
        <p>{shown.filter(k => s.values[k] != null).map(k => labels[k] + ' ' + exact(s.values[k])).join(' · ')}</p>
      </div>)}
      {data.usage.filter(s => s.responseId).length > 100 && <p className="insight-note">Showing the latest 100 responses.</p>}
    </details>}
    <p className="insight-note">Breakdowns use recorded attribution. Activity links show operations in the selected scope.</p>
  </>
}
function comparable(a: ContextSample, b: ContextSample) {
  return !!a.model && a.epoch === b.epoch && a.capacity === b.capacity && a.model === b.model
}
function ContextChart({ samples }: { samples: ContextSample[] }) {
  const runs = contextRuns(samples)
  if (!runs.length) return <p className="insight-note">Comparable context percentages are unavailable.</p>
  const start = Math.min(...samples.map(s => s.at)), end = Math.max(...samples.map(s => s.at))
  const x = (at: number) => 35 + (at - start) / Math.max(1, end - start) * 545
  const y = (p: number) => 142 - p * 1.25
  return <div className="insight-chart">
    <svg viewBox="0 0 600 170" role="img" aria-label="Context occupancy history">
      {[0, 25, 50, 75, 100].map(p => <g key={p}><text x="0" y={y(p) + 4}>{p}%</text>
        <line x1="35" x2="580" y1={y(p)} y2={y(p)}/></g>)}
      {runs.map((run, i) => <g key={i}>
        <polyline points={run.map(s => x(s.at) + ',' + y(contextPercent(s)!)).join(' ')} fill="none"/>
        {run.map((s, j) => <circle key={j} cx={x(s.at)} cy={y(contextPercent(s)!)} r="3"><title>
          {time(s.at)} · {s.model ?? 'Model unavailable'} · {contextPercent(s)!.toFixed(1)}%
        </title></circle>)}
      </g>)}
    </svg>
    <div><span>{time(start)}</span><span>{time(end)}</span></div>
  </div>
}
function compactionSamples(data: SessionInsightsData, c: Compaction) {
  const before = [...data.context].reverse().find(s => s.at < c.at && s.epoch === c.epoch && s.used != null)
  const after = data.context.find(s => s.at > c.at && s.epoch === c.epoch && s.used != null)
  const separated = before && after && data.compactions.some(other => other !== c && other.at >= before.at && other.at <= after.at)
  return { before: before && after && !separated && comparable(before, after) ? before : undefined,
    after: before && after && !separated && comparable(before, after) ? after : undefined }
}
function ContextCompaction({ data }: { data?: SessionInsightsData }) {
  const [selected, setSelected] = useState<number | null>(null)
  if (!data) return <p className="insight-empty">Context and compaction evidence is unavailable.</p>
  const latest = data.context.at(-1), percent = latest && contextPercent(latest)
  const current = latest?.epoch === data.currentEpoch
  const event = selected == null ? undefined : data.compactions[selected]
  const pair = event && compactionSamples(data, event)
  return <>
    <section className="insight-section"><h3>Latest context sample</h3>
      {latest && (latest.used != null || percent != null) ? <>
        <p>{time(latest.at)} · {latest.model ?? 'Model unavailable'} · {current ? 'Latest model' : 'Earlier model'}
          {data.source === 'claude' && ' · Reported prompt tokens'}</p>
        {percent != null && <div className="insight-occupancy"><i style={{ width: percent + '%' }}/><b>{percent.toFixed(1)}%</b></div>}
        <div className="insight-metrics">
          <div><span>Used</span><strong>{exact(latest.used)}</strong></div>
          <div><span>Remaining</span><strong>{exact(latest.used != null && latest.capacity != null && latest.used <= latest.capacity
            ? latest.capacity - latest.used : undefined)}</strong></div>
          <div><span>Capacity</span><strong>{exact(latest.capacity)}</strong></div>
        </div>
      </> : <p className="insight-note">Latest context occupancy is unavailable.</p>}
    </section>
    <section className="insight-section"><h3>Context history</h3><ContextChart samples={data.context}/>
      {!!data.context.length && <details className="insight-samples"><summary>Recorded samples · {data.context.length}</summary>
        {[...data.context].reverse().slice(0, 200).map((s, i) => <p key={i} className="insight-note">
          {time(s.at)} · {s.model ?? 'Model unavailable'} · {exact(s.used)} {data.source === 'claude' ? 'prompt tokens' : 'used'}
          {' · Capacity '}{exact(s.capacity)}{contextPercent(s) != null && ' · ' + contextPercent(s)!.toFixed(1) + '%'}
        </p>)}
        {data.context.length > 200 && <p className="insight-note">Showing the latest 200 samples.</p>}
      </details>}
    </section>
    <section className="insight-section"><h3>Recorded compactions</h3>
      {data.compactions.length ? data.compactions.map((c, i) => {
        const p = compactionSamples(data, c)
        return <button className="insight-list-row" key={c.row} aria-expanded={selected === i} onClick={() => setSelected(selected === i ? null : i)}>
          <span>{time(c.at)} · {c.kind ?? 'Type unrecorded'}</span><strong>{c.before != null && c.after != null
            ? exact(c.before) + ' → ' + exact(c.after) : p.before && p.after ? exact(p.before.used) + ' → ' + exact(p.after.used) : 'Measurements unavailable'}</strong><b>›</b>
        </button>
      }) : <p className="insight-note">No explicit compaction records found in this window.</p>}
      {event && <div className="insight-evidence"><h4>Supporting record</h4>
        <p>{event.source} · Record {event.row} · {time(event.at)}</p><p>{event.model ?? 'Model unavailable'}</p>
        {event.before != null || event.after != null ? <p>Recorded before {exact(event.before)} · after {exact(event.after)}</p>
          : pair?.before && pair.after ? <p>Comparable samples · {time(pair.before.at)} {exact(pair.before.used)} → {time(pair.after.at)} {exact(pair.after.used)}</p>
          : <p>Comparable before and after samples unavailable.</p>}
      </div>}
    </section>
  </>
}
export function SessionInsights({ snapshot, close, navigate }: {
  snapshot: InsightSnapshot; close: () => void; navigate: (target: InsightTarget, tab: InsightTab) => void
}) {
  const [tab, setTab] = useState<InsightTab>(snapshot.tab)
  return <AppendixModal className="session-insights-modal" label="Session Insights" onClose={close}>
    <header className="data-modal-header"><div><h2>Session Insights</h2>
      <p>Session · {shortSessionId(snapshot.session.id)} · {snapshot.session.provider}
        {snapshot.checkedAt != null && ' · Captured ' + time(snapshot.checkedAt)}</p>
      {snapshot.limited && <small>Retained records only</small>}</div>
      <button data-modal-focus onClick={close}>Close</button>
    </header>
    <nav className="insight-tabs" aria-label="Session insight views">{insightTabs.map(t =>
      <button key={t} aria-current={tab === t ? 'page' : undefined} onClick={() => setTab(t)}>{t}</button>)}</nav>
    <div className="data-modal-body" key={tab}>
      {tab === 'Approval & Timing' && <ApprovalTiming snapshot={snapshot} drill={filter => navigate({ filter }, tab)} inspect={event => navigate({ event }, tab)}/>}
      {tab === 'Token Usage' && <TokenUsage snapshot={snapshot} navigate={target => navigate(target, tab)}/>}
      {tab === 'Context & Compaction' && <ContextCompaction data={snapshot.session.insights}/>}
    </div>
  </AppendixModal>
}
