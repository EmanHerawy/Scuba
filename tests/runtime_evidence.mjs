import assert from 'node:assert/strict'
import { parseSession } from '../app/session.ts'
import { activityType, activityStatus } from '../app/activity-presentation.ts'
import { applyApprovalCaptures, captureLabel } from '../app/approval-capture.ts'
import { decisionOf, responseSamples, timings } from '../app/session-activity-data.ts'
import { createRecorder } from '../scripts/codex-approval-capture.mjs'

const parent = '01a2931a-c745-7b40-8dc4-4a4eb89ab45b'
const child = '01a2931d-a056-74f0-8cb7-7ee06a43ea8e'
const capId = '00000000-0000-0000-0000-000000000001'
const at = '2026-12-20T10:00:00Z'
const meta = (id, extra = {}) => ({ type: 'session_meta', payload: { id, cli_version: 'test', cwd: '/workspace', ...extra } })
const completed = item => ({ type: 'event_msg', payload: { type: 'item_completed', item } })
const skill = provenance => ({ type: 'response_item', payload: { type: 'message', role: 'user',
  content: [{ type: 'input_text', text: '<skill>\n<name>example</name>\n<path>/home/agent/.codex/plugins/cache/demo/SKILL.md</path>\nInstructions\n</skill>' }],
  internal_chat_message_metadata_passthrough: { content_item_kinds: ['skills.selected_skill_instructions'],
    content_item_metadata: [{ provenance: { type: provenance } }] } } })
const parse = rows => parseSession(rows.map(row => JSON.stringify({ timestamp: at, ...row })).join('\n'))
const spawn = { type: 'CollabAgentToolCall', id: 'collab_1', tool: 'spawn_agent', status: 'completed',
  sender_thread_id: parent, receiver_thread_ids: [child], agents_states: { [child]: 'pending_init' } }
const wait = { ...spawn, id: 'collab_2', tool: 'wait', agents_states: { [child]: { completed: 'Finished' } } }
const s = parse([meta(parent), skill('skills'), skill('user'), completed(spawn), completed(spawn), completed(wait),
  completed({ ...spawn, id: 'bad', sender_thread_id: child }),
  { type: 'response_item', payload: { type: 'custom_tool_call', name: 'shell', call_id: 'call_1', input: '{"cmd":"true"}' } }])
assert.equal(s.skillActivations.length, 1)
assert.equal(s.skillActivations[0].name, 'example')
assert.equal(s.events.filter(e => e.collaboration).length, 2)
assert.equal(activityType(s.events.find(e => e.collaboration)), 'subagent')
assert.equal(s.events.find(e => e.collaboration?.tool === 'wait').collaboration.receivers[0].result, 'Finished')
assert.equal(parse([meta(child, { parent_thread_id: parent })]).parentThreadId, parent)
assert.equal(parse([meta(parent), { type: 'response_item', payload: { type: 'message', role: 'user',
  content: [{ type: 'input_text', text: '<skill><name>fake</name><path>/a/SKILL.md</path></skill>' }] } }]).skillActivations, undefined)

const capture = { captureId: capId, threadId: parent, method: 'item/commandExecution/requestApproval',
  requestedAt: 1800000000000, respondedAt: 1800000000500, waitMs: 500, itemId: 'call_1', decision: 'acceptForSession' }
applyApprovalCaptures(s, [capture, { ...capture, captureId: child, threadId: child },
  { ...capture, captureId: child, itemId: undefined, decision: 'decline' }])
const event = s.events.find(e => e.sourceId === 'codex-call:call_1')
assert.equal(decisionOf(event), 'Client · Session')
assert.equal(event.approvalEvidence.actor, 'App Server client')
assert.deepEqual(responseSamples(event), [500])
assert.equal(timings(event).response, 500)
assert.equal(s.unlinkedApprovals.length, 1)
assert.equal(captureLabel(s.unlinkedApprovals[0]), 'Declined')
const noEvidence = parse([meta(parent), completed({ type: 'CommandExecution', id: 'cmd_2', status: 'completed', command: 'true', exit_code: 0 })])
applyApprovalCaptures(noEvidence, [])
assert.equal(decisionOf(noEvidence.events[0]), 'Unknown')
assert.deepEqual(responseSamples(noEvidence.events[0]), [])
assert.equal(activityStatus(noEvidence.events[0]).includes('completed'), true)

let clock = 0n
const saved = []
const recorder = createRecorder({ now: () => 1800000000000, tick: () => clock, write: r => saved.push(r) })
const request = (id, method = 'item/commandExecution/requestApproval', params = {}) =>
  ({ id, method, params: { threadId: parent, itemId: 'call_1', secret: 'never persist', ...params } })
recorder.server(request(1)); clock = 500000000n
recorder.client({ id: 1, result: { decision: 'acceptForSession' } })
assert.equal(saved[1].decision, 'acceptForSession')
assert.equal(saved[1].waitMs, 500)
assert.equal(JSON.stringify(saved).includes('never persist'), false)
recorder.server(request(2, 'mcpServer/elicitation/request', { itemId: undefined }))
recorder.client({ id: 2, result: { action: 'decline', content: 'never persist' } })
assert.equal(saved.at(-1).decision, 'decline')
assert.equal(saved.at(-1).itemId, undefined)
recorder.server(request(3)); recorder.server({ method: 'serverRequest/resolved', params: { requestId: 3 } })
assert.equal(saved.at(-1).decision, 'cleared')
assert.equal(saved.at(-1).waitMs, undefined)
recorder.server(request(4, 'item/permissions/requestApproval'))
recorder.client({ id: 4, result: { permissions: { network: { enabled: true } }, scope: 'turn' } })
assert.equal(saved.at(-1).decision, 'acceptForTurn')
recorder.server(request(5))
recorder.client({ id: 5, result: { decision: { acceptWithExecpolicyAmendment: {} } } })
assert.equal(saved.at(-1).decision, 'acceptWithRule')
console.log('Runtime evidence, exact approval links, provenance and recorder decisions passed')
