// Transparent JSONL proxy for a Codex app-server client. Only approval metadata is stored.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, constants, lstatSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const methods = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
  'item/permissions/requestApproval', 'mcpServer/elicitation/request'])
const uuid = v => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? v.toLowerCase() : undefined
const itemId = v => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(v) ? v : undefined
const object = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {}
const rpcId = v => typeof v === 'string' && v.length <= 256 || Number.isSafeInteger(v) ? typeof v + ':' + v : undefined

function decisionOf(method, message) {
  if (message.error) return 'clientError'
  const result = object(message.result)
  const d = result.decision ?? result.action
  if (['accept', 'acceptForSession', 'decline', 'cancel'].includes(d)) return d
  if (d && typeof d === 'object' && Object.hasOwn(d, 'acceptWithExecpolicyAmendment')) return 'acceptWithRule'
  if (method === 'item/permissions/requestApproval' && Object.hasOwn(result, 'permissions')) {
    const permissions = object(result.permissions)
    const granted = Object.values(permissions).some(v => v != null && v !== false &&
      (typeof v !== 'object' || Object.keys(v).length > 0))
    return granted ? (result.scope === 'session' ? 'acceptForSession' : 'acceptForTurn') : 'noGrant'
  }
  return 'unknown'
}

export function createRecorder({ home = process.env.CODEX_HOME || join(homedir(), '.codex'),
  now = Date.now, tick = () => process.hrtime.bigint(), write } = {}) {
  const pending = new Map()
  const persist = write ?? (record => {
    const base = resolve(home)
    const dir = join(base, 'scuba-approvals')
    mkdirSync(dir, { mode: 0o700, recursive: true })
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Invalid capture directory')
    const fd = openSync(join(dir, record.threadId + '.jsonl'),
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW || 0), 0o600)
    try { appendFileSync(fd, JSON.stringify(record) + '\n') } finally { closeSync(fd) }
  })
  // Capture failures must never interrupt the client or alter a decision.
  const save = record => { try { persist(record) } catch {} }
  function finish(key, decision) {
    const entry = pending.get(key)
    if (!entry) return
    pending.delete(key)
    const waitMs = Number((tick() - entry.tick) / 1000000n)
    save({ ...entry.record, decision, respondedAt: now(), waitMs: Math.max(0, waitMs) })
  }
  return {
    server(message) {
      const m = object(message), key = rpcId(m.id), p = object(m.params)
      if (methods.has(m.method) && key && !pending.has(key) && pending.size < 1024) {
        const threadId = uuid(p.threadId)
        if (!threadId) return
        const record = { captureId: randomUUID(), threadId, method: m.method, requestedAt: now(),
          ...(uuid(p.turnId) ? { turnId: uuid(p.turnId) } : {}),
          ...(itemId(p.itemId) ? { itemId: itemId(p.itemId) } : {}), decision: 'pending' }
        pending.set(key, { record, tick: tick() })
        save(record)
      } else if (m.method === 'serverRequest/resolved') {
        // Resolution can also mean the server cleared a request.
        const resolved = rpcId(p.requestId)
        if (resolved) {
          const entry = pending.get(resolved)
          if (entry && (!p.threadId || uuid(p.threadId) === entry.record.threadId)) {
            pending.delete(resolved); save({ ...entry.record, decision: 'cleared' })
          }
        }
      }
    },
    client(message) {
      const m = object(message), key = rpcId(m.id)
      if (!key || m.method || (!Object.hasOwn(m, 'result') && !Object.hasOwn(m, 'error'))) return
      const entry = pending.get(key)
      if (entry) finish(key, decisionOf(entry.record.method, m))
    }
  }
}

// Observe complete lines while forwarding the original bytes unchanged. Oversized
// lines are skipped for capture and continue through the proxy.
function observer(consume) {
  let parts = [], length = 0, skipped = false
  return chunk => {
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== 10) continue
      if (!skipped && length + i - start <= 8 * 1024 * 1024) {
        const line = Buffer.concat([...parts, chunk.subarray(start, i)])
        try { consume(JSON.parse(line.toString('utf8'))) } catch {}
      }
      parts = []; length = 0; skipped = false; start = i + 1
    }
    if (!skipped && start < chunk.length) {
      const part = chunk.subarray(start)
      if (length + part.length > 8 * 1024 * 1024) { parts = []; length = 0; skipped = true }
      else { parts.push(part); length += part.length }
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2)
  if (args[0] === '--') args.shift()
  if (!args.length) { process.stderr.write('Usage: node codex-approval-capture.mjs -- codex app-server\n'); process.exit(2) }
  const recorder = createRecorder()
  const child = spawn(args[0], args.slice(1), { stdio: ['pipe', 'pipe', 'inherit'], env: process.env })
  const fromServer = observer(recorder.server), fromClient = observer(recorder.client)
  child.stdout.on('data', chunk => { fromServer(chunk); if (!process.stdout.write(chunk)) child.stdout.pause() })
  process.stdout.on('drain', () => child.stdout.resume())
  process.stdin.on('data', chunk => { fromClient(chunk); if (!child.stdin.write(chunk)) process.stdin.pause() })
  child.stdin.on('drain', () => process.stdin.resume())
  process.stdin.on('end', () => child.stdin.end())
  child.stdin.on('error', () => {})
  child.on('error', () => { process.stderr.write('Could not start app-server.\n'); process.exitCode = 1 })
  child.on('close', code => { process.stdin.destroy(); process.exitCode = code ?? 1 })
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal))
}
