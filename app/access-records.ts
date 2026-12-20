import { fileAccess } from './access.ts'
const sensitivityReason = (path: string) => fileAccess('Read', { file_path: path })[0]?.sensitive
import { outcome } from './activity-filters.ts'
import { displayText, sensitiveInput } from './tool-record.ts'
import type { ToolStep } from './tool-record.ts'
import type { AgentEvent } from './session'

export type FileOperation = 'Read' | 'Write' | 'Edit' | 'Create' | 'Delete' | 'Change'
export type FileEvidence = 'Tool request' | 'Shell hint' | 'Code hint' | 'File change record'
export type Scope = 'Workspace' | 'Outside workspace' | 'Location unknown'
export type FileTarget = {
  id: string; label: string; path?: string; root?: string; scope: Scope
  operation: FileOperation; evidence: FileEvidence; masked: boolean
  proposedPatch?: string
}
export type Destination = {
  host?: string; path?: string; query?: string; reference?: string
  action: 'Fetch' | 'Open' | 'Find' | 'Search' | 'Image search' | 'Search result'; inferred?: boolean
}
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
  if (masked) return { id: 'hidden:' + index, label: 'Path hidden', scope: 'Location unknown', operation, evidence, masked: true }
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
export function fileTargets(name: string, raw: unknown, context: PathContext, eventKey: number | string): FileTarget[] {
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

// Literal requests retain their paths when the submitted code supplies one.
export function codeFileHints(steps: ToolStep[], context: PathContext, eventKey: number): FileTarget[] {
  return steps.flatMap((step, index) => {
    if (step.sensitive) return step.access.map((item, n): FileTarget => ({
      id: 'hidden:' + eventKey + ':' + index + ':' + n, label: 'Path hidden',
      scope: 'Location unknown', operation: item.operation, evidence: 'Code hint', masked: true
    }))
    const raw = ['exec_command', 'shell', 'shell_command', 'bash'].includes(step.name.toLowerCase())
      ? { cmd: step.request } : step.request
    return fileTargets(step.name, raw, context, eventKey + ':step:' + index).map(({ proposedPatch: _patch, ...target }) => ({
      ...target, evidence: 'Code hint' as const
    }))
  })
}

// Codex reports file changes as a path-keyed map. Never retain file contents
// or diffs from these records in the access index.
export function reportedFileTargets(changes: unknown, context: PathContext, eventKey: number): FileTarget[] {
  const entries: [string, unknown][] = Array.isArray(changes)
    ? changes.map(value => [String(obj(value).path ?? ''), obj(value).kind ?? obj(value).type])
    : Object.entries(obj(changes)).map(([path, value]) => [path, obj(value).type])
  return entries.slice(0, 100).flatMap(([path, kind], index) => {
    const operation = kind === 'add' ? 'Create' : kind === 'update' ? 'Edit' : kind === 'delete' ? 'Delete' : undefined
    return path && operation ? [makeTarget(path, operation, 'File change record', context, eventKey + ':' + index)] : []
  })
}

function safeEndpoint(raw: unknown, action: 'Fetch' | 'Open' | 'Find' | 'Search result'): Destination | undefined {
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

// Search terms and opaque references are useful even when no URL is recorded.
// Keep them separate from addresses and remove sensitive query contents.
function safeQuery(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined
  if (sensitiveInput(value) || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value)) return '[Query hidden]'
  return displayText(value.trim(), 240)
}
function destinationKey(item: Destination) {
  return JSON.stringify([item.host, item.path, item.query, item.reference, item.action, !!item.inferred])
}
export function webTargets(name: string, raw: unknown): Destination[] {
  const tool = name.toLowerCase(), args = argsOf(raw)
  const candidates: (Destination | undefined)[] = []
  if (['webfetch', 'web_fetch'].includes(tool)) candidates.push(safeEndpoint(args.url, 'Fetch'))
  if (['web__run', 'web.run', 'web_search', 'websearch'].includes(tool)) {
    const addQuery = (value: unknown, action: 'Search' | 'Image search') => {
      const query = safeQuery(value)
      if (query) candidates.push({ query, action })
    }
    const searches = args.search_query
    if (Array.isArray(searches)) for (const item of searches.slice(0, 50)) addQuery(typeof item === 'string' ? item : obj(item).q, 'Search')
    else if (typeof searches === 'string') addQuery(searches, 'Search')
    if (typeof args.query === 'string') addQuery(args.query, 'Search')
    if (Array.isArray(args.image_query)) for (const item of args.image_query.slice(0, 50)) addQuery(obj(item).q, 'Image search')
    for (const [field, action] of [['open', 'Open'], ['find', 'Find']] as const) {
      if (!Array.isArray(args[field])) continue
      for (const item of args[field].slice(0, 50)) {
        const ref = obj(item).ref_id
        const address = safeEndpoint(ref, action)
        if (address) candidates.push(address)
        else if (typeof ref === 'string' && /^turn\d+(?:search|view|news|image|fetch)\d+$/.test(ref))
          candidates.push({ reference: ref, action })
      }
    }
  }
  const unique = new Map<string, Destination>()
  for (const item of candidates) if (item) unique.set(destinationKey(item), item)
  return [...unique.values()]
}

// Native web-search records can describe a search or a page action.
export function webCallTargets(raw: unknown): Destination[] {
  const action = obj(raw)
  const kind = typeof action.type === 'string' ? action.type.toLowerCase().replace(/[_-]/g, '') : ''
  if (kind === 'openpage' || kind === 'findinpage') {
    const target = safeEndpoint(action.url, kind === 'openpage' ? 'Open' : 'Find')
    return target ? [target] : []
  }
  const searches = Array.isArray(action.queries) ? action.queries : []
  return webTargets('web__run', {
    search_query: searches,
    query: !kind || kind === 'search' ? action.query : undefined
  })
}

// Search results identify returned pages, without establishing that a page was opened.
export function webResultTargets(raw: unknown): Destination[] {
  if (!Array.isArray(raw)) return []
  const targets = new Map<string, Destination>()
  for (const result of raw.slice(0, 20)) {
    const item = obj(result)
    if (item.type !== 'text_result') continue
    const target = safeEndpoint(item.url, 'Search result')
    if (target) targets.set(destinationKey(target), target)
  }
  return [...targets.values()]
}

// Literal calls in submitted code may be conditional or never executed.
export function codeWebHints(steps: ToolStep[]): Destination[] {
  return steps.flatMap(step => {
    if (step.sensitive) return []
    return webTargets(step.name, step.request).map(target => ({ ...target, inferred: true }))
  })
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
      const key = destinationKey(target)
      if (!networkKeys.has(key)) { networkKeys.add(key); network.push({ event, target }) }
    }
  }
  return { files, network }
}
export const entryStatus = (event: AgentEvent, target?: FileTarget) => {
  if (event.fileChangeStatus && target && target.evidence !== 'File change record') return 'Request recorded'
  if (event.fileChangeStatus) return event.fileChangeStatus === 'completed' ? 'Change completed (reported)'
    : event.fileChangeStatus === 'failed' ? 'Change failed' : event.fileChangeStatus === 'declined' ? 'Change declined' : 'Change status unavailable'
  if (event.commandStatus === 'declined') return 'Execution declined'
  if (event.kind === 'Command' && event.execution && event.exit != null && !event.reportedByCode)
    return 'Command exited ' + event.exit
  const result = outcome(event)
  return result === 'success' ? 'Success reported' : result === 'error' ? 'Error reported'
    : result === 'result' ? 'Result recorded' : 'No result recorded'
}
