import { fileAccess } from './access.ts'
import { fileTargets, reportedFileTargets } from './access-records.ts'
import { directStep, displayText } from './tool-record.ts'
import type { AgentEvent } from './session'

type Context = { key: number; at: number; cwd?: string; root?: string }
const record = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

function workingDirectory(value: unknown, fallback?: string) {
  if (typeof value !== 'string') return fallback
  if (value.startsWith('/')) return value
  try {
    const url = new URL(value)
    return url.protocol === 'file:' && (!url.hostname || url.hostname === 'localhost')
      ? decodeURIComponent(url.pathname) : fallback
  } catch { return fallback }
}

function commandText(value: unknown): string {
  if (typeof value === 'string') return value
  if (!Array.isArray(value) || !value.length || value.length > 100 || !value.every(v => typeof v === 'string')) return ''
  // Codex can record an argv array, including a shell's -c command.
  if (value.length === 3 && /(?:^|\/)(?:ba|z|da|k)?sh$/.test(value[0]) && /^-[il]*c$/.test(value[1])) return value[2]
  return JSON.stringify(value)
}

// A runtime item can have an ID unrelated to the enclosing tool request.
// Only an explicit matching ID connects the two records.
export function applyRuntimeItem(item: Record<string, unknown>, context: Context, calls: Map<string, AgentEvent>,
  seen: Set<string>, events: AgentEvent[]) {
  if (!['CommandExecution', 'FileChange'].includes(String(item.type)) ||
    typeof item.id !== 'string' || !/^[\w.-]{1,256}$/.test(item.id)) return
  const identity = String(item.type) + ':' + item.id
  if (seen.has(identity)) return
  seen.add(identity)
  const explicit = typeof item.call_id === 'string' ? item.call_id : item.id
  const candidate = calls.get(explicit)
  const cwd = workingDirectory(item.cwd, context.cwd)
  if (item.type === 'CommandExecution') {
    const linked = candidate?.kind === 'Command' ? candidate : undefined
    const command = commandText(item.command)
    const step = directStep('exec_command', { cmd: command })
    const event: AgentEvent = linked ?? {
      key: context.key, at: context.at, sourceId: 'codex-runtime:' + identity, kind: 'Command',
      title: 'Command execution', input: step.request, steps: [step], runtimeRecord: 'command',
      access: fileAccess('exec_command', { cmd: command }, cwd),
      fileTargets: fileTargets('exec_command', { cmd: command }, { cwd, root: context.root }, context.key)
    }
    if (!linked) events.push(event)
    event.runtimeItemId = item.id
    event.completedAt = context.at
    if (item.status === 'declined') {
      event.commandStatus = 'declined'
      if (event.escalationRequested) event.approvalEvidence = {
        decision: 'Blocked', method: 'Sandbox escalation requested', source: 'Codex command status: declined'
      }
    } else if ((item.status === 'completed' || item.status === 'failed') && Number.isInteger(item.exit_code)) {
      event.execution = true
      event.exit = item.exit_code as number
      if (item.status === 'failed') event.failed = true
    } else if (item.status === 'failed') event.failed = true
    if (typeof item.aggregated_output === 'string') {
      event.result = event.access?.some(a => a.sensitive) || event.steps?.some(s => s.sensitive)
        ? '[content hidden]' : displayText(item.aggregated_output)
    }
    return
  }
  const targets = reportedFileTargets(item.changes, { cwd, root: context.root }, context.key)
  const linked = candidate?.kind === 'Tool call' && !candidate.codeMode && !candidate.fileChangeStatus
    && (candidate.fileTargets?.length || /^(?:apply_patch|edit|multiedit|write|create_file|delete_file)$/i.test(candidate.title))
    ? candidate : undefined
  const event: AgentEvent = linked ?? {
    key: context.key, at: context.at, sourceId: 'codex-runtime:' + identity, kind: 'Tool call',
    title: 'File change record', input: targets.map(t => t.operation + ' · ' + t.label).join('\n'),
    runtimeRecord: 'file-change'
  }
  if (!linked) events.push(event)
  event.runtimeItemId = item.id
  event.completedAt = context.at
  event.fileChangeStatus = item.status === 'completed' || item.status === 'failed' || item.status === 'declined'
    ? item.status : 'unknown'
  if (event.fileChangeStatus === 'completed') event.failed = false
  if (event.fileChangeStatus === 'failed') event.failed = true
  const mergedTargets = [...(event.fileTargets ?? [])]
  for (const target of targets) {
    const index = mergedTargets.findIndex(prior => prior.id === target.id && prior.operation === target.operation)
    if (index < 0) mergedTargets.push(target)
    else mergedTargets[index] = { ...target, ...(mergedTargets[index].proposedPatch ? { proposedPatch: mergedTargets[index].proposedPatch } : {}) }
  }
  event.fileTargets = mergedTargets
  const access = targets.flatMap(target => target.masked
    ? [{ operation: target.operation === 'Edit' ? 'Edit' as const : 'Change' as const, target: 'Path hidden', sensitive: true }]
    : target.path ? fileAccess(target.operation === 'Edit' ? 'edit' : 'create_file', { path: target.path }, context.root ?? cwd)
      : [{ operation: target.operation === 'Edit' ? 'Edit' as const : 'Change' as const, target: target.label, sensitive: false }]
  ).map(entry => ({ ...entry, reportedChange: true }))
  const merged = new Map<string, NonNullable<AgentEvent['access']>[number]>()
  for (const entry of [...(event.access ?? []), ...access])
    merged.set([entry.operation, entry.folder?.path ?? '', entry.target, entry.sensitive].join(':'), entry)
  event.access = [...merged.values()]
}
