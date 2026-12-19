import assert from 'node:assert/strict'
import { fileAccess } from '../app/access.ts'
import { parseSession } from '../app/session.ts'

const id = '00000000-0000-0000-0000-000000000001'
const timestamp = '2026-01-01T02:00:00Z'
const claude = (type, message, extra = {}) => JSON.stringify({
  type, sessionId: id, timestamp, version: '2.1.346', cwd: '/workspace', permissionMode: 'default', message, ...extra
})
const lines = [
  claude('assistant', { model: 'test-model', content: [
    { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: '/workspace/.env' } },
    { type: 'tool_use', id: 'b', name: 'Edit', input: { file_path: '/workspace/main.ts', new_string: 'example' } },
  ] }),
  claude('user', { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'sensitive-canary', is_error: false }] }),
]
const session = parseSession(lines.join('\n'))
assert.equal(session.provider, 'Claude Code')
assert.equal(session.mode, 'default')
assert.equal(session.model, 'test-model')
const read = session.events.find(event => event.title === 'Read')
assert.deepEqual(read.access, [{ operation: 'Read', target: 'Sensitive file', sensitive: true, sensitivityReason: 'environment' }])
assert.equal(read.input, '[content hidden]')
assert.equal(read.result, '[content hidden]')
assert.equal(JSON.stringify(session).includes('sensitive-canary'), false)
assert.equal(session.events.find(event => event.title === 'Edit').access[0].target, 'main.ts')
assert.deepEqual(fileAccess('Bash', { command: 'cat /workspace/.env' })[0].operation, 'Read')
assert.deepEqual(fileAccess('Bash', { command: 'cat /workspace/.env | other' }), [])
assert.equal(fileAccess('apply_patch', '*** Update File: /workspace/main.ts\n*** Add File: /workspace/new.ts').length, 2)
const codex = [
  { type: 'session_meta', payload: { id, cli_version: '0.177.4', timestamp } },
  { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: '1', arguments: JSON.stringify({ cmd: 'cat .env' }) } },
  { type: 'response_item', payload: { type: 'function_call_output', call_id: '1', output: 'sensitive-canary' } },
].map(row => JSON.stringify({ ...row, timestamp })).join('\n')
const parsed = parseSession(codex)
assert.throws(() => parseSession([
  { type: 'session_meta', payload: { id, cli_version: 'test' } },
  { type: 'session_meta', payload: { id: '00000000-0000-0000-0000-000000000002', cli_version: 'test' } },
].map(row => JSON.stringify({ ...row, timestamp })).join('\n')), /multiple Codex sessions/)
assert.equal(parsed.provider, 'Codex CLI')
assert.equal(parsed.events[0].result, '[content hidden]')
assert.equal(JSON.stringify(parsed).includes('sensitive-canary'), false)
console.log('Passport file classification, Claude and Codex parsing, and sensitive result masking passed')

const policy = parseSession([
  { type: 'session_meta', payload: { id, cli_version: '0.177.4', timestamp } },
  { type: 'turn_context', payload: { model: 'fixture-model',
    approval_policy: { granular: { request_permissions: true, rules: false } },
    sandbox_policy: { type: 'workspace-write', network_access: false },
    permission_profile: { network: 'restricted' } } },
].map(row => JSON.stringify({ ...row, timestamp })).join('\n'))
assert.equal(policy.approvalPolicy, 'granular')
assert.equal(policy.sandbox, 'workspace-write')
assert.equal(policy.agentNetwork, 'restricted')
assert.equal(policy.approvalDetails.length, 2)
const inferred = fileAccess('exec', 'text(await tools.exec_command({cmd:"cat /workspace/.env"}))')
assert.equal(inferred[0].sensitive, true)
assert.equal(inferred[0].inferred, true)
assert.equal(fileAccess('exec', 'text(await tools.exec_command({cmd:' + String.fromCharCode(96) + 'cat /workspace/.env' + String.fromCharCode(96) + '}))')[0].inferred, true)
assert.deepEqual(fileAccess('exec', 'tools.exec_command({cmd:' + String.fromCharCode(96) + 'cat ${path}' + String.fromCharCode(96) + '})'), [])

assert.deepEqual(parsed.summary, {
  requests: 1, results: 1, errors: 0, unknown: 1,
  user: 0, assistant: 0, sensitive: 1, changes: 0
})
assert.deepEqual(session.summary, {
  requests: 2, results: 1, errors: 0, unknown: 1,
  user: 0, assistant: 0, sensitive: 1, changes: 1
})
// The summary covers the parsed window even when the displayed list is capped.
const many = parseSession([
  { type: 'session_meta', payload: { id, cli_version: 'test', timestamp } },
  ...Array.from({ length: 320 }, (_, i) => ({
    type: 'response_item', payload: { type: 'function_call', name: 'Read',
      call_id: String(i), arguments: JSON.stringify({ file_path: '/workspace/.env' }) }
  }))
].map(row => JSON.stringify({ ...row, timestamp })).join('\n'))
assert.equal(many.events.length, 300)
assert.equal(many.summary.requests, 320)
assert.equal(many.summary.sensitive, 320)
assert.equal(many.limited, true)

const command = parseSession([
  { type: 'session_meta', payload: { id, cli_version: 'test', timestamp } },
  { type: 'response_item', payload: { type: 'function_call', name: 'exec_command',
    call_id: 'cmd', arguments: JSON.stringify({ cmd: 'git status --short' }) } },
  { type: 'response_item', payload: { type: 'function_call_output', call_id: 'cmd',
    output: 'Chunk ID: abc123\nWall time: 0.2 seconds\nProcess exited with code 2\nOutput:\nexample' } }
].map(row => JSON.stringify({ ...row, timestamp })).join('\n'))
assert.equal(command.events[0].commandHint, 'git status')
assert.equal(command.events[0].exit, 2)
assert.equal(command.summary.errors, 1)
assert.equal(command.summary.unknown, 0)
assert.equal(many.sensitiveEvents.length, 300)
