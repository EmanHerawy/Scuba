import assert from 'node:assert/strict'
import { parseSession } from '../app/session.ts'
import { contextPercent, contextRuns, sumUsage, usageGroups } from '../app/session-insights-data.ts'
import { diffLines, memoryRequests, safeMemoryPath, safeMemoryText } from '../app/session-memory-data.ts'

const id = '00000000-0000-0000-0000-000000000001'
let tick = 0
const stamp = () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString()
const row = (type, payload) => ({ type, payload, timestamp: stamp() })
const count = (input, output, cached, used, capacity) => row('event_msg', {
  type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: output,
    cached_input_tokens: cached, total_tokens: input + output },
    last_token_usage: { total_tokens: used }, model_context_window: capacity }
})
const codex = parseSession([
  row('session_meta', { id, cli_version: 'test', cwd: '/workspace', timestamp: stamp() }),
  row('turn_context', { model: 'model-a' }), row('event_msg', { type: 'user_message', message: 'First' }),
  count(100, 10, 60, 110, 200),
  row('turn_context', { model: 'model-b' }), row('event_msg', { type: 'user_message', message: 'Second' }),
  count(150, 20, 90, 170, 300), count(150, 20, 90, 170, 300),
  row('event_msg', { type: 'token_count', info: { last_token_usage: { total_tokens: 60 }, model_context_window: 300 } }),
  count(170, 25, 100, 195, 300),
  row('compacted', { message: 'private text must not be retained' }),
  row('event_msg', { type: 'context_compacted' }),
  count(10, 2, 3, 12, 300),
  row('turn_context', { model: 'model-c' }),
].map(JSON.stringify).join('\n'))
const d = codex.insights
assert.equal(d.source, 'codex')
assert.deepEqual(sumUsage(d.usage), { input: 180, output: 27, cacheRead: 103, total: 207 })
assert.equal(d.resets, 1)
assert.equal(d.repeats, 1)
assert.equal(d.partial, true)
assert.equal(d.compactions.length, 1)
assert.equal(d.compactions[0].kind, undefined)
assert.equal(d.usage[0].turn, undefined)
assert.equal(d.usage[1].model, undefined)
assert.equal(d.usage.at(-1).model, undefined)
assert.equal(d.currentModel, 'model-c')
assert.equal(contextPercent(d.context[0]), 55.00000000000001)
assert.equal(contextRuns(d.context).length, 2)
assert.equal(JSON.stringify(d).includes('private text'), false)
for (const by of ['turn', 'model']) {
  const groups = usageGroups(d, by)
  assert.deepEqual(sumUsage(groups.flatMap(g => g.samples)), sumUsage(d.usage))
  assert.ok(groups.some(g => g.key === 'unassigned'))
}
assert.equal(contextPercent({ at: 0, epoch: 1, used: 301, capacity: 300 }), undefined)
assert.equal(contextPercent({ at: 0, epoch: 1, percent: 25 }), 25)
assert.equal(contextRuns([{ at: 1, epoch: 1, used: 10, capacity: 100 },
  { at: 2, epoch: 1 }, { at: 3, epoch: 1, used: 20, capacity: 100 }]).length, 2)

// Newer Codex records identify individual responses and carry a thread total.
const identified = parseSession([
  row('session_meta', { id, cli_version: 'test' }),
  row('turn_context', { model: 'model-a', turn_id: 'turn-a' }),
  row('event_msg', { type: 'user_message', message: 'First', turn_id: 'turn-a' }),
  row('token_usage_record', { thread_id: id, turn_id: 'turn-a', response_id: 'resp_a', model: 'model-a',
    usage: { input_tokens: 80, output_tokens: 8, cached_input_tokens: 40, total_tokens: 88 },
    thread_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 50, total_tokens: 110 } }),
  row('token_usage_record', { thread_id: id, turn_id: 'turn-a', response_id: 'resp_a', model: 'model-a',
    usage: { input_tokens: 80, output_tokens: 8, cached_input_tokens: 40, total_tokens: 88 },
    thread_token_usage: { input_tokens: 100, output_tokens: 10, cached_input_tokens: 50, total_tokens: 110 } }),
].map(JSON.stringify).join('\n')).insights
assert.deepEqual(sumUsage(identified.usage), { input: 100, output: 10, cacheRead: 50, total: 110 })
assert.equal(identified.usage.filter(s => s.responseId).length, 1)
assert.equal(identified.usage.find(s => s.responseId).model, 'model-a')
assert.ok(identified.usage.find(s => s.responseId).turn)
assert.ok(identified.usage.some(s => !s.responseId && s.model == null))
const gap = parseSession([
  row('session_meta', { id, cli_version: 'test' }),
  row('turn_context', { model: 'model-a' }), row('event_msg', { type: 'user_message', message: 'First' }),
  count(100, 10, 50, 110, 200), { type: 'scuba_window_gap' },
  row('turn_context', { model: 'model-b' }), row('event_msg', { type: 'user_message', message: 'Last' }),
  count(150, 15, 70, 165, 300)
].map(JSON.stringify).join('\n'))
assert.equal(gap.limited, true)
assert.equal(gap.insights.usage.at(-1).model, undefined)
assert.equal(contextRuns(gap.insights.context).length, 2)

tick = 0
const claudeRow = (type, extra) => ({ type, sessionId: id, cwd: '/workspace', timestamp: stamp(), ...extra })
const claude = parseSession([
  claudeRow('attachment', { attachment: { type: 'instructions', paths: ['/workspace/CLAUDE.md'] } }),
  claudeRow('user', { message: { content: 'Run tests' } }),
  claudeRow('assistant', { message: { id: 'msg_1', model: 'sonnet', content: [{ type: 'text', text: 'A' }],
    usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 50, cache_creation_input_tokens: 20 } } }),
  claudeRow('assistant', { message: { id: 'msg_1', model: 'sonnet', content: [{ type: 'text', text: 'B' }],
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 50, cache_creation_input_tokens: 20 } } }),
  claudeRow('system', { subtype: 'compact_boundary', compactMetadata: { trigger: 'manual', preTokens: 80, postTokens: 15 } }),
  claudeRow('user', { message: { content: 'Continue' } }),
  claudeRow('assistant', { message: { id: 'msg_2', model: 'haiku', content: [], usage: { input_tokens: 4, output_tokens: 1 } } }),
  claudeRow('attachment', { attachment: { type: 'nested_memory', path: '/workspace/CLAUDE.md', content: 'hidden' } }),
].map(JSON.stringify).join('\n'))
assert.deepEqual(sumUsage(claude.insights.usage), { input: 14, output: 6, cacheRead: 50, cacheWrite: 20 })
assert.equal(claude.insights.repeats, 1)
assert.equal(claude.insights.context[0].used, 80)
assert.equal(claude.insights.context[1].used, undefined)
assert.equal(claude.insights.compactions[0].kind, 'Manual')
assert.equal(claude.instructionLoads[0].path, '/workspace/CLAUDE.md')
assert.equal(claude.instructionLoads[0].source, 'Claude instructions attachment')
assert.equal(claude.instructionLoads[1].source, 'Claude nested memory attachment')
assert.equal(JSON.stringify(claude.instructionLoads).includes('hidden'), false)

assert.equal(safeMemoryPath('/workspace/CLAUDE.md'), '/workspace/CLAUDE.md')
for (const path of ['/workspace/../CLAUDE.md', '/workspace/.ssh/CLAUDE.md', '/workspace/.env']) assert.equal(safeMemoryPath(path), undefined)
assert.equal(safeMemoryText('Run tests\napi_key=abc\n-----BEGIN RSA PRIVATE KEY-----\nsecret-body\n-----END RSA PRIVATE KEY-----\nDone').includes('secret-body'), false)
assert.deepEqual(diffLines('a\nb', 'a\nc').map(l => l.kind), ['same', 'remove', 'add'])
assert.equal(diffLines(Array(802).fill('x').join('\n'), 'x'), null)
assert.equal(memoryRequests({ events: [] }, '/workspace/AGENTS.md').length, 0)
console.log('Session insights, counter coverage, context and memory evidence passed')
