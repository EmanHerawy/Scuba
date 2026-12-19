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
assert.throws(() => parseSession('x'.repeat(sessionFileLimit + 1)), /import limit/)
const large = parse(...Array.from({ length: 400 }, () => row('event_msg', { type: 'user_message', message: 'synthetic' })))
assert.equal(large.events.length, 300)
assert.equal(large.limited, true)
console.log('Session identity, call matching, deduplication, masking, malformed input, and retention passed')
