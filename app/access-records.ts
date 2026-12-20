import { fileAccess } from './access.ts'
const sensitivityReason = (path: string) => fileAccess('Read', { file_path: path })[0]?.sensitive
import type { FileAccess } from './access.ts'
import { outcome } from './activity-filters.ts'
import { displayText } from './tool-record.ts'
import type { AgentEvent } from './session'

export type FileOperation = 'Read' | 'Write' | 'Edit' | 'Create' | 'Delete' | 'Change'
export type FileEvidence = 'Tool request' | 'Shell hint' | 'Code hint'
export type Scope = 'Workspace' | 'Outside workspace' | 'Location unknown'
export type FileTarget = {
  id: string; label: string; path?: string; root?: string; scope: Scope
  operation: FileOperation; evidence: FileEvidence; masked: boolean
  proposedPatch?: string
}
export type Destination = { host: string; path?: string; action: 'Fetch' | 'Open' | 'Find' }
export type PathContext = { cwd?: string; root?: string }
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
function argsOf(raw: unknown) {
  if (typeof raw === 'string') { try { return obj(JSON.parse(raw)) } catch { return {} } }
  return obj(raw)
}
function absolute(value?: string): string | undefined {
  if (!value?.startsWith('/') || /[\\\u0000-\u001f]/.test(value)) return undefined
  const parts: string[] = []
  for (const part of value.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}
function safePath(path: string) {
  return !sensitivityReason(path) && !/(?:^|\/)(?:\.config|secrets?|private|tokens?)(?:\/|$)/i.test(path)
    && path.split('/').every(part => !part || (/^[\p{L}\p{N}._ -]{1,80}$/u.test(part)
      && !/^(?:sk-|ghp_|github_pat_|AKIA)/.test(part)))
}
export function recordedRoot(value: unknown) {
  if (typeof value !== 'string') return undefined
  const root = absolute(value)
  return root && safePath(root) ? root : undefined
}
function makeTarget(raw: string, operation: FileOperation, evidence: FileEvidence, context: PathContext, index: string): FileTarget {
  const cwd = absolute(context.cwd)
  const full = absolute(raw.startsWith('/') ? raw : cwd ? cwd + '/' + raw : '')
  const root = recordedRoot(context.root)
  const masked = !!sensitivityReason(raw) || (!!full && !safePath(full)) || (!full && !safePath(raw))
  if (masked) return { id: 'hidden:' + index, label: 'Sensitive file', scope: 'Location unknown', operation, evidence, masked: true }
  const label = raw.split('/').filter(Boolean).at(-1) ?? ''
  if (!full || !label || label === '.' || label === '..') {
    return { id: 'unknown:' + index, label: /^[\p{L}\p{N}._ -]{1,80}$/u.test(label) ? label : 'File location unknown',
      scope: 'Location unknown', operation, evidence, masked: false }
  }
  const scope: Scope = !root ? 'Location unknown' : full === root || full.startsWith(root === '/' ? '/' : root + '/')
    ? 'Workspace' : 'Outside workspace'
  return { id: 'path:' + full, label: full.split('/').at(-1) ?? label, path: full,
    ...(scope === 'Workspace' ? { root } : {}), scope, operation, evidence, masked: false }
}

// Only structured file tools, patch headers and simple single-file shell reads.
export function fileTargets(name: string, raw: unknown, context: PathContext, eventKey: number): FileTarget[] {
  const tool = name.toLowerCase(), args = argsOf(raw)
  const items: { path: string; operation: FileOperation; evidence: FileEvidence; patch?: string }[] = []
  const path = [args.file_path, args.filePath, args.path, args.notebook_path].find(v => typeof v === 'string')
  const operations: Record<string, FileOperation> = {
    read: 'Read', read_file: 'Read', view_file: 'Read', edit: 'Edit', multiedit: 'Edit', notebookedit: 'Edit',
    write: 'Write', create_file: 'Create', delete_file: 'Delete'
  }
  if (typeof path === 'string' && Object.hasOwn(operations, tool)) items.push({ path, operation: operations[tool], evidence: 'Tool request' })
  if (tool === 'apply_patch' && typeof raw === 'string') {
    for (const match of raw.matchAll(/^\*\*\* (Update|Add|Delete) File: ([^\r\n]+)([\s\S]*?)(?=^\*\*\* (?:Update|Add|Delete) File:|^\*\*\* End Patch|$(?![\s\S]))/gm)) {
      items.push({ path: match[2], operation: match[1] === 'Update' ? 'Edit' : match[1] === 'Add' ? 'Create' : 'Delete',
        evidence: 'Tool request', patch: match[3].trim() ? match[0] : undefined })
      if (items.length >= 100) break
    }
  }
  if (['exec_command', 'shell', 'shell_command', 'bash'].includes(tool)) {
    const command = [args.cmd, args.command].find(v => typeof v === 'string')
    const match = typeof command === 'string' && /^(?:cat|head|tail)\s+(?:--\s+)?["']?([^\s"';&|<>]+)["']?\s*$/.exec(command.trim())
    if (match) items.push({ path: match[1], operation: 'Read', evidence: 'Shell hint' })
  }
  const seen = new Set<string>()
  return items.flatMap((item, index) => {
    const key = item.operation + ':' + item.path
    if (seen.has(key)) return []
    seen.add(key)
    const workdir = item.evidence === 'Shell hint' && typeof args.workdir === 'string' ? args.workdir : context.cwd
    const target = makeTarget(item.path, item.operation, item.evidence, { ...context, cwd: workdir }, eventKey + ':' + index)
    if (item.patch && !target.masked) target.proposedPatch = displayText(item.patch)
    return [target]
  })
}

// Code-mode literals describe possible requests. Their reduced names cannot
// establish a directory or a shared file identity.
export function codeFileHints(access: FileAccess[], eventKey: number): FileTarget[] {
  return access.map((item, index) => ({
    id: 'hint:' + eventKey + ':' + index, label: item.target, scope: 'Location unknown',
    operation: item.operation, evidence: 'Code hint', masked: item.sensitive
  }))
}

function safeEndpoint(raw: unknown, action: Destination['action']): Destination | undefined {
  if (typeof raw !== 'string' || raw.length > 4096) return undefined
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return undefined
  const host = url.host
  let hideNext = false
  const segments = url.pathname.split('/').filter(Boolean).map(segment => {
    let decoded: string
    try { decoded = decodeURIComponent(segment) } catch { return '[redacted]' }
    const sensitive = /(?:token|secret|password|passwd|credential|cookie|auth|api[-_]?key|session|private)/i.test(decoded)
    const hidden = hideNext || sensitive || !/^[a-zA-Z0-9._~-]{1,64}$/.test(decoded)
      || /^(?:sk-|ghp_|github_pat_|AKIA)/.test(decoded) || (decoded.length > 24 && /[0-9]/.test(decoded) && /[a-zA-Z]/.test(decoded))
    hideNext = sensitive
    return hidden ? '[redacted]' : decoded
  })
  return { host, ...(segments.length ? { path: '/' + segments.join('/') } : {}), action }
}

// Only explicit URL fields on supported web tools establish a destination.
export function webTargets(name: string, raw: unknown): Destination[] {
  const tool = name.toLowerCase(), args = argsOf(raw)
  const candidates: (Destination | undefined)[] = []
  if (['webfetch', 'web_fetch'].includes(tool)) candidates.push(safeEndpoint(args.url, 'Fetch'))
  if (['web__run', 'web.run'].includes(tool)) {
    for (const [field, action] of [['open', 'Open'], ['find', 'Find']] as const) {
      if (Array.isArray(args[field])) for (const item of args[field].slice(0, 50)) {
        candidates.push(safeEndpoint(obj(item).ref_id, action))
      }
    }
  }
  const unique = new Map<string, Destination>()
  for (const item of candidates) if (item) unique.set(item.host + (item.path ?? '') + ':' + item.action, item)
  return [...unique.values()]
}

export type AccessEvent = AgentEvent & { fileTargets?: FileTarget[]; webTargets?: Destination[] }
export type FileEntry = { event: AgentEvent; target: FileTarget }
export type NetworkEntry = { event: AgentEvent; target: Destination }
export function accessEntries(records: AccessEvent[]) {
  const files: FileEntry[] = [], network: NetworkEntry[] = []
  const seen = new Set<string>()
  for (const event of records) {
    const identity = event.key + ':' + event.at
    if (seen.has(identity)) continue
    seen.add(identity)
    const fileKeys = new Set<string>(), networkKeys = new Set<string>()
    for (const target of event.fileTargets ?? []) {
      const key = target.id + ':' + target.operation
      if (!fileKeys.has(key)) { fileKeys.add(key); files.push({ event, target }) }
    }
    for (const target of event.webTargets ?? []) {
      const key = target.host + ':' + (target.path ?? '') + ':' + target.action
      if (!networkKeys.has(key)) { networkKeys.add(key); network.push({ event, target }) }
    }
  }
  return { files, network }
}
export const entryStatus = (event: AgentEvent) => {
  const result = outcome(event)
  return result === 'success' ? 'Success reported' : result === 'error' ? 'Error reported'
    : result === 'result' ? 'Result recorded' : 'No result recorded'
}
