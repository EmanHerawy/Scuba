import { sumUsage } from './session-insights-data.ts'
import './session-sources.css'
import type { AgentEvent, Session } from './session.ts'
import type { SettingSection } from './passport-data.ts'
import { evidenceOf, isOperation } from './session-activity-data.ts'
import { toolNames } from './activity-filters.ts'

const number = (n: number) => n.toLocaleString()
const date = (n?: number) => n == null || !Number.isFinite(n) ? 'Not recorded' : new Date(n).toLocaleString()
type Row = { label: string; value: string; detail: string; settings?: SettingSection[] }

function settingValue(section: SettingSection | undefined) {
  if (!section) return 'Not checked'
  if (section.status === 'unset') return 'No user source found'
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

export function SessionSources({ session, records, checkedAt, settings, settingsCheckedAt, duringRun }: {
  session: Session; records: AgentEvent[]; checkedAt?: number; settings?: SettingSection[]
  settingsCheckedAt?: number; duringRun?: boolean
}) {
  const obs = session.observability
  const find = (key: string) => settings?.find(s => s.key === key)
  const ops = records.filter(isOperation)
  const decisions = ops.map(evidenceOf).filter(p => !!p?.decision)
  const blocked = decisions.filter(p => p?.decision === 'Blocked' || p?.decision === 'Denied').length
  const fileRequests = ops.filter(e => !!e.fileTargets?.length || !!e.access?.length).length
  const instructionRequests = ops.filter(e => e.fileTargets?.some(t => t.evidence !== 'Code hint' &&
    /^(?:AGENTS(?:\.override)?\.md|CLAUDE(?:\.local)?\.md|MEMORY\.md)$/i.test(t.label))).length
  const skillRequests = ops.filter(e => names(e).some(n => n.toLowerCase() === 'skill') ||
    e.fileTargets?.some(t => t.evidence !== 'Code hint' && t.label.toLowerCase() === 'skill.md')).length
  const subagentRequests = ops.filter(e => names(e).some(n => /^(spawn_agent|task|agent)$/i.test(n))).length
  const instructions = find('instructions'), skills = find('skills'), plugins = find('plugins'), hooks = find('hooks')
  const rows: Row[] = [
    { label: 'Session log', value: session.limited ? 'Partial · retained records' : 'Parsed profile records',
      detail: session.provider + ' · Selected session ' + session.id + '. Only supported record types are interpreted.' },
    { label: 'Last successful check', value: date(checkedAt), detail: 'Time of the last successful session source check.' },
    { label: 'Settings', value: session.settingsAt ? 'Last recorded · ' + date(session.settingsAt) : 'Not recorded',
      detail: 'Session permission and sandbox settings come from the session log. User settings were checked ' + date(settingsCheckedAt) + '.' },
    { label: 'Folder detail', value: number(fileRequests) + ' recognized requests',
      detail: 'Access shows file change records, recognized file tools, patch headers and simple shell reads. Requests and code hints do not independently prove filesystem access.' },
    { label: 'Approval history', value: decisions.length ? number(decisions.length) + (decisions.length === 1 ? ' linked record · ' : ' linked records · ') + number(blocked) + ' blocked or denied' : 'No linked decisions',
      detail: 'Activity shows decisions supported by a linked record. A declined command can establish a block. The reviewer and prompt timing are often absent from the log.' },
    { label: 'Instructions & memory', value: obs?.baseInstructionsRecorded ? 'Base instructions recorded' : settingValue(instructions),
      detail: (obs?.baseInstructionsRecorded ? 'The session metadata contains base instructions. ' : 'No base instructions were found in the retained metadata. ') +
        number(instructionRequests) + ' recognized instruction or memory file requests. User instruction files are checked separately. Memory contents and injection are unverified.',
      settings: instructions ? [instructions] : undefined },
    { label: 'Skills', value: settingValue(skills) + ' · ' + number(skillRequests) + ' session requests',
      detail: 'User skill files and recognized skill requests are separate observations. A file request does not establish that the skill was applied.',
      settings: skills ? [skills] : undefined },
    { label: 'Plugins', value: settingValue(plugins) + (obs?.disabledPlugins != null ? ' · ' + number(obs.disabledPlugins) + ' disabled in last turn' : ''),
      detail: 'User configuration and the session’s disabled-plugin list are shown separately. Installation and actual plugin use remain unverified.',
      settings: plugins ? [plugins] : undefined },
    { label: 'Hooks', value: settingValue(hooks) + ' · ' + number(obs?.hookRecords ?? 0) + ' event records',
      detail: 'Configured hooks may require trust or be disabled. Event records are counted when the log includes a supported hook event.',
      settings: hooks ? [hooks] : undefined },
    { label: 'Subagents', value: obs?.subagentSource ? 'Subagent session' : number(subagentRequests) + ' launch requests',
      detail: number(obs?.sidechainRecords ?? 0) + ' sidechain records in this file. A launch request alone does not establish that a child finished. Separate child logs may be unavailable.' },
    tokenSummary(session),
    { label: 'Run association', value: duringRun === true ? 'File changed during container run' : duringRun === false ? 'File predates container run' : 'Unknown',
      detail: 'This comparison uses the file modification time and container start time. It does not prove which container process created the session.' }
  ]
  return <div className="session-sources">
    {rows.map(row => <details key={row.label}>
      <summary><span>{row.label}</span><strong>{row.value}</strong></summary>
      <p>{row.detail}</p>
      {row.label === 'Token usage' && <TokenFacts session={session}/>}
      {row.settings?.map(section => <div className="session-source-setting" key={section.key}>
        <p><code>{section.source}</code> · {section.field}</p>
        {section.note && <p>{section.note}</p>}
        {section.items.length > 0 && <ul>{section.items.map((item, i) =>
          <li key={i}><code>{item.name}</code> · {item.state}</li>)}</ul>}
      </div>)}
    </details>)}
  </div>
}
