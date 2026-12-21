import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Dispatch, SetStateAction } from 'react'
import { MonitoringSettingsDialog } from './monitoring-settings'
import { AgentPassport } from './passport'
import { parseSession } from './session'
import type { Session } from './session'
import { applyApprovalCaptures } from './approval-capture.ts'
import { fetchPassport, selectedProfileKey } from './passport-data'
import type { Candidate, PassportMetadata } from './passport-data'
import { sessionName } from './session-groups'
import { SessionPage } from './session-page'
import type { SessionTab } from './session-page'
import type { Agent, Sources } from './tank-data'
import './workspace.css'

export type DiveView = 'Overview' | 'Session'
export function Dive({ id, agent, engine, view, onViewChange, onSessionChange, settingsRequest,
  removed, refresh, live, setLive, enabled, enable, interval, setIntervalSeconds, onOpenMonitoring }: {
  id: string; agent: Agent; engine: string; view: DiveView; onViewChange: (view: DiveView) => void
  onSessionChange: (label: string) => void; settingsRequest: number; removed: boolean; refresh?: number
  live: boolean; setLive: Dispatch<SetStateAction<boolean>>; enabled: Sources; enable: Dispatch<SetStateAction<Sources>>
  interval: number; setIntervalSeconds: Dispatch<SetStateAction<number>>; onOpenMonitoring: () => void
}) {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const lastSettingsRequest = useRef(settingsRequest)
  useEffect(() => {
    if (settingsRequest !== lastSettingsRequest.current) {
      lastSettingsRequest.current = settingsRequest
      setSettingsOpen(true)
    }
  }, [settingsRequest])
  const [selection, setSelection] = useState<string | null>(null)
  const [loadedSession, setLoadedSession] = useState<{ key: string; session: Session }>()
  const [passport, setPassport] = useState<PassportMetadata>()
  const [passportLoading, setPassportLoading] = useState(true)
  const [passportError, setPassportError] = useState('')
  const [passportCheckedAt, setPassportCheckedAt] = useState<number>()
  const [settingsCheckedAt, setSettingsCheckedAt] = useState<number>()
  const [watching, setWatching] = useState(true)
  const [sessionTab, setSessionTab] = useState<SessionTab>('Overview')
  const [sessionRefresh, requestSessionRefresh] = useState(0)
  const [profileChoice, setProfileChoice] = useState<string | null>(null)
  const [passportRefresh, refreshPassport] = useState(0)
  const passportTag = useRef<{ request: string; tag: string } | null>(null)
  const passportReturn = useRef<{ key: string; scroll: number } | null>(null)
  const pinnedFiles = useRef(new Set<string>())
  const pinnedRun = useRef<string | null>(null)
  const aquariumOpen = view === 'Session' && sessionTab === 'Aquarium'
  const catalog = view === 'Overview' || !selection
  useLayoutEffect(() => {
    if (view === 'Overview' && passportReturn.current) {
      const { key, scroll } = passportReturn.current
      const button = document.getElementById('passport-dive-' + key)
      button?.focus({ preventScroll: true })
      window.scrollTo({ top: scroll, behavior: 'instant' })
    } else window.scrollTo({ top: 0, behavior: 'instant' })
  }, [view])
  useEffect(() => {
    if (removed) return
    const request = id + '|' + agent + '|' + profileChoice + '|' + (selection ?? '') + '|' + catalog
    const paused = !watching && !catalog
    if (paused && passportTag.current?.request === request) return
    if (passportTag.current?.request !== request || catalog) setPassportLoading(true)
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const tag = !catalog && passportTag.current?.request === request ? passportTag.current.tag : null
        const response = await fetchPassport(id, controller.signal, tag, selection, agent, engine, profileChoice, catalog)
        if (controller.signal.aborted) return
        if (!response.data) {
          setPassportCheckedAt(Date.now())
          setPassportError('')
          return
        }
        const { session_text, ...rawMetadata } = response.data
        const metadata: PassportMetadata = rawMetadata
        const checked = Date.now()
        if (metadata.settings_checked) setSettingsCheckedAt(checked)
        if (metadata.settings_checked) metadata.settings = metadata.settings?.map(section => ({ ...section, checked_at: checked }))
        let parsed: Session | undefined
        if (session_text) {
          try {
            const candidate = parseSession(session_text)
            const expected = metadata.agent === 'codex' ? 'Codex CLI' : metadata.agent === 'claude' ? 'Claude Code' : undefined
            const expectedId = metadata.session_files.find(file => file.key === metadata.session_key)?.session_id
            if (candidate.provider !== expected || (expectedId && candidate.id.toLowerCase() !== expectedId.toLowerCase()))
              throw new Error('Session identity mismatch')
            candidate.limited ||= metadata.session_limited
            applyApprovalCaptures(candidate, metadata.approval_records)
            candidate.approvalCaptureStatus = metadata.approval_capture_status
            parsed = candidate
          } catch { metadata.parseError = true }
        }
        setPassport(previous => {
          if (!previous) return metadata
          if (['discovery_unavailable', 'not_running'].includes(metadata.session_status)) {
            return { ...metadata, session_files: previous.session_files, session_count: previous.session_count,
              session_key: previous.session_key, session_modified_ms: previous.session_modified_ms,
              session_during_run: previous.session_during_run,
              settings: metadata.settings_checked ? metadata.settings : previous.settings }
          }
          const priorFiles = new Map(previous.session_files.map(file => [file.key, file]))
          const priorSettings = new Map((previous.settings ?? []).map(section => [section.key, section]))
          const settings = metadata.settings_checked ? metadata.settings?.map(section => {
            const prior = priorSettings.get(section.key)
            return section.status === 'unavailable' && prior && ['ready', 'unset', 'partial', 'stale'].includes(prior.status)
              && prior.source === section.source ? { ...prior, status: 'stale', note: section.note } : section
          }) : previous.settings
          return { ...metadata,
            settings,
            session_files: metadata.session_files.map(file => {
              const prior = priorFiles.get(file.key)
              return !file.metadata_checked && prior?.metadata_checked && prior.modified_ms === file.modified_ms
                ? { ...file, title: prior.title, workspace: prior.workspace, metadata_checked: true } : file
            }) }
        })
        const unavailable = metadata.parseError || ['discovery_unavailable', 'read_unavailable', 'not_running', 'selection_missing'].includes(metadata.session_status) || Boolean(selection && !metadata.session_files.some(file => file.key === selection))
        passportTag.current = parsed && response.etag ? { request, tag: response.etag } : null
        if (parsed && metadata.session_key) setLoadedSession({ key: metadata.session_key, session: parsed })
        else if (!unavailable && !catalog) setLoadedSession(undefined)
        setPassportCheckedAt(Date.now())
        setPassportError(unavailable ? 'The session source is unavailable. Previously shown data may be stale.' : '')
      } catch {
        if (!controller.signal.aborted) setPassportError('Refresh failed. Previously shown data may be stale.')
      } finally {
        if (!controller.signal.aborted) {
          setPassportLoading(false)
          if (!paused) timer = setTimeout(() => void load(), aquariumOpen ? 2000 : 15000)
        }
      }
    }
    void load()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [id, agent, engine, removed, refresh, aquariumOpen, watching, selection, catalog, profileChoice, passportRefresh, sessionRefresh])
  const sessionFiles = passport?.session_files ?? []
  const activeKey = selection
  const memoryProfile = selectedProfileKey(profileChoice, passport?.profile_options)
  const session = loadedSession?.key === activeKey ? loadedSession.session : undefined
  const activeFile = sessionFiles.find(file => file.key === activeKey)
  const loadRelatedSession = useCallback(async (key: string, signal: AbortSignal): Promise<Session | undefined> => {
    const { data } = await fetchPassport(id, signal, null, key, agent, engine, profileChoice)
    if (!data?.session_text || data.session_key !== key) return
    const expected = data.session_files.find(file => file.key === key)?.session_id
    if (!expected) return
    const parsed = parseSession(data.session_text)
    const provider = agent === 'codex' ? 'Codex CLI' : agent === 'claude' ? 'Claude Code' : undefined
    if (parsed.provider !== provider || parsed.id.toLowerCase() !== expected.toLowerCase()) return
    parsed.limited ||= data.session_limited
    return parsed
  }, [id, agent, engine, profileChoice])
  function selectSession(key: string | null) {
    pinnedFiles.current = new Set(sessionFiles.map(file => file.session_id ?? file.key))
    pinnedRun.current = passport?.started_at ?? null
    setSelection(key); setWatching(true)
    const file = sessionFiles.find(item => item.key === key)
    if (file && view === 'Session') onSessionChange(sessionName(file))
  }
  function openDive(key: string) {
    const file = sessionFiles.find(item => item.key === key)
    if (!file) return
    passportReturn.current = { key, scroll: window.scrollY }
    if (key !== selection) setSessionTab('Overview')
    selectSession(key)
    onSessionChange(sessionName(file)); onViewChange('Session')
  }
  function selectProfile(user: string | null) {
    setProfileChoice(user); setSelection(null); setLoadedSession(undefined); setPassport(undefined)
    passportTag.current = null; setPassportError(''); setSettingsCheckedAt(undefined); refreshPassport(n => n + 1)
  }
  const sessionControls = { files: sessionFiles, selection, activeKey, onSelect: selectSession }
  const passportCandidate: Candidate = { agent, user: profileChoice ?? passport?.profile?.user ?? null,
    evidence: passport?.identity_source ?? 'Executable found' }
  const newSessions = selection && sessionFiles.some(file => !pinnedFiles.current.has(file.session_id ?? file.key))

  return <div className="dive">
    {settingsOpen && <MonitoringSettingsDialog live={live} onLiveChange={setLive}
      sources={enabled} onSourcesChange={enable} interval={interval} onIntervalChange={setIntervalSeconds}
      onClose={() => setSettingsOpen(false)} onOpenMonitoring={() => { setSettingsOpen(false); onOpenMonitoring() }}/>}
    {view === 'Overview' && <AgentPassport overview={passport?.container} candidate={passportCandidate}
      passport={passport} loading={passportLoading} error={passportError}
      removed={removed} checkedAt={settingsCheckedAt} sessionControls={sessionControls}
      profileChoice={profileChoice} onProfile={selectProfile} onDive={openDive} onRefresh={() => refreshPassport(n => n + 1)}/>}
    {view === 'Session' && newSessions && <p className="passport-warning" role="status">
      New sessions were found. Your selected session remains pinned.
      <button onClick={() => onViewChange('Overview')}>Browse sessions</button></p>}
    {view === 'Session' && selection && pinnedRun.current && passport?.started_at && pinnedRun.current !== passport.started_at &&
      <p className="passport-warning" role="status">The container restarted. The selected session may predate this run.</p>}
    {view === 'Session' && selection && <SessionPage session={session} files={sessionFiles} selection={selection} activeKey={activeKey}
      onSelect={selectSession} loadRelatedSession={loadRelatedSession} tab={sessionTab} onTab={setSessionTab} loading={passportLoading} error={passportError}
      checkedAt={passportCheckedAt} removed={removed} duringRun={activeFile?.during_run}
      settings={passport?.settings} settingsCheckedAt={settingsCheckedAt}
      profileHome={passport?.profile?.verified ? passport.profile.config_home ?? undefined : undefined}
      memorySource={passport?.profile?.verified && memoryProfile && passport.session_key === selection
        ? { id, agent, engine, profile: memoryProfile, selection } : undefined}
      watching={watching} onWatchingChange={setWatching}
      onRefresh={() => { setWatching(true); requestSessionRefresh(n => n + 1) }}/>}
  </div>
}
