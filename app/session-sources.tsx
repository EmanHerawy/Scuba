import { sumUsage } from './session-insights-data.ts'
import './session-sources.css'
import type { AgentEvent, Session } from './session.ts'
import type { SettingSection } from './passport-data.ts'
import type { SessionFile } from './passport-data.ts'
import { evidenceOf, isOperation } from './session-activity-data.ts'
import { outcome, toolNames } from './activity-filters.ts'
import { captureLabel } from './approval-capture.ts'
import { formatDuration } from './session-activity-data.ts'
import { collaborationChildren } from './session-runtime-evidence.ts'

const number = (n: number) => n.toLocaleString()
const date = (n?: number) => n == null || !Number.isFinite(n) ? 'Not recorded' : new Date(n).toLocaleString()
type Row = { label: string; value: string; detail: string; settings?: SettingSection[] }

function settingValue(section: SettingSection | undefined) {
  if (!section) return 'Not checked'
  if (section.status === 'unset') return 'No profile source found'
  if (section.status === 'unavailable' || section.status === 'unsupported') return section.status === 'unsupported' ? 'Unsupported format' : 'Unavailable'
  const count = section.items.length
  const label = section.key === 'skills' ? (count === 1 ? ' skill file found' : ' skill files found')
    : section.key === 'plugins' ? ' in user settings'
    : section.key === 'hooks' ? (count === 1 ? ' hook declaration' : ' hook declarations')
    : (count === 1 ? ' user entry' : ' user entries')
  return (section.status === 'stale' ? 'Stale · ' : section.status === 'partial' ? 'Partial · ' : '') + count + label
}
function names(event: AgentEvent) { return event.codeMode ? [] : toolNames(event) }
function tokenSummary(session: Session): Row {
  const normalized = session.insights?.usage.length ? sumUsage(session.insights.usage) : undefined
  if (normalized) return { label: 'Token usage', value: normalized.total != null ? number(normalized.total) + ' total' : 'Reported counters',
    detail: 'Recorded usage in the retained session. Session Insights provides the available breakdowns.' }
  const t = session.observability?.tokens
  if (!t) return { label: 'Token usage', value: 'Not recorded', detail: 'No supported token counters were found in the retained records.' }
  return { label: 'Token usage', value: t.total != null ? number(t.total) + ' total' : 'Reported counters',
    detail: (t.scope === 'thread' ? 'Latest cumulative thread snapshot' : 'Sum of ' + number(t.messages ?? 0) + ' distinct assistant messages') +
      ' · ' + t.source + (t.partial || session.limited ? ' · Retained records may be partial' : '') }
}
export function TokenFacts({ session }: { session: Session }) {
  if (session.insights?.usage.length) {
    const t = sumUsage(session.insights.usage)
    const fields: [string, number | undefined][] = [[session.provider === 'Claude Code' ? 'Uncached input' : 'Input', t.input],
      ['Output', t.output], ['Cache read', t.cacheRead], ['Cache write', t.cacheWrite], ['Reported total', t.total]]
    return <><dl className="session-facts">{fields.filter(([, n]) => n != null).map(([label, n]) =>
      <div key={label}><dt>{label}</dt><dd>{number(n!)}</dd></div>)}</dl>
      <p className="session-note">{session.provider === 'Codex CLI' ? 'Cached input is included in input.' : 'Cache reads and writes are separate from uncached input.'}
        {session.insights.partial && ' Retained usage may be partial.'}</p></>
  }
  const t = session.observability?.tokens
  if (!t) return <p className="session-note">No supported token counters were found in the retained records.</p>
  const fields: [string, number | undefined][] = [['Input', t.input], ['Output', t.output], ['Cached input', t.cachedInput],
    ['Cache write', t.cacheWrite], ['Reasoning output', t.reasoning], ['Total', t.total]]
  return <><dl className="session-facts">{fields.filter(([, n]) => n != null).map(([label, n]) =>
    <div key={label}><dt>{label}</dt><dd>{number(n!)}</dd></div>)}</dl>
    <p className="session-note">Counters are shown as reported. Cached input and reasoning may be included in other counters.</p></>
}

export function SessionSources({ session, records, checkedAt, settings, settingsCheckedAt, duringRun, files = [], onSelect, profileHome }: {
  session: Session; records: AgentEvent[]; checkedAt?: number; settings?: SettingSection[]
  settingsCheckedAt?: number; duringRun?: boolean; files?: SessionFile[]; onSelect?: (key: string) => void
  profileHome?: string
}) {
  const obs = session.observability
  const find = (key: string) => settings?.find(s => s.key === key)
  const ops = records.filter(isOperation)
  const decisions = ops.map(evidenceOf).filter(p => !!p?.decision)
  const blocked = decisions.filter(p => p?.decision === 'Blocked' || p?.decision === 'Denied').length
  const fileRequests = ops.filter(e => !!e.fileTargets?.length || !!e.access?.length).length
  const instructionRequests = ops.filter(e => e.fileTargets?.some(t => t.evidence !== 'Code hint' &&
    /^(?:AGENTS(?:\.override)?\.md|CLAUDE(?:\.local)?\.md|MEMORY\.md)$/i.test(t.label))).length
  const skillRequests = ops.filter(e => names(e).some(n => n.toLowerCase() === 'skill')).length
  const subagentRequests = ops.filter(e => names(e).some(n => /^(spawn_agent|task|agent)$/i.test(n))).length
  const collaborations = records.flatMap(e => e.collaboration ? [e.collaboration] : [])
  const launches = collaborations.filter(c => c.tool === 'spawn_agent')
  const children = session.childStates ?? collaborationChildren(records)
  const launchCount = (session.collaborationLaunches ?? launches.length) + subagentRequests
  const activations = session.skillActivations ?? []
  const skillHints = ops.filter(e => e.codeMode && e.fileTargets?.some(t => t.label.toLowerCase() === 'skill.md')).length
  const skillReads = records.flatMap(event => event.codeMode ? [] : (event.fileTargets ?? [])
    .filter(t => t.operation === 'Read' && t.evidence !== 'Code hint' && t.label.toLowerCase() === 'skill.md')
    .map(target => ({ target, event })))
  const skillReadResults = skillReads.filter(({ event }) => outcome(event) === 'success' && !event.reportedByCode).length
  const pluginSkills = activations.filter(s => s.path.includes('/plugins/cache/')).length
  const sessionLink = (id: string) => files.find(f => f.session_id?.toLowerCase() === id.toLowerCase())
  const instructions = find('instructions'), skills = find('skills'), plugins = find('plugins'), hooks = find('hooks')
  const rows: Row[] = [
    { label: 'Session log', value: session.limited ? 'Partial · retained records' : 'Parsed profile records',
      detail: session.provider + ' · Selected session ' + session.id + '. Only supported record types are interpreted.' },
    { label: 'Last successful check', value: date(checkedAt), detail: 'Time of the last successful session source check.' },
    { label: 'Settings', value: session.settingsAt ? 'Last recorded · ' + date(session.settingsAt) : 'Not recorded',
      detail: 'Session permission and sandbox settings come from the session log. Profile settings were checked ' + date(settingsCheckedAt) + '. Project settings and alternate Codex homes are outside this profile check. The effective configuration for this session may differ.' },
    { label: 'Folder detail', value: number(fileRequests) + ' recognized requests',
      detail: 'Access shows file change records, recognized file tools, patch headers and simple shell reads. Requests and code hints do not independently prove filesystem access.' },
    { label: 'Approval history', value: decisions.length ? number(decisions.length) + ' linked records · ' + number(blocked) + ' blocked or denied'
      + (session.unlinkedApprovals?.length ? ' · ' + number(session.unlinkedApprovals.length) + ' unlinked' : '')
      + (session.approvalCaptureStatus === 'partial' ? ' · Partial' : '')
      : session.unlinkedApprovals?.length ? number(session.unlinkedApprovals.length) + ' unlinked requests'
        + (session.approvalCaptureStatus === 'partial' ? ' · Partial' : '')
      : session.approvalCaptureStatus === 'partial' ? 'Partial capture'
      : session.approvalCaptureStatus === 'unavailable' ? 'Capture unavailable' : 'Decision source not recorded',
      detail: 'Activity shows decisions supported by a linked record. Optional App Server client capture records client decisions and request-to-response time. Human identity is unverified. Without a matching source, the decision and wait duration are unavailable.' },
    { label: 'Instructions & memory', value: obs?.baseInstructionsRecorded ? 'Base instructions recorded' : settingValue(instructions),
      detail: (obs?.baseInstructionsRecorded ? 'The session metadata contains base instructions. ' : 'No base instructions were found in the retained metadata. ') +
        number(instructionRequests) + ' recognized instruction or memory file requests. User instruction files are checked separately. Memory contents and injection are unverified.',
      settings: instructions ? [instructions] : undefined },
    { label: 'Skills', value: number(activations.length) + ' selected · ' + number(skillReads.length) + (skillReads.length === 1 ? ' read record' : ' read records'),
      detail: settingValue(skills) + ' in the profile. Selection comes from Codex skill instructions. Successful read results · ' + number(skillReadResults) + '. Skill tool requests · ' + number(skillRequests) + '. Possible code references · ' + number(skillHints) + '. Shell reads are inferred from command text.',
      settings: skills ? [skills] : undefined },
    { label: 'Plugins', value: number(pluginSkills) + ' selected plugin skills · ' + settingValue(plugins),
      detail: 'Profile configuration' + (obs?.disabledPlugins != null ? ' and ' + number(obs.disabledPlugins) + ' disabled entries in the last turn' : '') + ' describe settings. Selected skills from the plugin cache indicate skill selection only. Other plugin use remains unverified.',
      settings: plugins ? [plugins] : undefined },
    { label: 'Hooks', value: settingValue(hooks) + ' · ' + number(obs?.hookRecords ?? 0) + ' event records',
      detail: 'Only the profile source is checked here. Project hooks and alternate Codex homes are outside this check. Configured hooks may require trust or be disabled. Supported session hook events are counted separately.',
      settings: hooks ? [hooks] : undefined },
    { label: 'Subagents', value: obs?.subagentSource ? 'Subagent session' : number(children.length) + (children.length === 1 ? ' child ID' : ' child IDs') + ' · ' + number(launchCount) + (launchCount === 1 ? ' launch request' : ' launch requests'),
      detail: number(obs?.sidechainRecords ?? 0) + ' sidechain records in this file. Child states come from collaboration records. A launch request alone does not establish completion. Separate child logs may be unavailable.' },
    tokenSummary(session),
    { label: 'Run association', value: duringRun === true ? 'File changed during container run' : duringRun === false ? 'File predates container run' : 'Unknown',
      detail: 'This comparison uses the file modification time and container start time. It does not prove which container process created the session.' }
  ]
  return <div className="session-sources">
    {rows.map(row => <details key={row.label}>
      <summary><span>{row.label}</span><strong>{row.value}</strong></summary>
      <p>{row.detail}</p>
      {row.label === 'Approval history' && session.approvalCaptureStatus === 'partial' &&
        <p role="status">Partial capture · Only a bounded beginning and end of the log may be available. Decisions and later responses to pending requests can be missing.</p>}
      {row.label === 'Approval history' && session.approvalCaptureStatus === 'unavailable' &&
        <p role="status">The capture source could not be read. Retry the source check.</p>}
      {['Settings', 'Skills', 'Plugins', 'Hooks'].includes(row.label) && <p>Profile scope · {profileHome ? <code>{profileHome}</code> : 'Profile path unavailable'}</p>}
      {row.label === 'Approval history' && !!session.unlinkedApprovals?.length && <ul>{session.unlinkedApprovals.map(c => <li key={c.captureId}>
        {captureLabel(c)} · {c.method} · {date(c.requestedAt)} · {c.waitMs != null ? formatDuration(c.waitMs) : 'Wait unavailable'} · No unique operation link
      </li>)}</ul>}
      {row.label === 'Token usage' && <TokenFacts session={session}/>}
      {row.label === 'Skills' && activations.length > 0 && <ul>{activations.map((s, i) => <li key={i}>
        <strong>{s.name}</strong> · Selected · <code>{s.path}</code> · {date(s.at)}</li>)}</ul>}
      {row.label === 'Skills' && skillReads.length > 0 && <ul>{skillReads.map(({ target, event }, i) => <li key={i}>
        {target.evidence} · <code>{target.masked ? 'Path hidden' : target.path ?? target.label}</code> · {outcome(event) === 'success' ? 'Success reported' : 'Outcome unverified'}
      </li>)}</ul>}
      {row.label === 'Subagents' && <>
        {session.parentThreadId && <p>Parent · {sessionLink(session.parentThreadId) && onSelect
          ? <button onClick={() => onSelect(sessionLink(session.parentThreadId!)!.key)}>{session.parentThreadId}</button>
          : <code>{session.parentThreadId}</code>}</p>}
        {children.map(child => <div className="session-source-setting" key={child.id}>
          <p><code>{child.id}</code> · {child.status.replaceAll('_', ' ')}</p>
          {sessionLink(child.id) && onSelect ? <button onClick={() => onSelect(sessionLink(child.id)!.key)}>Open child session</button>
            : <p>Child session unavailable in this profile.</p>}
          {child.result && <details><summary>Recorded child result</summary><pre>{child.result}</pre></details>}
        </div>)}
      </>}
      {row.settings?.map(section => <div className="session-source-setting" key={section.key}>
        <p><code>{section.source}</code> · {section.field}</p>
        {section.note && <p>{section.note}</p>}
        {section.items.length > 0 && <ul>{section.items.map((item, i) =>
          <li key={i}><code>{item.name}</code> · {item.state}<br/><small>{item.source} · {item.field}</small></li>)}</ul>}
      </div>)}
    </details>)}
  </div>
}
