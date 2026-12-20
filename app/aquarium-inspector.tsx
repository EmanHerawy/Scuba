import { useLayoutEffect, useRef, useState } from 'react'
import type { AgentEvent, ApprovalEvidence } from './session'
import type { AquariumNode } from './aquarium-layout'
import { activityPreview, activityStatus, activityTitle } from './activity-presentation'
import { ActivityIcon } from './activity-icon'
import { sensitiveReasonLabels } from './access'
import { displayText, sensitiveInput } from './tool-record'

const stamp = (at?: number) => at != null && Number.isFinite(at) ? new Date(at).toLocaleString(undefined, { timeZoneName: 'short' }) : 'Unavailable'
const safe = (text?: string) => !text ? 'Unavailable' : sensitiveInput(text) ? '[Sensitive content hidden]' : displayText(text)

export function evidenceIntervals(e: ApprovalEvidence) {
  const delta = (a?: number, b?: number) => e.clock && a != null && b != null &&
    Number.isFinite(a) && Number.isFinite(b) && b >= a ? b - a : undefined
  return { check: delta(e.checkAt, e.decisionAt), wait: delta(e.waitAt, e.waitEndedAt), execution: delta(e.executionAt, e.finishedAt),
    total: delta(e.requestAt, e.finishedAt) }
}
const duration = (ms?: number) => ms == null ? 'Unavailable' : ms >= 1000 ? (ms / 1000).toFixed(3) + ' s' : ms + ' ms'

export function AquariumInspector({ event, node, onClose }: { event?: AgentEvent; node?: AquariumNode; onClose: () => void }) {
  const [tab, setTab] = useState('Overview')
  const close = useRef<HTMLButtonElement>(null)
  useLayoutEffect(() => { close.current?.focus({ preventScroll: true }) }, [])
  const evidence = event?.approvalEvidence
  const times = evidence ? evidenceIntervals(evidence) : undefined
  const input = event?.steps?.length ? event.steps.map(step => safe(step.request)).join('\n\n') : safe(event?.input)
  const title = event ? activityTitle(event) : 'Selected event'
  return <section className="aq-inspector" aria-label="Event inspector">
    <header><div><span className="aq-kicker">Inspector</span><h3>{node?.label ?? title}</h3></div>
      <button ref={close} onClick={onClose}>Close</button></header>
    {!event || !node ? <p role="status">Selected event no longer in the retained record.</p> : <>
      <p className="aq-inspector-meta">{activityStatus(event) ?? 'Message recorded'} · Recorded {stamp(event.at)}</p>
      <nav aria-label="Inspector sections" className="aq-inspector-tabs">{['Overview', 'Input', 'Output', 'Access', 'Evidence'].map(name =>
        <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>{name}</button>)}</nav>
      {tab === 'Overview' && <><dl className="aq-inspector-facts">
        <dt>Request</dt><dd>{title}</dd><dt>Decision</dt><dd>{evidence?.decision ?? 'Unknown'}</dd>
        <dt>Result</dt><dd>{node.outcome?.label ?? activityStatus(event) ?? 'Message recorded'}</dd>
        <dt>Execution</dt><dd>{event.execution ? 'Reported' : 'Unavailable'}</dd>
      </dl>{node.inferred && <p className="aq-inspector-note">{node.status}. Parent request shown below.</p>}
        <pre>{node.inferred ? node.summary : safe(event.input || event.steps?.[0]?.preview || event.title)}</pre></>}
      {tab === 'Input' && <><h4>Recorded input</h4><pre>{input}</pre></>}
      {tab === 'Output' && <><h4>Recorded output</h4><pre>{safe(event.result)}</pre>
        {event.completedAt != null && <p>Result recorded {stamp(event.completedAt)}</p>}</>}
      {tab === 'Access' && <><dl className="aq-inspector-facts">
        <dt>Decision</dt><dd>{evidence?.decision ?? 'Unknown'}</dd>
        <dt>Actor</dt><dd>{evidence?.actor ?? 'Unavailable'}</dd>
        <dt>Method</dt><dd>{evidence?.method ?? 'Unavailable'}</dd>
        <dt>Scope</dt><dd>{evidence?.scope ?? 'Unavailable'}</dd>
        <dt>Lifetime</dt><dd>{evidence?.lifetime ?? 'Unavailable'}</dd>
        {evidence?.rule && <><dt>Rule</dt><dd>{safe(evidence.rule)}</dd></>}
        <dt>Source</dt><dd>{evidence?.source ?? 'Approval history unavailable'}</dd>
      </dl>
      {!!event.access?.length && <><h4>File requests</h4><ul>{event.access.map((access, i) => <li key={i}>
        {access.operation} · {access.sensitive ? 'Sensitive name' : safe(access.target)}
        {access.inferred && ' · Inferred'}{access.sensitivityReason && ' · ' + sensitiveReasonLabels[access.sensitivityReason]}
      </li>)}</ul><p>Access and changes are unverified.</p></>}</>}
      {tab === 'Evidence' && <><h4>Source and timing</h4>
        <p>Session record · {stamp(event.at)}</p>
        {node.inferred && <p>{node.status} · Relationship inferred</p>}
        {evidence ? <>
          <dl className="aq-inspector-facts">
            {([['Request recorded', evidence.requestAt], ['Permission check started', evidence.checkAt],
              ['Decision recorded', evidence.decisionAt], ['Execution started', evidence.executionAt],
              ['Execution finished', evidence.finishedAt]] as const).map(([label, at]) =>
                at != null && <div className="aq-fact-pair" key={label}><dt>{label}</dt><dd>{stamp(at)}</dd></div>)}
            <dt>Permission check</dt><dd>{duration(times?.check)}</dd>
            {times?.wait != null && <><dt>User wait</dt><dd>{duration(times.wait)}</dd></>}
            <dt>Execution</dt><dd>{duration(times?.execution)}</dd>
            <dt>Total</dt><dd>{duration(times?.total)}</dd>
          </dl>
          <p>Source · {evidence.source ?? 'Unavailable'}</p>
        </> : <><p>Approval history unavailable.</p>
          {event.completedAt != null && event.completedAt >= event.at &&
            <p>Request to result · {duration(event.completedAt - event.at)}</p>}</>}
        <p>Recorded outcomes and permission decisions are separate.</p>
      </>}
    </>}
  </section>
}

export function AquariumActivity({ events, selectedKey, onSelect, onAll, allOpen }: {
  events: AgentEvent[]; selectedKey?: number; onSelect: (event: AgentEvent, button: HTMLButtonElement) => void; onAll: () => void; allOpen?: boolean
}) {
  const selected = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const row = selected.current, box = list.current
    if (!row || !box) return
    if (row.offsetTop < box.scrollTop) box.scrollTop = row.offsetTop
    else if (row.offsetTop + row.offsetHeight > box.scrollTop + box.clientHeight)
      box.scrollTop = row.offsetTop + row.offsetHeight - box.clientHeight
  }, [selectedKey])
  const ordered = [...events].sort((a, b) => a.at - b.at || a.key - b.key)
  const tail = ordered.slice(-12)
  const picked = ordered.find(event => event.key === selectedKey)
  const visible = picked && !tail.includes(picked) ? [...tail.slice(0, -1), picked].sort((a,b) => a.at - b.at || a.key - b.key) : tail
  const approval = visible.some(event => event.approvalEvidence)
  const timing = visible.some(event => event.completedAt != null)
  return <section className="aq-activity" aria-label="Session activity">
    <header><h3>Activity</h3><button onClick={onAll}>{allOpen ? 'Close full activity' : 'View all activity'}</button></header>
    <div className="aq-activity-list" ref={list}>
      {visible.map(event => <button key={event.key} ref={event.key === selectedKey ? selected : undefined}
        className={'aq-activity-row' + (event.key === selectedKey ? ' selected' : '')}
        aria-pressed={event.key === selectedKey} onClick={e => onSelect(event, e.currentTarget)}>
        <time>{new Date(event.at).toLocaleTimeString()}</time><strong>{activityTitle(event)}
          <small>{safe(activityPreview(event))}</small></strong>
        {approval && <span>{event.approvalEvidence?.decision ?? 'Unknown'}</span>}
        {timing && <span>{event.completedAt != null && event.completedAt >= event.at ? duration(event.completedAt - event.at) : '—'}</span>}
        <span>{activityStatus(event) ?? 'Message recorded'}</span><span aria-hidden="true">›</span>
      </button>)}
      {!visible.length && <p>No recorded activity.</p>}
    </div>
    {!approval && <p className="aq-inspector-note">Approval history unavailable.</p>}
  </section>
}
