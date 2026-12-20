import { fileAccess } from './access.ts'
import type { FileAccess } from './access.ts'

export type ToolStep = {
  name: string
  label: string
  request: string
  preview: string
  inferred: boolean
  sensitive: boolean
  access: FileAccess[]
}

const object = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}

// Session text is untrusted. Keep previews bounded, remove terminal escapes and
// mask recognizable credentials. Unlabelled private data can still remain.
export function displayText(value: unknown, limit = 12000): string {
  if (typeof value !== 'string') return ''
  const clean = value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(clean)) return '[Control sequence withheld]'
  const masked = clean.split('\n').map(line => {
    if (/(?:authorization|password|passwd|api[_-]?key|access[_-]?token|private[_-]?key|secret|credential|cookie|token)\s*["']?\s*[:=]/i.test(line)) return '[Redacted line]'
    return line.replace(/\bBearer\s+\S+|\b(?:sk-|ghp_|github_pat_|AKIA)[A-Za-z0-9_-]+|https?:\/\/[^\s/@]+:[^\s/@]+@/gi, '[Redacted]')
  }).join('\n')
  return masked.length > limit ? masked.slice(0, limit) + '\n[Truncated]' : masked
}

export function sensitiveInput(value: unknown) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '')
  return /(?:^|[\s/\\'"\x60=])(?:\.env(?:\.[\w.-]+)?|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|credentials?(?:\.[\w.-]+)?|auth\.json|id_(?:rsa|ed25519|ecdsa)|[\w.-]+\.(?:pem|key|p12|pfx))(?=$|[\s/\\'"\x60;&|<>])/i.test(text)
    || /(?:password|passwd|api[_-]?key|access[_-]?token|private[_-]?key|secret|authorization)\s*["']?\s*[:=]/i.test(text)
}

function parseInput(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try { return JSON.parse(raw) } catch { return raw }
}

// Read literal JavaScript data only. Expressions, interpolation and function
// calls are never evaluated. Unsupported arguments remain unavailable.
class Literals {
  i: number
  private source: string
  constructor(source: string, start: number) { this.source = source; this.i = start }
  space() {
    while (/\s/.test(this.source[this.i] ?? '') && this.i < this.source.length) this.i++
  }
  string(): string {
    const quote = this.source[this.i++]
    let out = ''
    while (this.i < this.source.length && out.length <= 12000) {
      const c = this.source[this.i++]
      if (c === quote) return out
      if (quote === '`' && c === '$' && this.source[this.i] === '{') throw Error('dynamic')
      if (c !== '\\') { if (quote !== '`' && /[\r\n]/.test(c)) throw Error('newline'); out += c; continue }
      const e = this.source[this.i++]
      const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0', '\\': '\\', '"': '"', "'": "'", '`': '`', '$': '$' }
      if (Object.hasOwn(escapes, e)) out += escapes[e]
      else if (e === 'u' || e === 'x') {
        const n = e === 'u' ? 4 : 2, hex = this.source.slice(this.i, this.i + n)
        if (!new RegExp('^[0-9a-fA-F]{' + n + '}$').test(hex)) throw Error('escape')
        out += String.fromCharCode(parseInt(hex, 16)); this.i += n
      } else if (e === '\n') continue
      else throw Error('escape')
    }
    throw Error('string')
  }
  value(depth = 0): unknown {
    if (depth > 8) throw Error('depth')
    this.space()
    const c = this.source[this.i]
    if (c === '"' || c === "'" || c === '`') return this.string()
    if (c === '{' || c === '[') {
      this.i++; const result: Record<string, unknown> | unknown[] = c === '{' ? Object.create(null) : []
      const end = c === '{' ? '}' : ']'
      for (let n = 0; n < 100; n++) {
        this.space()
        if (this.source[this.i] === end) { this.i++; return result }
        if (c === '{') {
          const q = this.source[this.i]
          const key = q === '"' || q === "'" ? this.string() : this.source.slice(this.i).match(/^[A-Za-z_$][\w$]*/)?.[0]
          if (!key || ['__proto__', 'constructor', 'prototype'].includes(key)) throw Error('key')
          if (q !== '"' && q !== "'") this.i += key.length
          this.space(); if (this.source[this.i++] !== ':') throw Error('colon')
          ;(result as Record<string, unknown>)[key] = this.value(depth + 1)
        } else (result as unknown[]).push(this.value(depth + 1))
        this.space()
        if (this.source[this.i] === end) { this.i++; return result }
        if (this.source[this.i++] !== ',') throw Error('comma')
      }
      throw Error('size')
    }
    const literal = this.source.slice(this.i).match(/^(?:true|false|null|-?\d+(?:\.\d+)?)(?![\w$])/)?.[0]
    if (!literal) throw Error('expression')
    this.i += literal.length
    return JSON.parse(literal)
  }
}

function label(name: string, data: unknown): string {
  const args = object(data)
  const cmd = typeof args.cmd === 'string' ? args.cmd : typeof args.command === 'string' ? args.command : ''
  if (['exec_command', 'shell', 'shell_command', 'bash'].includes(name.toLowerCase())) {
    const executable = cmd.trim().match(/^(pwd|ls|rg|grep|find|cat|head|tail|sed|git|docker|cargo|npm|node|python3)(?:\s+(status|diff|log|show|branch|ps|inspect|logs|stats|build|test|check|run))?(?=\s|$|[;&|])/i)
    return executable ? 'Shell · ' + executable[1] + (executable[2] ? ' ' + executable[2] : '') : 'Shell command'
  }
  if (['web__run', 'web.run', 'web_search'].includes(name)) {
    if (args.search_query) return 'Web search'
    if (args.open) return 'Open web page'
    if (args.find) return 'Find on web page'
    if (args.image_query) return 'Image search'
    return 'Web'
  }
  return name.replaceAll('_', ' ')
}

function step(name: string, raw: unknown, inferred: boolean): ToolStep {
  const data = parseInput(raw)
  const access = fileAccess(name, data)
  const args = object(data)
  const command = ['exec_command', 'shell', 'shell_command', 'bash'].includes(name.toLowerCase())
    ? (typeof args.cmd === 'string' ? args.cmd : typeof args.command === 'string' ? args.command : undefined) : undefined
  const sensitive = sensitiveInput(command ?? raw) || access.some(item => item.sensitive)
  const request = sensitive ? '[Request hidden]' : displayText(command ??
    (typeof data === 'string' ? data : data == null ? '' : JSON.stringify(data, null, 2)))
  const searches = Array.isArray(args.search_query) ? args.search_query.map(item => object(item).q).filter((q): q is string => typeof q === 'string').join(' · ') : ''
  const preview = sensitive ? '[Request hidden]' : displayText(command ?? (searches || request), 200)
  return { name, label: label(name, data), request, preview, inferred, sensitive, access: access.map(item => ({ ...item, ...(inferred ? { inferred: true } : {}) })) }
}

// Skip strings and comments while looking for literal tools.NAME(...) calls.
export function codeSteps(source: string): ToolStep[] {
  if (source.length > 65536) return []
  const steps: ToolStep[] = []
  for (let i = 0; i < source.length && steps.length < 30;) {
    const c = source[i]
    if (c === '"' || c === "'" || c === '`') {
      const p = new Literals(source, i)
      try { p.string(); i = p.i } catch { return steps }
      continue
    }
    if (source.startsWith('//', i)) { const end = source.indexOf('\n', i + 2); i = end < 0 ? source.length : end + 1; continue }
    if (source.startsWith('/*', i)) { const end = source.indexOf('*/', i + 2); i = end < 0 ? source.length : end + 2; continue }
    if (c === 't' && (i === 0 || !/[\w$]/.test(source[i - 1]))) {
      const match = /^tools\.([A-Za-z_][\w]{0,63})\s*\(/.exec(source.slice(i))
      if (match) {
        const start = i + match[0].length, p = new Literals(source, start)
        let args: unknown
        try {
          args = p.value(); p.space()
          if (source[p.i] !== ')') args = undefined
        } catch { args = undefined }
        steps.push(step(match[1], args, true))
        i = args !== undefined ? p.i + 1 : start
        continue
      }
    }
    i++
  }
  return steps
}

export function directStep(name: string, raw: unknown): ToolStep { return step(name, raw, false) }

// Recognize the narrow script pattern that prints the runner's own exit code
// in a separate text block. Arbitrary output containing "exit_code" is data.
export type ExitPrint = 'text' | 'json'
export function printsCommandExit(source: string): ExitPrint | undefined {
  const start = /^\s*const\s+r\s*=\s*await\s+tools\.exec_command\s*\(/.exec(source)
  if (!start || source.length > 65536) return undefined
  const args = new Literals(source, start[0].length)
  try { args.value(); args.space() } catch { return undefined }
  const tail = source.slice(args.i)
  if (/^\s*\)\s*;\s*text\(\s*r\.output\s*\)\s*;\s*(?:if\s*\(\s*r\.session_id\s*\)\s*text\(\s*`session_id=\$\{r\.session_id\}`\s*\)\s*;\s*)?(?:if\s*\(\s*r\.exit_code\s*!==\s*undefined\s*\)\s*)?text\(\s*`exit_code=\$\{r\.exit_code\}`\s*\)\s*;?\s*$/.test(tail)) return 'text'
  if (/^\s*\)\s*;\s*text\(\s*JSON\.stringify\(\s*\{\s*exit_code\s*:\s*r\.exit_code\s*,\s*output\s*:\s*r\.output\s*\}\s*\)\s*\)\s*;?\s*$/.test(tail)) return 'json'
  return undefined
}

function outputText(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (Array.isArray(raw)) return raw.map(item => {
    const part = object(item)
    return (part.type === 'input_text' || part.type === 'text' || part.type === 'output_text') && typeof part.text === 'string' ? part.text : ''
  }).filter(Boolean).join('\n')
  return ''
}

export function toolOutput(raw: unknown, steps: ToolStep[], codeMode: boolean, printsExit?: ExitPrint) {
  let text = outputText(raw)
  let reportedExit: number | undefined
  const hidden = steps.some(item => item.sensitive)
  if (codeMode) {
    // Codex stores the outer script's status and its printed output in blocks.
    const header = /^Script completed\r?\nWall time:? [^\r\n]+\r?\nOutput:\r?\n/.exec(text)
    if (header) text = text.slice(header[0].length).replace(/^\r?\n/, '')
    if (header && steps.length === 1 && steps[0].name === 'exec_command') {
      const blocks = Array.isArray(raw) ? raw : []
      const last = object(blocks.at(-1))
      const printed = printsExit === 'text' && blocks.length >= 3 && last.type === 'input_text' && typeof last.text === 'string'
        ? /^exit_code=(-?\d{1,6})$/.exec(last.text) : null
      if (printed) {
        reportedExit = Number(printed[1])
        text = text.replace(/\r?\nexit_code=-?\d{1,6}\s*$/, '')
      }
      if (printsExit === 'json' && last.type === 'input_text') try {
        const result = object(JSON.parse(text))
        if (typeof result.exit_code === 'number' && Number.isInteger(result.exit_code) && typeof result.output === 'string') {
          reportedExit = result.exit_code
          text = result.output
        }
      } catch { /* the printed output may be ordinary text */ }
    }
  }
  return { text: hidden ? '[Output hidden]' : displayText(text) || '[Result recorded, text unavailable]', reportedExit }
}
