import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { once } from 'node:events'

const home = await mkdtemp(join(tmpdir(), 'scuba-capture-test-'))
const thread = '00000000-0000-0000-0000-000000000001'
const server = `
  const request = {id:7,method:'item/commandExecution/requestApproval',params:{
    threadId:'${thread}',itemId:'cmd_1',reason:'private prompt canary'}};
  process.stdout.write(JSON.stringify(request)+'\\n');
  process.stdin.on('data', chunk => process.stdout.write(chunk));
`
try {
  const child = spawn(process.execPath, ['scripts/codex-approval-capture.mjs', '--', process.execPath, '-e', server],
    { env: { ...process.env, CODEX_HOME: home }, stdio: ['pipe', 'pipe', 'pipe'] })
  const exit = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  const received = []
  for await (const line of lines) {
    received.push(JSON.parse(line))
    if (received.length === 1) child.stdin.end(JSON.stringify({ id: 7, result: { decision: 'accept' } }) + '\n')
  }
  assert.equal((await exit)[0], 0)
  assert.equal(received.length, 2)
  assert.equal(received[0].params.reason, 'private prompt canary')
  assert.equal(received[1].result.decision, 'accept')
  const path = join(home, 'scuba-approvals', thread + '.jsonl')
  const text = await readFile(path, 'utf8')
  assert.equal(text.includes('private prompt canary'), false)
  const records = text.trim().split('\n').map(JSON.parse)
  assert.equal(records.length, 2)
  assert.equal(records[0].decision, 'pending')
  assert.equal(records[1].decision, 'accept')
  assert.equal(records[1].captureId, records[0].captureId)
  assert.ok(records[1].waitMs >= 0)
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o077, 0)
  console.log('Transparent proxy, private metadata and client timing passed')
} finally { await rm(home, { recursive: true, force: true }) }
