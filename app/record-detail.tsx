import type { AgentEvent } from './session'
import { toolEvent } from './activity-filters'
import { activityStatus } from './activity-presentation'
import './record-detail.css'

const stamp = (at: number) => new Date(at).toLocaleString()
export function RecordDetail({ event }: { event: AgentEvent }) {
  if (!toolEvent(event)) return <div className="timeline-detail">
    <div className="timeline-detail-title">Message</div><pre>{event.input || 'Message text unavailable.'}</pre>
  </div>
  if (event.search) return <div className="timeline-detail timeline-search-detail">
    <p className="timeline-note">Tool discovery lists definitions. It does not establish that any returned tool ran.</p>
    {event.search.reportedByCode && <p className="timeline-note">The submitted code printed this result. The search invocation is unverified.</p>}
    {event.search.execution && <p className="timeline-note">Search execution · {event.search.execution}</p>}
    {!event.search.standalone && <details className="timeline-part" open><summary>Search request</summary>
      <pre>{(event.search.reportedByCode ? event.steps?.[0]?.request : event.input) || 'Search arguments unavailable.'}</pre></details>}
    {event.search.standalone && <p className="timeline-note">No matching request ID was recorded for these results.</p>}
    {event.search.definitions !== undefined && <div className="timeline-search-results">
      <strong>{event.search.definitions.toLocaleString()} returned entries</strong>
      {event.search.names?.length ? <ul>{event.search.names.map((name, index) => <li key={index}>{name}</li>)}</ul>
        : <p className="timeline-note">No tool names are available to display.</p>}
      {event.search.namesLimited && <p className="timeline-note">Some names were withheld or exceeded the display limit.</p>}
    </div>}
    <p className="timeline-note">{activityStatus(event)}{event.completedAt != null && ' · ' + stamp(event.completedAt)}</p>
  </div>
  return <div className="timeline-detail">
    {event.fileChangeStatus && <div className="timeline-mcp-evidence">
      <strong>File change record</strong>
      <p className="timeline-note">{activityStatus(event)}. The session reports this change. Current file state and authorship are unverified.</p>
      <ul>{event.fileTargets?.filter(target => target.evidence === 'File change record').map(target =>
        <li key={target.id + ':' + target.operation}>{target.operation} · {target.path ?? target.label}</li>)}</ul>
    </div>}
    {event.mcp && <div className="timeline-mcp-evidence">
      <strong>MCP runtime record</strong>
      <p className="timeline-note">Server · {event.mcp.server} · Tool · {event.mcp.tool}
        {event.mcp.durationMs !== undefined && <> · Reported duration {event.mcp.durationMs.toLocaleString()} ms</>}</p>
      <p className="timeline-note">Status · {activityStatus(event)}. This status comes from the session record.</p>
    </div>}
    {event.codeMode && <p className="timeline-note">Literal tool requests were identified in submitted code. Conditional or dynamic calls may be missing, and execution is not guaranteed.</p>}
    {!!event.access?.length && <p className="timeline-note">File operations shown here are requests. Actual access or changes require independent evidence.</p>}
    {event.steps?.length ? <div className="timeline-steps">{event.steps.map((step, index) =>
      <details key={index} className="timeline-part" open={event.steps?.length === 1}>
        <summary>{step.label} <span>{step.name}{step.inferred ? ' · Possible script request' : ''}</span></summary>
        {step.request ? <pre>{step.request}</pre> : <p className="timeline-note">Arguments were not available as literal data.</p>}
      </details>)}</div> : !event.fileChangeStatus && <p className="timeline-note">Tool arguments are unavailable.</p>}
    {!event.fileChangeStatus && <details className="timeline-part" open>
      <summary>{event.codeMode ? 'Returned code output' : 'Returned output'}
        {event.reportedByCode && <span>Exit {event.exit} reported in code output</span>}</summary>
      {event.result !== undefined ? <pre>{event.result}</pre> : <p className="timeline-note">No matching result was recorded.</p>}
    </details>}
    <p className="timeline-note">
      {event.completedAt != null && <>{event.mcp ? 'MCP status recorded' : 'Result recorded'} {stamp(event.completedAt)}. </>}
      {event.codeMode && !event.reportedByCode && 'The code output does not establish an individual tool outcome. '}
      Some content is hidden by name and text rules. Other private data may remain.
    </p>
  </div>
}
