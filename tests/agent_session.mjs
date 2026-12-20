import assert from 'node:assert/strict'
import { parseSession, sessionFileLimit } from '../app/session.ts'

const timestamp = '2026-01-01T02:00:00Z'
const row = (type, payload) => JSON.stringify({ timestamp, type, payload })
const meta = row('session_meta', {
  id: '00000000-0000-0000-0000-000000000001', cli_version: '0.177.4',
  cwd: '/workspace', timestamp,
})
const call = row('response_item', { type: 'function_call', name: 'exec_command', arguments: 'api_key=synthetic-canary', call_id: '1' })
const output = row('response_item', { type: 'function_call_output', output: 'synthetic result', call_id: '1' })
const exit = row('event_msg', { type: 'exec_command_end', exit_code: 1, status: 'failed', call_id: '1' })
const second = row('response_item', { type: 'function_call', name: 'exec_command', arguments: 'echo example', call_id: '2' })
const parse = (...lines) => parseSession([meta, ...lines].join('\n'))

const session = parse(call, output, exit, call, second, 'partial')
assert.equal(session.cwd, '/workspace')
assert.equal(session.events.length, 2)
assert.equal(session.events[0].execution, undefined)
assert.equal(session.events[1].execution, true)
assert.equal(session.events[1].exit, 1)
assert.equal(session.events[1].input, '[content hidden]')
assert.equal(session.events[1].result, '[content hidden]')
assert.equal(session.limited, true)
assert.equal(parse(call, output).events[0].execution, undefined)
assert.equal(parse(output).events.length, 0)
const completed = item => row('event_msg', { type: 'item_completed', item })
const command = { type: 'CommandExecution', id: '1', exit_code: 0, status: 'completed' }
assert.equal(parse(call, completed(command)).events[0].exit, 0)
assert.equal(parse(call, completed({ ...command, status: 'declined' })).events[0].execution, undefined)
const escalation = row('response_item', { type: 'function_call', name: 'exec_command',
  arguments: JSON.stringify({ cmd: 'cat /etc/os-release', sandbox_permissions: 'require_escalated' }), call_id: 'escalation' })
const declined = completed({ type: 'CommandExecution', id: 'escalation', status: 'declined' })
const blocked = parse(escalation, declined).events[0]
assert.equal(blocked.escalationRequested, true)
assert.equal(blocked.commandStatus, 'declined')
assert.equal(blocked.approvalEvidence.decision, 'Blocked')
assert.equal(blocked.approvalEvidence.actor, undefined)
assert.equal(parse(escalation, completed({ ...command, id: 'other', status: 'declined' })).events[0].approvalEvidence, undefined)
assert.equal(parse(escalation, completed({ ...command, id: 'escalation' })).events[0].approvalEvidence, undefined)
assert.throws(() => parseSession('x'.repeat(sessionFileLimit + 1)), /import limit/)
const large = parse(...Array.from({ length: 400 }, () => row('event_msg', { type: 'user_message', message: 'synthetic' })))
assert.equal(large.events.length, 300)
assert.equal(large.limited, true)
const claudeId = '00000000-0000-0000-0000-000000000002'
const claudeRow = (type, uuid, parentUuid, content) => JSON.stringify({
  timestamp, type, sessionId: claudeId, uuid, parentUuid, message: { content }
})
const claude = parseSession([
  claudeRow('user', 'user-1', undefined, 'Inspect'),
  claudeRow('assistant', 'model-1', 'user-1', [
    { type: 'text', text: 'Checking' },
    { type: 'tool_use', id: 'a', name: 'Read', input: { file_path: 'a.txt' } },
    { type: 'tool_use', id: 'b', name: 'Read', input: { file_path: 'b.txt' } }
  ]),
  claudeRow('user', 'result-1', 'model-1', [{ type: 'tool_result', tool_use_id: 'b', content: 'Done' }]),
  claudeRow('assistant', 'model-2', 'result-1', [{ type: 'text', text: 'Finished' }]),
  claudeRow('user', 'user-2', 'model-2', [{ type: 'text', text: 'Next' }, { type: 'text', text: 'request' }])
].join('\n'))
const user = claude.events.find(e => e.kind === 'User request' && e.input === 'Inspect')
const model = claude.events.find(e => e.input === 'Checking')
const tools = claude.events.filter(e => e.kind === 'Tool call')
const reply = claude.events.find(e => e.input === 'Finished')
assert.equal(model.parentKey, user.key)
assert.ok(tools.every(e => e.parentKey === model.key))
assert.equal(reply.parentKey, tools[0].key) // Events are sorted newest first.
assert.equal(claude.events.find(e => e.input === 'Next request')?.parentKey, reply.key)
console.log('Session identity, call matching, deduplication, masking, malformed input, and retention passed')
