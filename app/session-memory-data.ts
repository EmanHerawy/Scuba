import type { AgentEvent, Session } from './session'
import type { Harness } from './passport-data'

export type MemorySource = { id: string; agent: Harness; engine: string; profile?: string; selection: string }
export type MemoryFile = { key: string; path: string; scope: string; kind: string; modified_ms?: number | null }
export type MemoryResponse = {
  files: MemoryFile[]; partial: boolean; observed_ms: number; content: string | null
  commits: { revision: string; at: number }[] | null; history_available: boolean | null
}
export type LoadEvidence = { at: number; row: number; path?: string; directory?: string; source: string }
const object = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
export function safeMemoryPath(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.startsWith('/') || v.length > 768 || /(?:^|[/. _-])(?:secrets?|credentials?|passwords?|tokens?|private|\.ssh|\.aws|\.env)(?:$|[/. _-])/i.test(v)) return undefined
  if (!v.split('/').slice(1).every(p => p && p !== '.' && p !== '..' && /^[\p{L}\p{N} ._-]{1,100}$/u.test(p))) return undefined
  return v
}
export class LoadCollector {
  readonly loads: LoadEvidence[] = []
  private add(at: number, row: number, source: string, raw: unknown, directory = false) {
    const path = safeMemoryPath(raw)
    if (!path || this.loads.length >= 300) return
    if (!directory && !/(?:^|\/)(?:AGENTS(?:\.override)?|CLAUDE(?:\.local)?)\.md$|\/memory\/[\w.-]+\.md$/.test(path)) return
    this.loads.push({ at, row, source, ...(directory ? { directory: path } : { path }) })
  }
  codex(row: number, at: number, type: unknown, payload: Record<string, unknown>) {
    if (type !== 'response_item' || payload.type !== 'message' || payload.role !== 'user' || !Array.isArray(payload.content)) return
    for (const part of payload.content.map(object)) {
      if (part.type !== 'input_text' || typeof part.text !== 'string') continue
      const match = /^# AGENTS(?:\.override)?\.md instructions for (\/[^\r\n]+)\r?\n\s*<INSTRUCTIONS>/.exec(part.text)
      if (match) this.add(at, row, 'Codex instruction block', match[1].trim(), true)
    }
  }
  claude(row: number, at: number, record: Record<string, unknown>) {
    if (record.type !== 'attachment') return
    const attachment = object(record.attachment)
    if (attachment.type === 'nested_memory') this.add(at, row, 'Claude nested memory attachment', attachment.path)
    if (attachment.type === 'instructions') {
      const paths = Array.isArray(attachment.paths) ? attachment.paths : Array.isArray(attachment.files) ? attachment.files : []
      for (const p of paths) this.add(at, row, 'Claude instructions attachment', typeof p === 'string' ? p : object(p).path)
    }
  }
}
export type MemoryRequest = { event: AgentEvent; operation: string; evidence: string; patch?: string }
export function memoryRequests(session: Session, path: string): MemoryRequest[] {
  return (session.timelineEvents ?? session.events).flatMap(event => (event.fileTargets ?? [])
    .filter(t => !t.masked && t.path === path).map(t => ({ event, operation: t.operation, evidence: t.evidence,
      ...(t.proposedPatch ? { patch: safeMemoryText(t.proposedPatch) } : {}) }))).sort((a, b) => a.event.at - b.event.at)
}
export function safeMemoryText(text: string) {
  let key = false
  return text.slice(0, 65536).split('\n').map(line => {
    const upper = line.toUpperCase()
    if (upper.includes('-----BEGIN ') && upper.includes('PRIVATE KEY-----')) key = true
    const hide = key || /(?:api[ _-]?key|access[ _-]?token|authorization|password|passwd|secret|credential|bearer|(?:sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]{8,}|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069])/i.test(line)
    if (upper.includes('-----END ') && upper.includes('PRIVATE KEY-----')) key = false
    return hide ? '[Sensitive line hidden]' : line
  }).join('\n')
}
export type DiffLine = { kind: 'same' | 'add' | 'remove'; text: string }
// Bound the comparison matrix for large files. Content remains available separately.
export function diffLines(before: string, after: string): DiffLine[] | null {
  const a = before.split('\n'), b = after.split('\n')
  if (a.length > 800 || b.length > 800) return null
  const width = b.length + 1, table = new Uint16Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    table[i * width + j] = a[i] === b[j] ? 1 + table[(i + 1) * width + j + 1]
      : Math.max(table[(i + 1) * width + j], table[i * width + j + 1])
  const result: DiffLine[] = []
  let i = 0, j = 0
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { result.push({ kind: 'same', text: a[i++] }); j++ }
    else if (i < a.length && (j === b.length || table[(i + 1) * width + j] >= table[i * width + j + 1])) result.push({ kind: 'remove', text: a[i++] })
    else result.push({ kind: 'add', text: b[j++] })
  }
  return result
}
export async function fetchMemory(source: MemorySource, action: 'list' | 'content' | 'history', signal: AbortSignal, key?: string, revision?: string): Promise<MemoryResponse> {
  const token = document.querySelector<HTMLMetaElement>('meta[name="scuba-session"]')?.content ?? ''
  const query = new URLSearchParams({ selection: source.selection, agent: source.agent, engine: source.engine, action })
  if (source.profile) query.set('profile', source.profile)
  if (key) query.set('key', key)
  if (revision) query.set('revision', revision)
  const response = await fetch('/api/passport/' + source.id + '/memory?' + query, {
    signal, cache: 'no-store', headers: { 'x-scuba-session': token }
  })
  if (!response.ok) throw new Error('The verified file source is unavailable.')
  return await response.json() as MemoryResponse
}
