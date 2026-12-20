import { readObservability } from './session-observability.ts'
import type { SessionObservability } from './session-observability.ts'
import { LoadCollector } from './session-memory-data.ts'
import type { LoadEvidence } from './session-memory-data.ts'
import { InsightsCollector } from './session-insights-data.ts'
import type { SessionInsightsData } from './session-insights-data.ts'
import { fileAccess } from './access.ts'
import { codeFileHints, codeWebHints, fileTargets, recordedRoot, webCallTargets, webTargets } from './access-records.ts'
import type { Destination, FileTarget } from './access-records.ts'
import type { FileAccess } from './access.ts'
import { codeSteps, directStep, displayText, printsCommandExit, sensitiveInput, toolOutput } from './tool-record.ts'
import type { ExitPrint, ToolStep } from './tool-record.ts'
import { applyMcpRecord, readMcpRecord, updateMcpArguments, mcpRequestName } from './mcp-record.ts'
import type { McpEvidence } from './mcp-record.ts'
import { searchRecord, searchRequest, searchResult, codeSearchResult } from './tool-search-record.ts'
import type { ToolSearchEvidence } from './tool-search-record.ts'
import { applyRuntimeItem } from './runtime-records.ts'
import { collaborationChildren, collaborationItem, mergeChildState, parentThread, selectedSkills } from './session-runtime-evidence.ts'
import type { ChildState, Collaboration, SkillActivation } from './session-runtime-evidence.ts'
import type { ApprovalCapture } from './approval-capture.ts'
import { webRuntimeRecord } from './web-runtime-record.ts'

export type ApprovalEvidence = {
  decision: 'Approved' | 'Denied' | 'Pending' | 'Blocked' | 'Cancelled' | 'Unknown' | 'No grant'; actor?: string; method?: string
  scope?: string; lifetime?: string; rule?: string; source?: string
  requestAt?: number; checkAt?: number; decisionAt?: number; waitAt?: number; waitEndedAt?: number
  executionAt?: number; finishedAt?: number
  clock?: string
  clientWaitMs?: number; captureDecision?: string
}
export type AgentEvent = {
  key: number; at: number; sourceId?: string; kind: 'User request' | 'Assistant response' | 'Tool call' | 'Command'
  title: string; input: string; result?: string; requestAt?: number; completedAt?: number; exit?: number; execution?: boolean
  commandStatus?: 'declined'; escalationRequested?: boolean
  runtimeRecord?: 'command' | 'file-change' | 'collaboration' | 'web-tool'; fileChangeStatus?: 'completed' | 'failed' | 'declined' | 'unknown'
  webRecord?: { action: 'search' | 'open' | 'find' | 'other'; resultCount?: number }
  runtimeItemId?: string; collaboration?: Collaboration
  approvalHistory?: ApprovalEvidence[]
  fileTargets?: FileTarget[]; webTargets?: Destination[]
  approvalEvidence?: ApprovalEvidence; parentKey?: number; access?: FileAccess[]; failed?: boolean; commandHint?: string; steps?: ToolStep[]; codeMode?: boolean; printsExit?: ExitPrint; reportedByCode?: boolean; mcp?: McpEvidence; search?: ToolSearchEvidence
}
export type Session = {
  instructionLoads?: LoadEvidence[]; insights?: SessionInsightsData; id: string; provider: 'Codex CLI' | 'Claude Code'; started?: number; mode?: string; model: string; cwd: string; version: string
  approvalPolicy: string; approvalDetails?: string[]; sandbox: string; agentNetwork?: string; events: AgentEvent[]; timelineEvents?: AgentEvent[]; limited: boolean
  observability?: SessionObservability
  parentThreadId?: string; skillActivations?: SkillActivation[]
  childStates?: ChildState[]; collaborationLaunches?: number
  collaborationEvents?: AgentEvent[]
  approvalCaptures?: ApprovalCapture[]; unlinkedApprovals?: ApprovalCapture[]
  approvalCaptureStatus?: 'complete' | 'partial' | 'not_recorded' | 'unavailable' | null
  firstEventAt?: number; lastEventAt?: number; settingsAt?: number
  summary?: { requests: number; results: number; errors: number; unknown: number; user: number; assistant: number; changes: number }
}

export const sessionFileLimit = 2 * 1024 * 1024

function safe(value: unknown) {
  if (typeof value !== 'string') return ''
  if (value.length > 4096) return '[oversized text withheld]'
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) return '[control sequence withheld]'
  return value.replace(/(authorization|bearer|password|passwd|api[_-]?key|access[_-]?token|token|secret|credential|cookie|private[_-]?key|synthetic[_-]?sensitive)[^\r\n]*|(?:sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]+|https?:\/\/[^\s/@]+:[^\s/@]+@/gi, '[redacted]')
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

// Only expose known executable names and a small set of subcommands.
function shellHint(name: string, raw: unknown): string {
  let data = record(raw)
  if (typeof raw === 'string') {
    if (name === 'exec') {
      const matches = [...raw.matchAll(/tools\.exec_command\(\s*\{\s*cmd\s*:\s*("(?:\\.|[^"\\])*"|'[^'\\]*'|`[^`\\$]*`)/g)]
      if (matches.length !== 1) return ''
      const literal = matches[0][1]
      try { data = { cmd: literal.startsWith('"') ? JSON.parse(literal) : literal.slice(1, -1) } } catch { return '' }
    } else {
      try { data = record(JSON.parse(raw)) } catch { return '' }
    }
  }
  if (!['exec', 'exec_command', 'shell', 'shell_command', 'bash'].includes(name.toLowerCase())) return ''
  const command = typeof data.cmd === 'string' ? data.cmd : typeof data.command === 'string' ? data.command : ''
  const match = /^(pwd|ls|rg|grep|find|cat|head|tail|sed|git|docker|cargo|npm|node|python3)(?:\s+([a-z]+))?(?=\s|$|[;&|])/i.exec(command.trim())
  if (!match) return ''
  const executable = match[1].toLowerCase()
  const allowed: Record<string, string[]> = {
    git: ['status', 'diff', 'log', 'show', 'branch'], docker: ['ps', 'inspect', 'logs', 'stats', 'exec'],
    cargo: ['build', 'test', 'check', 'run'], npm: ['run', 'test', 'install']
  }
  const sub = match[2]?.toLowerCase()
  return executable + (sub && allowed[executable]?.includes(sub) ? ' ' + sub : '')
}

function timestamp(value: unknown) {
  return typeof value === 'string' ? Date.parse(value) : NaN
}

// Count the parsed window before limiting the list shown in the interface.
function summarize(session: Session) {
  for (const event of session.events) {
    session.firstEventAt = Math.min(session.firstEventAt ?? event.at, event.at)
    session.lastEventAt = Math.max(session.lastEventAt ?? event.at, event.at)
  }
  const requests = session.events.filter(event => (event.kind === 'Tool call' || event.kind === 'Command') && !event.search?.standalone && !event.runtimeRecord)
  session.summary = {
    requests: requests.length,
    results: requests.filter(event => event.result !== undefined || event.execution).length,
    errors: requests.filter(event => event.failed === true || (event.execution && event.exit !== 0)).length,
    unknown: requests.filter(event => event.failed === undefined && !event.execution).length,
    user: session.events.filter(event => event.kind === 'User request').length,
    assistant: session.events.filter(event => event.kind === 'Assistant response').length,
    changes: requests.filter(event => event.access?.some(access => access.operation !== 'Read')).length,
  }
}

export function parseSession(text: string): Session {
  if (text.length > sessionFileLimit) throw new Error('Session file exceeds the import limit.')
  const firstRows = text.split('\n', 100)
  for (const line of firstRows) {
    try {
      const row = record(JSON.parse(line))
      if (typeof row.sessionId === 'string' && (row.type === 'user' || row.type === 'assistant')) return parseClaude(text)
      if (row.type === 'session_meta') break
    } catch { /* incomplete line */ }
  }
  const session: Session = { id: '', provider: 'Codex CLI', model: '', cwd: '', version: '', approvalPolicy: '', sandbox: '', events: [], limited: false }
  const loads = new LoadCollector()
  const insights = new InsightsCollector('codex')
  const calls = new Map<string, AgentEvent>()
  const mcpCalls = new Map<string, AgentEvent>()
  const searchCalls = new Map<string, AgentEvent>()
  const webCalls = new Map<string, AgentEvent>()
  const webItems = new Set<string>()
  const searchItems = new Set<string>()
  const messages = new Set<string>()
  const runtimeItems = new Set<string>()
  const collaborationItems = new Map<string, AgentEvent>()
  const collaborationTimes = new Map<string, number>()
  const selectedSkillKeys = new Set<string>()
  let workspaceRoot: string | undefined
  let ordinal = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    ordinal++
    if (ordinal > 10000) { session.limited = true; break }
    let row: Record<string, unknown>
    try { row = record(JSON.parse(line)) } catch { session.limited = true; continue }
    if (row.type === 'scuba_window_gap') { session.limited = true; insights.gap(); continue }
    const payload = record(row.payload)
    const at = timestamp(row.timestamp)
    if (row.type === 'session_meta' && session.id && typeof payload.id === 'string'
      && payload.id.toLowerCase() !== session.id.toLowerCase()) {
      throw new Error('The file contains records from multiple Codex sessions.')
    }
    if (row.type === 'session_meta' && !session.id) {
      if (typeof payload.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(payload.id) || typeof payload.cli_version !== 'string') {
        throw new Error('The file has no supported Codex session identity.')
      }
      session.id = payload.id
      session.parentThreadId = parentThread(payload)
      session.version = safe(payload.cli_version)
      session.cwd = safe(payload.cwd)
      workspaceRoot = recordedRoot(payload.cwd)
      const started = timestamp(payload.timestamp)
      if (Number.isFinite(started)) session.started = started
      continue
    }
    if (!session.id || !Number.isFinite(at)) continue
    if (row.type === 'response_item') {
      for (const skill of selectedSkills(payload, at)) {
        const key = skill.path + ':' + at
        if (!selectedSkillKeys.has(key) && selectedSkillKeys.size < 300) {
          selectedSkillKeys.add(key)
          ;(session.skillActivations ??= []).push(skill)
        }
      }
    }
    insights.codex(ordinal, at, row.type, payload, session.id)
    loads.codex(ordinal, at, row.type, payload)
    if (row.type === 'turn_context') {
      session.settingsAt = at
      session.model = safe(payload.model)
      session.cwd = safe(payload.cwd) || session.cwd
      const approval = record(payload.approval_policy)
      session.approvalPolicy = safe(payload.approval_policy) || (Object.hasOwn(approval, 'granular') ? 'granular' : '')
      const granular = record(approval.granular)
      session.approvalDetails = Object.entries(granular)
        .filter(([key, value]) => ['sandbox_approval', 'rules', 'skill_approval', 'request_permissions', 'mcp_elicitations'].includes(key) && typeof value === 'boolean')
        .map(([key, value]) => key.replaceAll('_', ' ') + ': ' + (value ? 'enabled' : 'disabled'))
      const sandbox = record(payload.sandbox_policy)
      session.sandbox = safe(sandbox.type) || safe(payload.sandbox_policy)
      const profile = record(payload.permission_profile)
      session.agentNetwork = safe(profile.network) || (typeof sandbox.network_access === 'boolean'
        ? (sandbox.network_access ? 'enabled' : 'disabled') : '')
    }
    if (row.type === 'response_item' && payload.type === 'web_search_call') {
      const id = typeof payload.id === 'string' && payload.id.length <= 256 ? payload.id : ''
      const action = record(payload.action)
      let event = id ? webCalls.get(id) : undefined
      if (!event) {
        const step = directStep('web_search', { query: action.query, queries: action.queries, url: action.url })
        const targets = webCallTargets(action)
        event = { key: ordinal, at, kind: 'Tool call', title: 'web_search', input: step.request,
          steps: [step], ...(targets.length ? { webTargets: targets } : {}) }
        session.events.push(event)
        if (id) webCalls.set(id, event)
      }
      if (payload.status === 'in_progress' || payload.status === 'searching') event.requestAt ??= at
      if (!event.webTargets?.length) {
        const targets = webCallTargets(action)
        if (targets.length) event.webTargets = targets
      }
      if (payload.status === 'completed' || payload.status === 'failed') {
        event.failed = payload.status === 'failed'
        event.completedAt = at
      }
      continue
    }
    const search = searchRecord(row.type, payload)
    if (search) {
      const itemKey = search.id ? (search.output ? 'output:' : 'call:') + search.id : ''
      if (itemKey && searchItems.has(itemKey)) continue
      if (itemKey) searchItems.add(itemKey)
      let target = search.callId ? searchCalls.get(search.callId) : undefined
      if (!search.output) {
        if (target && !target.search?.standalone) continue
        if (!target) {
          target = { key: ordinal, at, kind: 'Tool call', title: 'Tool search', input: '' }
          session.events.push(target)
        }
        if (search.callId) target.sourceId = 'codex-search:' + search.callId
        target.requestAt ??= at
        searchRequest(target, payload, search.execution)
        if (search.callId) searchCalls.set(search.callId, target)
      } else {
        if (target?.search?.status === 'completed' || target?.search?.status === 'failed') continue
        if (!target) {
          target = { key: ordinal, at, kind: 'Tool call', title: 'Tool search results', input: '' }
          session.events.push(target)
        }
        if (search.callId) target.sourceId = 'codex-search:' + search.callId
        searchResult(target, payload, search.execution, target.title === 'Tool search results', at)
        if (search.callId) searchCalls.set(search.callId, target)
      }
      continue
    }
    const mcp = readMcpRecord(row.type, payload)
    if (mcp) {
      const existing = calls.get(mcp.id)
      const expectedName = 'mcp__' + mcp.server + '__' + mcp.tool
      const directMcp = existing && !existing.codeMode && existing.title === expectedName ? existing : undefined
      const prior = mcpCalls.get(mcp.id)
      if (prior?.mcp && (prior.mcp.server !== mcp.server || prior.mcp.tool !== mcp.tool)) {
        session.limited = true
        continue
      }
      let target = prior ?? directMcp
      if (!target) {
        target = { key: ordinal, at, kind: 'Tool call', title: '', input: '' }
        session.events.push(target)
      }
      if (!existing || existing === target) target.sourceId = 'codex-call:' + mcp.id
      target.runtimeItemId = mcp.id
      if (payload.type === 'item_started' || payload.type === 'mcp_tool_call_begin') target.requestAt ??= at
      mcpCalls.set(mcp.id, target)
      if (!existing) calls.set(mcp.id, target)
      applyMcpRecord(target, mcp, at)
    }
    const item = row.type === 'event_msg' && payload.type === 'item_completed' ? record(payload.item) : {}
    const webEvent = row.type === 'event_msg' && (payload.thread_id == null || payload.thread_id === session.id)
      ? webRuntimeRecord(payload, ordinal, at) : undefined
    if (webEvent?.sourceId) {
      if (!webItems.has(webEvent.sourceId)) { webItems.add(webEvent.sourceId); session.events.push(webEvent) }
      continue
    }
    const collaboration = collaborationItem(item, session.id)
    if (collaboration && typeof item.id === 'string' && /^[\w.-]{1,256}$/.test(item.id)) {
      const prior = collaborationItems.get(item.id)
      if (prior?.collaboration && at >= (collaborationTimes.get(item.id) ?? prior.at) && prior.collaboration.tool === collaboration.tool) {
        const previous = new Map(prior.collaboration.receivers.map(r => [r.id, r]))
        for (const r of collaboration.receivers) {
          const p = previous.get(r.id)
          previous.set(r.id, p ? mergeChildState(p, r, collaboration.tool) : r)
        }
        prior.collaboration = { ...collaboration, message: collaboration.message ?? prior.collaboration.message, receivers: [...previous.values()] }
        collaborationTimes.set(item.id, at); prior.completedAt = at
      } else if (!prior) {
        const event: AgentEvent = { key: ordinal, at, completedAt: at, sourceId: 'codex-collab:' + item.id,
          kind: 'Tool call', title: 'Subagent ' + collaboration.tool, input: '', runtimeRecord: 'collaboration', collaboration }
        collaborationItems.set(item.id, event); collaborationTimes.set(item.id, at); session.events.push(event)
      }
      continue
    }
    if ((item.type === 'UserMessage' || item.type === 'AgentMessage') && typeof item.id === 'string' && !messages.has(item.id) && Array.isArray(item.content)) {
      messages.add(item.id)
      const kind = item.type === 'UserMessage' ? 'User request' : 'Assistant response'
      const input = item.content.map(record).filter(part => part.type === 'text' || part.type === 'Text').map(part => displayText(part.text)).join(' ')
      if (input) session.events.push({ key: ordinal, kind, title: kind, input: displayText(input), at })
    }
    const call = typeof payload.call_id === 'string' && payload.call_id.length <= 256 ? payload.call_id : ''
    const event = calls.get(call)
    applyRuntimeItem(item, { key: ordinal, at, cwd: session.cwd, root: workspaceRoot }, calls, runtimeItems, session.events)
    if (row.type === 'event_msg' && ['user_message', 'agent_message'].includes(String(payload.type))) {
      if (typeof payload.message === 'string') {
        const kind = payload.type === 'user_message' ? 'User request' : 'Assistant response'
        session.events.push({ key: ordinal, kind, title: kind, input: displayText(payload.message), at })
      }
    } else if (row.type === 'response_item' && (payload.type === 'function_call' || payload.type === 'custom_tool_call') && call && event?.mcp) {
      // The runtime record already represents this exact call ID.
      if ((mcpRequestName(payload) ?? payload.name) === event.title) updateMcpArguments(event, payload.arguments ?? payload.input)
    } else if (row.type === 'response_item' && (payload.type === 'function_call' || payload.type === 'custom_tool_call') && call && !event) {
      const name = safe(mcpRequestName(payload) ?? payload.name)
      const command = name === 'exec_command' || name === 'shell' || name === 'shell_command'
      const raw = payload.arguments ?? payload.input
      const codeMode = name === 'exec' && typeof raw === 'string'
      const steps = codeMode ? codeSteps(raw as string) : [directStep(name, raw)]
      const access = codeMode ? steps.flatMap(step => step.access) : fileAccess(name, raw, session.cwd)
      const targets = codeMode ? codeFileHints(steps, { cwd: session.cwd, root: workspaceRoot }, ordinal)
        : fileTargets(name, raw, { cwd: session.cwd, root: workspaceRoot }, ordinal)
      const destinations = codeMode ? codeWebHints(steps) : webTargets(name, raw)
      const hidden = steps.some(step => step.sensitive) || (!steps.length && sensitiveInput(raw))
      const title = codeMode ? 'Code-mode request' : name
      const request: AgentEvent = { key: ordinal, sourceId: 'codex-call:' + call, kind: command ? 'Command' : 'Tool call', title,
        input: hidden ? '[content hidden]' : codeMode ? '[Code-mode source hidden]' : displayText(typeof raw === 'string' ? raw : JSON.stringify(raw ?? {})),
        at, requestAt: at, steps, ...(targets.length ? { fileTargets: targets } : {}),
        ...(destinations.length ? { webTargets: destinations } : {}), ...(codeMode ? { codeMode: true, printsExit: printsCommandExit(raw as string) } : {}), ...(access.length ? { access } : {}),
        ...(shellHint(name, raw) ? { commandHint: shellHint(name, raw) } : {}) }
      let args: Record<string, unknown> = {}
      if (command) {
        try { args = record(typeof raw === 'string' ? JSON.parse(raw) : raw) } catch { /* unsupported arguments */ }
        if (args.sandbox_permissions === 'require_escalated') request.escalationRequested = true
      }
      calls.set(call, request)
      session.events.push(request)
    } else if (event && row.type === 'response_item' && (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') && event.result === undefined) {
      const decoded = toolOutput(payload.output, event.steps ?? [], event.codeMode === true, event.printsExit)
      const hidden = event.access?.some(item => item.sensitive) || event.steps?.some(step => step.sensitive)
        || (event.codeMode && event.input === '[content hidden]')
      event.result = hidden ? '[content hidden]' : decoded.text
      if (event.codeMode && decoded.reportedExit !== undefined) {
        event.execution = true
        event.exit = decoded.reportedExit
        event.reportedByCode = true
      }
      // Recognize the command runner's header only. Command output can contain
      // arbitrary text, so never interpret lines after the Output marker.
      if (event.kind === 'Command' && typeof payload.output === 'string' && !event.execution) {
        const header = payload.output.slice(0, 512)
        const match = /^Chunk ID: [a-z0-9]+\r?\n(?:Wall time: [^\r\n]+\r?\n)?Process exited with code (-?\d{1,6})\r?\n/i.exec(header)
        if (match) { event.execution = true; event.exit = Number(match[1]) }
      }
      event.completedAt ??= at
      codeSearchResult(event, at)
    } else if (event?.kind === 'Command' && row.type === 'event_msg' && payload.type === 'exec_command_end' && (payload.status === 'completed' || payload.status === 'failed') && typeof payload.exit_code === 'number' && Number.isInteger(payload.exit_code) && !event.execution) {
      event.execution = true
      event.exit = payload.exit_code
      event.completedAt = at
    }
  }
  if (!session.id) throw new Error('The file has no supported Codex session identity.')
  session.instructionLoads = loads.loads
  session.insights = insights.finish()
  // Preserve relationships from the parsed window even when activity rows are capped.
  session.childStates = collaborationChildren(session.events)
  session.collaborationLaunches = session.events.filter(e => e.collaboration?.tool === 'spawn_agent').length
  session.collaborationEvents = session.events.filter(e => e.collaboration).sort((a, b) => b.at - a.at || b.key - a.key).slice(0, 300)
  if (session.limited) session.insights.partial = true
  summarize(session)
  session.events.sort((a, b) => b.at - a.at || b.key - a.key)
  session.timelineEvents = [
    ...session.events.filter(event => event.kind === 'User request').slice(0, 300),
    ...session.events.filter(event => event.kind === 'Assistant response').slice(0, 300),
    ...session.events.filter(event => event.kind === 'Tool call' || event.kind === 'Command').slice(0, 300),
  ].sort((a, b) => b.at - a.at || b.key - a.key)
  if (session.events.length > 300) {
    session.events.length = 300
    session.limited = true
  }
  session.observability = readObservability(text, session.provider, session.id)
  return session
}

// Claude Code transcripts are local JSONL records. Unknown record types are
// skipped so that unsupported fields never become permission claims.
function parseClaude(text: string): Session {
  const session: Session = { id: '', provider: 'Claude Code', model: '', cwd: '', version: '',
    approvalPolicy: '', sandbox: '', events: [], limited: false }
  const loads = new LoadCollector()
  const pendingLoads: { id: string; evidence: LoadEvidence }[] = []
  const insights = new InsightsCollector('claude')
  const calls = new Map<string, AgentEvent>()
  const seen = new Set<string>()
  const lineage = new Map<string, number>()
  let workspaceRoot: string | undefined
  let ordinal = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    ordinal++
    if (ordinal > 10000) { session.limited = true; break }
    let row: Record<string, unknown>
    try { row = record(JSON.parse(line)) } catch { session.limited = true; continue }
    if (row.type === 'scuba_window_gap') { session.limited = true; insights.gap(); continue }
    const id = row.sessionId
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) continue
    if (row.isSidechain === true) continue
    const at = timestamp(row.timestamp)
    if (!Number.isFinite(at)) continue
    if (!session.id && row.type === 'attachment' && pendingLoads.length < 300) {
      const pending = new LoadCollector()
      pending.claude(ordinal, at, row)
      for (const evidence of pending.loads.slice(0, 300 - pendingLoads.length)) pendingLoads.push({ id, evidence })
      continue
    }
    if (!session.id && (row.type === 'user' || row.type === 'assistant')) {
      session.id = id
      loads.loads.push(...pendingLoads.filter(p => p.id === id).map(p => p.evidence))
      pendingLoads.length = 0
    }
    if (id !== session.id) continue
    insights.claude(ordinal, at, row)
    loads.claude(ordinal, at, row)
    session.started = Math.min(session.started ?? at, at)
    session.version = safe(row.version) || session.version
    session.cwd = safe(row.cwd) || session.cwd
    workspaceRoot ??= recordedRoot(row.cwd)
    session.mode = safe(row.permissionMode) || session.mode
    if (typeof row.permissionMode === 'string') session.settingsAt = at
    const message = record(row.message)
    session.model = safe(message.model) || session.model
    const content = message.content
    let rowKey = typeof row.parentUuid === 'string' ? lineage.get(row.parentUuid) : undefined
    let blockParent = rowKey
    const append = (event: AgentEvent, parent: number | undefined) => {
      if (parent !== undefined) event.parentKey = parent
      session.events.push(event)
      rowKey = event.key
    }
    const remember = () => {
      if (typeof row.uuid === 'string' && row.uuid.length <= 256 && rowKey !== undefined) lineage.set(row.uuid, rowKey)
    }
    if (typeof content === 'string' && row.type === 'user') {
      append({ key: ordinal * 1000, kind: 'User request', title: 'User request', input: displayText(content), at }, rowKey)
    }
    if (!Array.isArray(content)) { remember(); continue }
    let userTextAdded = false
    for (const [index, part] of content.entries()) {
      const block = record(part)
      if (row.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string'
        && typeof block.name === 'string' && !seen.has(block.id)) {
        seen.add(block.id)
        const access = fileAccess(block.name, block.input, session.cwd)
        const targets = fileTargets(block.name, block.input, { cwd: session.cwd, root: workspaceRoot }, ordinal * 1000 + index)
        const destinations = webTargets(block.name, block.input)
        const kind = block.name === 'Bash' ? 'Command' : 'Tool call'
        const step = directStep(block.name, block.input)
        const request: AgentEvent = { key: ordinal * 1000 + index,
          ...(block.id.length <= 256 ? { sourceId: 'claude-call:' + block.id } : {}), kind, title: safe(block.name),
          input: step.sensitive ? '[content hidden]' : displayText(JSON.stringify(block.input ?? {})),
          at, requestAt: at, steps: [step], ...(targets.length ? { fileTargets: targets } : {}),
          ...(destinations.length ? { webTargets: destinations } : {}), ...(access.length ? { access } : {}),
          ...(block.name === 'Bash' && shellHint('bash', block.input) ? { commandHint: shellHint('bash', block.input) } : {}) }
        calls.set(block.id, request)
        append(request, blockParent)
      } else if (row.type === 'user' && block.type === 'text' && typeof block.text === 'string' && !userTextAdded) {
        const text = content.map(record).filter(item => item.type === 'text' && typeof item.text === 'string')
          .map(item => displayText(item.text)).join(' ')
        append({ key: ordinal * 1000 + index, kind: 'User request', title: 'User request', input: displayText(text), at }, rowKey)
        userTextAdded = true
      } else if (row.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        const call = calls.get(block.tool_use_id)
        if (!call || call.result !== undefined) continue
        call.result = call.steps?.some(step => step.sensitive) ? '[content hidden]' :
          toolOutput(block.content, call.steps ?? [], false).text
        call.completedAt = at
        rowKey = call.key
        if (typeof block.is_error === 'boolean') call.failed = block.is_error
      } else if (row.type === 'assistant' && block.type === 'text' && typeof block.text === 'string') {
        append({ key: ordinal * 1000 + index, kind: 'Assistant response',
          title: 'Assistant response', input: displayText(block.text), at }, rowKey)
        blockParent = rowKey
      }
    }
    remember()
  }
  if (!session.id) throw new Error('The file has no supported Claude session identity.')
  session.instructionLoads = loads.loads
  session.insights = insights.finish()
  if (session.limited) session.insights.partial = true
  summarize(session)
  session.events.sort((a, b) => b.at - a.at || b.key - a.key)
  session.timelineEvents = [
    ...session.events.filter(event => event.kind === 'User request').slice(0, 300),
    ...session.events.filter(event => event.kind === 'Assistant response').slice(0, 300),
    ...session.events.filter(event => event.kind === 'Tool call' || event.kind === 'Command').slice(0, 300),
  ].sort((a, b) => b.at - a.at || b.key - a.key)
  if (session.events.length > 300) { session.events.length = 300; session.limited = true }
  session.observability = readObservability(text, session.provider, session.id)
  return session
}
