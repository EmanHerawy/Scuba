import assert from 'node:assert/strict'
import { parseSession } from '../app/session.ts'
const id = '00000000-0000-0000-0000-000000000001', timestamp = '2026-01-01T02:00:00Z'
const row = (type, payload) => JSON.stringify({ type, payload, timestamp })
const codex = parseSession([
  row('session_meta', { id, cli_version: 'test', timestamp, base_instructions: { text: 'private-canary' }, source: { subagent: {} } }),
  row('turn_context', { disabled_plugin_ids: ['one'] }),
  row('token_usage_record', { session_id: id, thread_token_usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }),
  row('event_msg', { type: 'token_count', info: { total_token_usage: { input_tokens: 20, output_tokens: 7, cached_input_tokens: 4, reasoning_output_tokens: 2, total_tokens: 27 } } }),
  row('token_usage_record', { session_id: 'other', thread_token_usage: { input_tokens: 999, output_tokens: 999, total_tokens: 1998 } }),
  row('event_msg', { type: 'hook_started', command: 'private-canary' }),
].join('\n'))
assert.equal(codex.observability.baseInstructionsRecorded, true)
assert.equal(codex.observability.subagentSource, true)
assert.equal(codex.observability.disabledPlugins, 1)
assert.equal(codex.observability.hookRecords, 1)
assert.equal(codex.observability.tokens.total, 27)
assert.equal(codex.observability.tokens.cachedInput, 4)
assert.equal(codex.observability.tokens.scope, 'thread')
assert.equal(JSON.stringify(codex).includes('private-canary'), false)
const claude = (type, message, extra = {}) => JSON.stringify({ type, sessionId: id, timestamp, message, ...extra })
const parsed = parseSession([
  claude('assistant', { id: 'msg-1', content: [], usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 4 } }),
  claude('assistant', { id: 'msg-1', content: [], usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4 } }),
  claude('assistant', { id: 'msg-2', content: [], usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 1 } }),
  claude('assistant', { id: 'child', content: [], usage: { input_tokens: 100, output_tokens: 100 } }, { isSidechain: true }),
  claude('system', {}, { subtype: 'hook_response' }),
].join('\n'))
assert.equal(parsed.observability.tokens.input, 13)
assert.equal(parsed.observability.tokens.output, 6)
assert.equal(parsed.observability.tokens.cachedInput, 5)
assert.equal(parsed.observability.tokens.messages, 2)
assert.equal(parsed.observability.sidechainRecords, 1)
assert.equal(parsed.observability.hookRecords, 1)
console.log('Session usage, hook, instruction and subagent evidence passed')
