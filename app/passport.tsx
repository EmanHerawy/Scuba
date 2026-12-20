import { useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import agentPortrait from './art/agent-portrait.png?no-inline'
import type { Candidate, ContainerSecurity, PassportMetadata, SettingSection } from './passport-data'
import { harnessName } from './passport-data'
import type { SessionGroupProps } from './session-groups'
import { shortSessionId } from './session-groups'
import { groupSessionFiles } from './session-index'
import './passport.css'
import './data-dialog.css'

const unavailable = 'Unavailable'
const date = (at?: number | null) => at == null || !Number.isFinite(at) ? unavailable : new Date(at).toLocaleString()
const relative = (at: number) => {
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000))
  return seconds < 60 ? seconds + 's ago' : seconds < 3600 ? Math.floor(seconds / 60) + ' min ago'
    : seconds < 86400 ? Math.floor(seconds / 3600) + 'h ago' : new Date(at).toLocaleDateString()
}

function PassportDialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const heading = useRef<HTMLHeadingElement>(null)
  useLayoutEffect(() => {
    const element = dialog.current
    const previous = document.activeElement as HTMLElement | null
    element?.showModal()
    heading.current?.focus()
    return () => { element?.close(); if (previous?.isConnected) previous.focus({ preventScroll: true }) }
  }, [])
  useLayoutEffect(() => { dialog.current?.scrollTo(0, 0); heading.current?.focus() }, [title])
  return <dialog className="passport-dialog data-dialog" ref={dialog} aria-labelledby="passport-dialog-title"
    onCancel={event => { event.preventDefault(); onClose() }}
    onClick={event => { if (event.target === event.currentTarget) onClose() }}>
    <div className="passport-dialog-inner">
      <div className="passport-dialog-heading"><div><span className="passport-eyebrow">Agent Passport</span>
        <h2 ref={heading} tabIndex={-1} id="passport-dialog-title">{title}</h2></div>
        <button onClick={onClose}>Close</button></div>
      {children}
    </div>
  </dialog>
}

function sectionValue(section: SettingSection) {
  if (section.status === 'unset') return 'Unset'
  if (section.status === 'unavailable') return 'Unavailable'
  if (section.status === 'unsupported') return section.key === 'rules' ? 'Unsupported format' : 'Unsupported'
  if (section.status === 'stale') return 'Stale · ' + (section.value ?? section.items.length + ' found')
  if (section.status === 'partial') return 'Partial · ' + section.items.length + ' found'
  return section.value ?? section.items.length + (section.items.length === 1 ? ' entry' : ' entries')
}

function SettingCard({ title, sections, onOpen }: { title: string; sections: SettingSection[]; onOpen: (key: string) => void }) {
  return <section className="passport-panel passport-setting-card">
    <h2>{title}</h2>
    <div className="passport-setting-rows">{sections.map(section =>
      <button key={section.key} onClick={event => { event.currentTarget.focus({ preventScroll: true }); onOpen(section.key) }}>
        <span>{section.label}</span><strong>{sectionValue(section)}</strong><span aria-hidden="true">›</span>
      </button>)}</div>
  </section>
}

function SettingsDetails({ section, all, candidate, checkedAt, onOpen }: {
  section?: SettingSection; all: SettingSection[]; candidate?: Candidate; checkedAt?: number; onOpen: (key: string) => void
}) {
  if (!section) return <>
    <p>{harnessName(candidate?.agent)} · User settings · Across projects</p>
    <p className="passport-muted">Sources checked {date(checkedAt)}. Each source describes the selected user layer.</p>
    <div className="passport-setting-rows passport-dialog-sources">{all.map(row =>
      <button key={row.key} onClick={() => onOpen(row.key)}>
        <span>{row.label}</span><strong>{sectionValue(row)}</strong><span aria-hidden="true">›</span>
      </button>)}</div>
    {!all.length && <p>Profile sources are unavailable.</p>}
  </>
  return <>
    <p>{harnessName(candidate?.agent)} · User settings · Across projects</p>
    <div className="passport-dialog-summary"><dl className="passport-source-box passport-dialog-facts">
      <div><dt>Source</dt><dd><code>{section.source}</code></dd></div>
      <div><dt>Field</dt><dd>{section.field}</dd></div>
      <div><dt>Checked</dt><dd>{date(section.checked_at ?? checkedAt)}{section.status === 'stale' && ' · Last successful check'}</dd></div>
    </dl><div className="passport-value-card"><span>{section.value ? 'Recorded value' : 'Source status'}</span>
      <strong>{sectionValue(section)}</strong></div></div>
    {section.note && <p className="passport-muted">{section.note}</p>}
    {section.items.length > 0 && <ul className="passport-detail-list">{section.items.map((item, index) =>
      <li key={index}><small>{item.kind}</small><strong><code>{item.name}</code></strong>
        {item.description && <span>{item.description}</span>}<span>{item.state}</span>
        {item.source !== section.source && <small>{item.source} · {item.field}</small>}</li>)}</ul>}
    {section.status === 'ready' && !section.value && !section.items.length && <p>No entries in the checked user source.</p>}
    {['allow', 'ask', 'deny'].includes(section.key) && <p className="passport-muted">
      Claude matches deny rules before ask rules, then allow rules. Project and managed policies can also restrict a session.
    </p>}
    {section.key === 'rules' && <p className="passport-muted">Command prefixes apply outside the sandbox and can match further arguments.</p>}
    <p className="passport-muted">Saved user settings can differ from a session’s recorded settings. These values do not establish an approval or execution.</p>
    <button onClick={() => onOpen('sources')}>All sources</button>
  </>
}

function SessionsTable({ files, selection, onSelect, onDive, started }: SessionGroupProps & {
  onDive: (key: string) => void; started?: string | null
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [sources, setSources] = useState<Record<string, string>>(() => {
    const group = groupSessionFiles(files).find(g => g.files.some(f => f.key === selection))
    return group && selection ? { [group.identity]: selection } : {}
  })
  const groups = groupSessionFiles(files)
  const term = query.trim().toLowerCase()
  const shown = groups.filter(group => {
    const file = group.files.find(f => f.key === sources[group.identity]) ?? group.files[0]
    return (!term || [file.title, file.session_id, file.workspace, file.key].some(v => v?.toLowerCase().includes(term)))
      && (filter === 'all' || (started && (filter === 'current' ? file.during_run : !file.during_run)))
  })
  function source(identity: string, key: string) {
    setSources(old => ({ ...old, [identity]: key }))
  }
  return <section className="passport-sessions" aria-labelledby="passport-sessions-title">
    <div className="passport-sessions-heading"><h2 id="passport-sessions-title">Sessions <span>({groups.length})</span></h2>
      <div className="passport-session-controls">
        <label><span className="passport-sr">Search sessions</span><input type="search" placeholder="Search sessions" value={query} onChange={e => setQuery(e.target.value)}/></label>
        <label><span className="passport-sr">Filter sessions</span><select value={filter} onChange={e => setFilter(e.target.value)}>
          <option value="all">All sessions</option>
          {started && <><option value="current">Files changed this run</option><option value="previous">Predates run</option></>}
        </select></label>
      </div>
    </div>
    {shown.length > 0 ? <table className="passport-session-table">
      <thead><tr><th>Session / ID</th><th>Workspace</th><th>Last file change</th><th>Action</th></tr></thead>
      <tbody>{shown.map(group => {
        const missingSource = Boolean(sources[group.identity] && !group.files.some(f => f.key === sources[group.identity]))
        const file = group.files.find(f => f.key === sources[group.identity]) ?? group.files[0]
        return <tr key={group.identity}>
          <td><strong>{file.title || (file.session_id ? 'Session ' + shortSessionId(file.session_id) : 'Session file ' + file.key.slice(0, 8))}</strong>
            {file.title && file.session_id && <small>{shortSessionId(file.session_id)}</small>}
            {(group.files.length > 1 || missingSource) && <label className="passport-source-picker">Source
              <select aria-label={'Source for ' + (file.session_id || file.key)} value={missingSource ? sources[group.identity] : file.key}
                onChange={e => source(group.identity, e.target.value)}>
                {missingSource && <option value={sources[group.identity]}>Unavailable source</option>}
                {group.files.map((f, i) => <option value={f.key} key={f.key}>{i === 0 ? 'Latest file' : 'Other file'} · {date(f.modified_ms)}</option>)}
              </select></label>}
          </td>
          <td>{file.workspace || (file.metadata_checked ? 'Unknown' : unavailable)}</td>
          <td><time dateTime={new Date(file.modified_ms).toISOString()} title={date(file.modified_ms)}>{relative(file.modified_ms)}</time>
            {started && !file.during_run && <small>Predates run</small>}</td>
          <td><button disabled={missingSource} id={'passport-dive-' + file.key} onClick={() => onDive(file.key)} aria-label={'Dive into ' + (file.title || file.session_id || 'session file')}>Dive <span aria-hidden="true">→</span></button></td>
        </tr>
      })}</tbody>
    </table> : <p className="passport-empty">{groups.length ? 'No sessions match the filters.' : 'No session files were found in this profile.'}</p>}
    {!!groups.length && !shown.length && <button onClick={() => { setQuery(''); setFilter('all') }}>Clear filters</button>}
    {files.length > 0 && <p className="passport-muted">Titles and workspaces come from bounded session headers.
      {files.some(file => !file.metadata_checked) && ' Some headers could not be checked.'}</p>}
    {selection && !files.some(f => f.key === selection) && <p className="passport-warning">The previously selected session source is unavailable.</p>}
  </section>
}

export function AgentPassport({ overview, passport, candidate, loading, error, removed, checkedAt, sessionControls,
  onDive, onRefresh, profileChoice, onProfile }: {
  overview?: ContainerSecurity; passport?: PassportMetadata; candidate?: Candidate; loading: boolean; error: string
  removed: boolean; checkedAt?: number; sessionControls: SessionGroupProps
  onDive: (key: string) => void; onRefresh: () => void; profileChoice: string | null; onProfile: (user: string | null) => void
}) {
  const [opened, setOpened] = useState<string>()
  const settings = passport?.settings ?? []
  const agent = candidate?.agent ?? passport?.agent
  const profile = passport?.profile
  const setupOrder = ['mcp', 'skills', 'plugins', 'instructions', 'hooks']
  const permissionOrder = agent === 'codex' ? ['approval', 'sandbox', 'rules'] : ['mode', 'sandbox', 'allow', 'ask', 'deny']
  const arrange = (keys: string[]) => keys.flatMap(key => settings.filter(s => s.key === key))
  const section = settings.find(s => s.key === opened)
  const state = removed ? 'Removed' : overview?.state ?? 'Unavailable'
  const status = error || removed
  return <div className="passport-layout">
    <section className="passport-identity" aria-labelledby="passport-title">
      <img className="passport-portrait" src={agentPortrait} alt="" width={294} height={294} draggable={false}/>
      <div className="passport-identity-title"><span className="passport-eyebrow">Agent Passport</span>
        <h1 id="passport-title" tabIndex={-1}>{harnessName(agent)}</h1>
        <p>{profile?.verified ? 'User profile · ' + profile.user : 'User profile · Ownership unverified'}</p></div>
      <dl className="passport-identity-facts">
        <dt>Profile</dt><dd>{profile?.verified ? profile.user : candidate?.user || 'Unknown'}</dd>
        <dt>Evidence</dt><dd>{passport?.identity_source || candidate?.evidence || 'Unavailable'}</dd>
        <dt>Docker</dt><dd><span className={'passport-state-dot' + (state === 'running' ? ' running' : '')}/>{state}</dd>
      </dl>
    </section>
    {passport?.profile_options && passport.profile_options.length > 1 &&
      <label className="passport-profile-select">User profile
        <select value={profileChoice ?? ''} onChange={event => onProfile(event.target.value || null)}>
          <option value="">Choose a profile</option>
          {passport.profile_options.map(user => <option key={user} value={user}>{user} · Process user</option>)}
        </select>
      </label>}
    {settings.length ? <div className="passport-cards">
      <SettingCard title="Global setup" sections={arrange(setupOrder)} onOpen={setOpened}/>
      <SettingCard title={agent === 'codex' ? 'Global permissions · Codex CLI' : 'Global permissions'} sections={arrange(permissionOrder)} onOpen={setOpened}/>
    </div> : <section className="passport-panel"><h2>Global setup and permissions</h2>
      <p className="passport-muted">{loading ? 'Checking the selected profile…' : profile && !profile.verified
        ? 'Profile ownership could not be established. Global settings are unavailable.' : 'No supported user settings were observed.'}</p>
    </section>}
    <div className="passport-source-bar">
      <span role="status">{status ? 'Last known settings · ' : 'User settings checked '}{checkedAt ? relative(checkedAt) : 'Unavailable'}</span>
      <div><button disabled={!settings.length} onClick={event => { event.currentTarget.focus({ preventScroll: true }); setOpened('sources') }}>Sources</button>
        <button disabled={loading || removed} onClick={onRefresh}>Refresh</button></div>
    </div>
    {error && <p className="passport-warning" role="status">{error}</p>}
    {profile && !profile.verified && <p className="passport-warning">The session source uses Scuba’s legacy profile location. Its owner is unverified.</p>}
    {loading && !passport ? <p role="status">Discovering sessions…</p>
      : passport && ['discovery_unavailable', 'not_running', 'unsupported', 'selection_required'].includes(passport.session_status)
        && !sessionControls.files.length ? <section className="passport-sessions"><h2>Sessions</h2>
          <p className="passport-empty">{passport.session_status === 'not_running' ? 'The container is stopped or paused.'
            : passport.session_status === 'unsupported' ? 'A session reader is unavailable for this harness.'
            : passport.session_status === 'selection_required' ? 'Choose a user profile to continue.'
            : 'Session discovery failed. Retry to check the source.'}</p></section>
        : <SessionsTable {...sessionControls} onDive={onDive} started={passport?.started_at}/>}
    {opened && <PassportDialog title={section ? section.label : 'Sources'} onClose={() => setOpened(undefined)}>
      <SettingsDetails section={section} all={settings} candidate={candidate} checkedAt={checkedAt} onOpen={setOpened}/>
    </PassportDialog>}
  </div>
}
