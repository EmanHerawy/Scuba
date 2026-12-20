import { useEffect, useMemo, useRef } from 'react'
import { displayText, sensitiveInput } from './tool-record'
import { decisionOf, formatDuration, responseSamples, summarizeActivity } from './session-activity-data'
import type { ActivityEvent, Decision, Metric } from './session-activity-data'
import './activity-summary.css'

type Drill = { decision?: Decision; metric?: Metric; paired?: boolean }
const labelOf = (decision: Decision) => decision === 'Prior grant' ? 'Previous grant' : decision
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)

export function ActivitySummary({ snapshot, close, drill, inspect }: {
  snapshot: { events: ActivityEvent[]; checkedAt?: number; limited: boolean }
  close: () => void; drill: (filter: Drill) => void; inspect: (e: ActivityEvent) => void
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const summary = useMemo(() => summarizeActivity(snapshot.events), [snapshot])
  useEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => { if (dialog?.open) dialog.close() }
  }, [])
  const prompt = snapshot.events.find(e => e.kind === 'User request')?.input
  const cleanTitle = prompt && !sensitiveInput(prompt) ? displayText(prompt, 80).replace(/\s+/g, ' ').trim() : ''
  const title = cleanTitle && !cleanTitle.includes('[Redacted line]') && !cleanTitle.includes('[redacted]')
    ? cleanTitle : 'Session activity'
  const user = summary.operations.filter(e => decisionOf(e).startsWith('User · ')).length
  const denied = summary.decisions.get('Denied')?.length ?? 0
  const pending = summary.decisions.get('Pending')?.length ?? 0
  const decisions = [...summary.decisions.entries()].sort((a, b) => b[1].length - a[1].length || labelOf(a[0]).localeCompare(labelOf(b[0])))
  const largest = Math.max(1, ...decisions.map(([, events]) => events.length))
  const check = sum(summary.paired.map(x => x.times.check!))
  const execution = sum(summary.paired.map(x => x.times.execution!))
  const timeTotal = check + execution
  const prompts = summary.operations.flatMap(event => responseSamples(event).map(ms => ({ event, ms })))
  const longestWait = [...prompts].sort((a, b) => b.ms - a.ms)[0]
  const longestExecution = summary.measured.filter(x => x.times.execution != null)
    .sort((a, b) => b.times.execution! - a.times.execution!)[0]
  const totalMeasured = summary.counts.total
  const otherTimed = summary.measured.filter(x => x.times.check != null || x.times.execution != null).length
  const coverage = summary.paired.length || totalMeasured || otherTimed
  const timeRow = (key: 'check' | 'execution' | 'total', label: string, ms: number, paired = false) =>
    <button className={'as-time-label ' + key} onClick={() => drill({ metric: key, ...(paired ? { paired: true } : {}) })}>
      <i aria-hidden="true"/><span>{label}</span><strong>{formatDuration(ms)}</strong><b aria-hidden="true">›</b>
    </button>
  return <dialog ref={ref} className="sa-approval-dialog" aria-labelledby="as-title"
    onCancel={e => { e.preventDefault(); close() }} onClick={e => { if (e.target === e.currentTarget) close() }}>
    <header className="as-header">
      <div><h2 id="as-title">Approval &amp; Timing</h2><p dir="auto">{title}</p></div>
      <button className="as-close" aria-label="Close approval and timing" onClick={close} autoFocus>✕</button>
    </header>
    <div className="as-body">
      <div className="as-totals">
        <span><strong>{summary.operations.length}</strong> Operations</span>
        {summary.hasApproval && <>
          <span><strong>{user}</strong> User approvals</span>
          <span><strong>{denied}</strong> Denied</span>
          <span><strong>{pending}</strong> Pending</span>
        </>}
      </div>
      <section className="as-section">
        <h3>Time breakdown</h3>
        {summary.paired.length ? <>
          <div className="as-stacked" aria-label="Permission check and execution time">
            <span className="check" style={{ width: (timeTotal ? check / timeTotal * 100 : 0) + '%' }}/>
            <span className="execution" style={{ width: (timeTotal ? execution / timeTotal * 100 : 0) + '%' }}/>
          </div>
          <div className="as-time-labels">
            {timeRow('check', 'Permission checks', check, true)}
            {timeRow('execution', 'Execution', execution, true)}
          </div>
        </> : totalMeasured ? <div className="as-time-labels">
          {timeRow('total', 'Request to result', sum(summary.measured.flatMap(x => x.times.total == null ? [] : [x.times.total])))}
        </div> : <p className="as-muted">Timing breakdown unavailable.</p>}
        {!summary.paired.length && (['check', 'execution'] as const).map(key => {
          const measured = summary.measured.flatMap(x => x.times[key] == null ? [] : [x.times[key]])
          return measured.length ? <div className="as-time-labels" key={key}>{timeRow(key, key === 'check' ? 'Permission checks' : 'Execution', sum(measured))}</div> : null
        })}
      </section>
      <section className="as-section">
        <h3>Approval breakdown</h3>
        {summary.hasApproval ? <div className="as-decisions">{decisions.map(([decision, events]) =>
          <button className="as-decision" key={decision} onClick={() => drill({ decision })}>
            <span>{labelOf(decision)}</span>
            <span className="as-track" aria-hidden="true"><i style={{ width: (events.length / largest * 100) + '%' }}/></span>
            <strong>{events.length}</strong><b aria-hidden="true">›</b>
          </button>)}</div> : <p className="as-muted">Approval history unavailable. Recorded settings do not establish past decisions.</p>}
      </section>
      <section className="as-section as-footer">
        {(prompts.length > 0 || longestExecution) ? <div className="as-stats">
          <div><span>Avg. response</span>{prompts.length
            ? <button onClick={() => drill({ metric: 'response' })}>{formatDuration(sum(prompts.map(p => p.ms)) / prompts.length)}</button>
            : <strong>Unavailable</strong>}</div>
          <div><span>Longest wait</span>{longestWait
            ? <button onClick={() => inspect(longestWait.event)}>{formatDuration(longestWait.ms)} <b aria-hidden="true">↗</b></button>
            : <strong>Unavailable</strong>}</div>
          <div><span>Longest execution</span>{longestExecution
            ? <button onClick={() => inspect(longestExecution.event)}>{formatDuration(longestExecution.times.execution!)} <b aria-hidden="true">↗</b></button>
            : <strong>Unavailable</strong>}</div>
        </div> : <p className="as-muted">User response and execution timing unavailable.</p>}
        <p className="as-muted">{coverage ? 'Timing coverage · ' + coverage + ' of ' + summary.operations.length + ' operations'
          + (summary.paired.length ? ' with check and execution' : totalMeasured ? ' with request to result' : ' with timing data') : 'Timing coverage unavailable'}
          {snapshot.limited && ' · Retained records only'}
          {snapshot.checkedAt != null && ' · Checked ' + new Date(snapshot.checkedAt).toLocaleTimeString()}</p>
        <p className="as-muted">Times are summed across operations. Concurrent work can overlap.</p>
      </section>
    </div>
  </dialog>
}
