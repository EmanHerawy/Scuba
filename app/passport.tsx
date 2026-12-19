import './passport.css'
import agentPortrait from './art/agent-portrait.png?no-inline'
import type { Session } from './session'
import { ActivityTimeline } from './activity-timeline'
import type { ContainerSecurity, PassportMetadata } from './passport-data'
const unavailable = 'Unavailable'
const date = (at?: number | null) => at == null || !Number.isFinite(at) ? unavailable : new Date(at).toLocaleString()
const flag = (value?: boolean | null) => value == null ? unavailable : value ? 'Enabled' : 'Disabled'

function FishPortrait() {
  return <img className="passport-portrait" src={agentPortrait} alt="" width={294} height={294} draggable={false} />
}

export function AgentPassport({ overview, sessions, passport, loading, error }: {
  overview?: ContainerSecurity; sessions: Session[]; passport?: PassportMetadata; loading: boolean; error: string
}) {
  const names = { codex: 'Codex CLI', claude: 'Claude Code', kimi: 'Kimi Code' }
  const session = sessions.length === 1 ? sessions[0] : undefined
  const agent = session?.provider ?? (passport?.agent ? names[passport.agent] : undefined)
  const messages: Record<string, string> = {
    no_session: 'No session files were found in this container profile.',
    not_running: 'The container is stopped or paused.',
    unsupported: 'A session reader is unavailable for this agent.',
    discovery_unavailable: 'Docker could not list the session files.',
    read_unavailable: 'Docker found a session but could not read it.'
  }
  const empty = loading ? 'Discovering the container session…' : passport?.parseError
    ? 'The discovered session format could not be read.'
    : messages[passport?.session_status ?? ''] || 'No activity records are available.'
  const mount = overview?.workspace_mounted === false ? 'No /workspace mount'
    : overview?.workspace_mounted && overview.workspace_writable != null
      ? overview.workspace_writable ? 'Read / write mount' : 'Read-only mount' : unavailable
  const summary = session?.summary
  return <div className="passport-layout">
    <section className="passport-panel passport-profile" aria-labelledby="passport-title">
      <div className="passport-section-heading"><span className="passport-eyebrow">Container profile</span><h2 id="passport-title">Agent Passport</h2></div>
      <div className="passport-identity"><FishPortrait/><div>
        <h3 className="passport-name">{agent ?? (loading ? 'Detecting agent…' : 'Unknown agent')}</h3>
        <p className="passport-source">{session ? 'Profile session record' : passport?.identity_source || 'Identity unavailable'}</p>
        {session?.version && <span className="passport-version">v{session.version}</span>}
      </div></div>
      <h3 className="passport-subheading">Agent settings</h3>
      <dl className="passport-facts">
        <dt>Version</dt><dd>{session?.version || unavailable}</dd>
        <dt>Model</dt><dd>{session?.model || unavailable}</dd>
        <dt>{session?.provider === 'Claude Code' ? 'Permission mode' : 'Approval policy'}</dt><dd>{session?.mode || session?.approvalPolicy || unavailable}</dd>
        {session?.sandbox && <><dt>Sandbox</dt><dd>{session.sandbox}</dd></>}
        {session?.agentNetwork && <><dt>Agent network</dt><dd>{session.agentNetwork}</dd></>}
        <dt>Workspace mount</dt><dd>{mount}</dd>
        <dt>Session</dt><dd>{session ? session.id.slice(0, 8) : unavailable}</dd>
      </dl>
      {session?.cwd && <p className="passport-path"><span>Recorded working directory</span><code>{session.cwd}</code></p>}
      <h3 className="passport-subheading">Recorded activity</h3>
      {summary ? <div className="passport-stats">
        {([['Tool requests', summary.requests], ['Results recorded', summary.results],
          ['Reported errors', summary.errors], ['Unknown outcomes', summary.unknown]] as const).map(([label, count]) =>
          <div key={label}><strong>{count.toLocaleString()}</strong><span>{label}</span></div>)}
      </div> : <p className="passport-muted">Activity counts are unavailable.</p>}
      {summary && <p className="passport-muted">Counts cover the parsed profile record. Results may have unknown outcomes.</p>}
      <details className="passport-security">
        <summary>Container permissions</summary>
        <dl className="passport-facts">
          <dt>Runtime user</dt><dd>{overview?.runtime_user || unavailable}</dd>
          <dt>Privileged</dt><dd>{flag(overview?.privileged)}</dd>
          <dt>Read-only root</dt><dd>{flag(overview?.readonly_root)}</dd>
          <dt>No new privileges</dt><dd>{flag(overview?.no_new_privileges)}</dd>
          <dt>Drop all capabilities</dt><dd>{flag(overview?.drop_all_capabilities)}</dd>
          <dt>Network mode</dt><dd>{overview?.network_mode || unavailable}</dd>
        </dl>
        <p className="passport-muted">Docker boundaries and recorded agent settings can differ.</p>
      </details>
      {!!session?.approvalDetails?.length && <details className="passport-security">
        <summary>Agent approval options</summary><ul>{session.approvalDetails.map(detail => <li key={detail}>{detail}</li>)}</ul>
      </details>}
    </section>
    <section className="passport-panel passport-activity" aria-labelledby="activity-title">
      <div className="passport-section-heading"><span className="passport-eyebrow">Session records</span><h2 id="activity-title">Activity evidence</h2></div>
      <div className="passport-source-line" role="status">
        <span className={'passport-live-dot' + (error || !session ? ' inactive' : '')}/>
        <div><strong>{error ? 'Refresh failed' : loading ? 'Discovering session' : session ? 'Latest profile session' : 'Session unavailable'}</strong>
        <small>{error || (passport?.session_modified_ms != null ? 'File updated ' + date(passport.session_modified_ms) + ' · Run association unverified'
          : 'Discovery runs automatically while this profile is open.')}</small></div>
      </div>
      {passport?.session_during_run === false && <p className="passport-warning">This file predates the current container run. Its activity may belong to an earlier run.</p>}
      <div className="passport-findings">
        <div><span>Identified sensitive requests</span><strong>{summary ? summary.sensitive.toLocaleString() : '—'}</strong></div>
        <div><span>Identified change requests</span><strong>{summary ? summary.changes.toLocaleString() : '—'}</strong></div>
      </div>
      <ActivityTimeline key={session?.id ?? 'no-session'} sessions={sessions}/>
      <div className="passport-coverage">
        <strong>Coverage</strong>
        <p>Scuba reads the latest session file in the container profile. A shared profile can contain records from another run. File requests can be inferred from submitted code. Indirect access and approval decisions may be missing.</p>
        {(passport?.session_limited || session?.limited) && <p>Some records were omitted. Counts cover the parsed window.</p>}
        {passport?.session_count != null && passport.session_count > 1 && <p>{passport.session_count} session files were found. Only the latest is shown.</p>}
        {passport?.configured_image && <p>Configured image · <code>{passport.configured_image}</code></p>}
      </div>
    </section>
  </div>
}
