import './passport.css'
import agentPortrait from './art/agent-portrait.png?no-inline'
import type { Session } from './session'
import { ActivityTimeline } from './activity-timeline'
import type { ContainerSecurity, PassportMetadata } from './passport-data'
import { accessBoundaryNote, approvalPrompt } from './passport-presentation'
import { SessionGroups, shortSessionId } from './session-groups'
import type { SessionGroupProps } from './session-groups'

const unavailable = 'Unavailable'
const date = (at?: number | null) => at == null || !Number.isFinite(at) ? unavailable
  : new Date(at).toLocaleString(undefined, { timeZoneName: 'short' })
const flag = (value?: boolean | null) => value == null ? unavailable : value ? 'Enabled' : 'Disabled'

export function AgentPassport({ overview, session, passport, loading, error, containerState, containerStarted, image, containerStale, removed, metadataAt, sessionCheckedAt, sessionControls }: {
  overview?: ContainerSecurity; session?: Session; passport?: PassportMetadata; loading: boolean; error: string
  containerState?: string | null; containerStarted?: string | null; image: string; containerStale: boolean; removed: boolean; metadataAt?: number; sessionCheckedAt?: number
  sessionControls: SessionGroupProps
}) {
  const names = { codex: 'Codex CLI', claude: 'Claude Code', kimi: 'Kimi Code' }
  const agent = session?.provider ?? (passport?.agent ? names[passport.agent] : undefined)
  const messages: Record<string, string> = {
    no_session: 'No session files were found in this container profile.',
    not_running: 'The container is stopped or paused.',
    unsupported: 'A session reader is unavailable for this agent.',
    discovery_unavailable: 'Docker could not list the session files.',
    read_unavailable: 'Docker found a session but could not read it.',
    selection_missing: 'The selected session file is unavailable.'
  }
  const empty = loading ? 'Discovering the container session…' : passport?.parseError
    ? 'The discovered session format could not be read.'
    : messages[passport?.session_status ?? ''] || 'No activity records are available.'
  const mount = overview?.workspace_mounted === false ? 'No /workspace mount'
    : overview?.workspace_mounted && overview.workspace_writable != null
      ? overview.workspace_writable ? 'Read / write' : 'Read only' : unavailable
  const summary = session?.summary
  const state = removed ? 'Removed' : containerState ? (containerStale ? 'Last known · ' : '') + containerState : unavailable

  return <div className="passport-layout">
    <section className="passport-panel passport-profile" aria-labelledby="passport-title">
      <div className="passport-overview-heading">
        <div className="passport-section-heading"><span className="passport-eyebrow">Container &amp; agent</span><h2 id="passport-title">Overview</h2></div>
        <div className="passport-container-status"><span className={'passport-state-dot' + (containerState === 'running' && !containerStale && !removed ? ' running' : '')}/>
          <span>Container · {state}</span></div>
      </div>
      <div className="passport-overview-grid">
        <div className="passport-identity">
          <img className="passport-portrait" src={agentPortrait} alt="" width={294} height={294} draggable={false}/>
          <div><h3 className="passport-name">{agent ?? (loading ? 'Detecting agent…' : 'Unknown agent')}</h3>
            <p className="passport-source">{session ? 'Selected profile session' : passport?.identity_source || 'Identity unavailable'}</p>
            {session?.version && <span className="passport-version">v{session.version}</span>}</div>
        </div>
        <div className="passport-fact-group"><h3>{session?.provider === 'Codex CLI' ? 'Codex settings' : 'Agent settings'}</h3>
          <p className="passport-group-source">Recorded in the profile session</p>
          <dl className="passport-facts">
            <dt>Last recorded model</dt><dd>{session?.model || unavailable}</dd>
            <dt>{session?.provider === 'Claude Code' ? 'Permission mode' : 'Approval policy'}</dt><dd>{session?.mode || session?.approvalPolicy || unavailable}</dd>
            {session?.sandbox && <><dt>Command sandbox</dt><dd>{session.sandbox}</dd></>}
            {session?.agentNetwork && <><dt>Agent network policy</dt><dd>{session.agentNetwork}</dd></>}
            <dt>Session ID</dt><dd title={session?.id}>{session ? shortSessionId(session.id) : unavailable}</dd>
          </dl>
          {session?.approvalPolicy === 'granular' && <p className="passport-muted">Prompt behavior is set separately for each category.</p>}
          {!!session?.approvalDetails?.length && <details className="passport-security">
            <summary>Approval prompt settings</summary>
            <p className="passport-muted">These settings control which prompts may appear. They do not show past approvals.</p>
            <dl className="passport-prompts">{session.approvalDetails.map(detail => {
              const prompt = approvalPrompt(detail)
              return <div key={detail}><dt>{prompt?.label ?? detail}</dt>
                {prompt && <dd>{prompt.mayPrompt ? 'Prompts may appear' : 'Prompts automatically rejected'}</dd>}</div>
            })}</dl>
          </details>}
        </div>
        <div className="passport-fact-group"><h3>Docker settings</h3>
          <p className="passport-group-source">Container and mount configuration</p>
          <dl className="passport-facts">
            <dt>Workspace mount</dt><dd>{mount}</dd>
            <dt>Docker network mode</dt><dd>{overview?.network_mode || unavailable}</dd>
            <dt>Configured user</dt><dd>{overview?.runtime_user || unavailable}</dd>
            <dt>Container started</dt><dd>{containerStarted ? date(Date.parse(containerStarted)) : unavailable}</dd>
          </dl>
          <details className="passport-security"><summary>Container details and permissions</summary>
            <dl className="passport-facts">
              <dt>Image</dt><dd>{image || unavailable}</dd>
              <dt>Privileged mode</dt><dd>{flag(overview?.privileged)}</dd>
              <dt>Read-only root</dt><dd>{flag(overview?.readonly_root)}</dd>
              <dt>Block new privileges</dt><dd>{flag(overview?.no_new_privileges)}</dd>
              <dt>Drop all capabilities</dt><dd>{flag(overview?.drop_all_capabilities)}</dd>
            </dl>
            <p className="passport-muted">These are Docker settings. Additional capabilities or other restrictions may apply.</p>
          </details>
          <p className="passport-boundary">{accessBoundaryNote(session?.sandbox, overview?.workspace_mounted, overview?.workspace_writable)}</p>
          <p className="passport-group-source">{metadataAt != null
            ? 'Docker checked ' + date(metadataAt) + (containerStale ? ' · last known' : '')
            : 'Waiting for Docker check'}</p>
        </div>
      </div>
      <div className="passport-overview-details">
        {session?.cwd && <details className="passport-security"><summary>Recorded working directory</summary><code>{session.cwd}</code></details>}
        {summary && <details className="passport-security"><summary>Parsed session totals</summary>
          <dl className="passport-facts">{([
            ['Tool requests', summary.requests], ['Results recorded', summary.results], ['Reported errors', summary.errors],
            ['Unknown outcomes', summary.unknown], ['Sensitive file requests', summary.sensitive], ['File change requests', summary.changes]
          ] as const).map(([label, count]) => <div className="passport-total-row" key={label}><dt>{label}</dt><dd>{count.toLocaleString()}</dd></div>)}</dl>
          <p className="passport-muted">Counts can overlap. A recorded result may have an unknown outcome. File counts describe recognized requests. They do not prove access or changes.</p>
          <p className="passport-muted">Totals cover the parsed window and may include records outside the recent list.</p>
        </details>}
      </div>
    </section>
    <section className="passport-panel passport-activity" aria-labelledby="activity-title">
      <div className="passport-activity-heading">
        <div className="passport-section-heading"><span className="passport-eyebrow">Session records</span><h2 id="activity-title">Activity by session</h2></div>
        <div className="passport-source-line" role="status">
          <span className={'passport-live-dot' + (error || !session ? ' inactive' : '')}/>
          <div><strong>{error ? 'Refresh failed' : loading ? 'Loading session' : session ? 'Selected session' : 'Session unavailable'}</strong>
            <small>{error || 'Profile sessions are discovered automatically.'}</small></div>
        </div>
      </div>
      {sessionCheckedAt != null && <p className="passport-group-source">Session source checked {date(sessionCheckedAt)}{error ? ' · last successful check' : ''}</p>}
      {sessionControls.files.find(file => file.key === sessionControls.activeKey)?.during_run === false &&
        <p className="passport-warning">This file predates the current container run. Its activity may belong to an earlier run.</p>}
      {(sessionControls.files.length > 0 || sessionControls.selection) ? <SessionGroups {...sessionControls}>
        {session ? <ActivityTimeline key={session.id} session={session} variant="overview"/>
          : <p className="passport-empty">{loading ? 'Loading selected session…' : empty}</p>}
      </SessionGroups> : <p className="passport-empty">{empty}</p>}
      <div className="passport-coverage">
        <strong>Coverage</strong>
        <p>Each group shows one profile session file. A shared profile can contain records from another run. File requests can be inferred from submitted code. Indirect access and approval decisions may be missing.</p>
        {(passport?.session_limited || session?.limited) && <p>Some records were omitted. Counts cover the parsed window.</p>}
        {passport?.configured_image && <p>Configured image · <code>{passport.configured_image}</code></p>}
      </div>
    </section>
  </div>
}
