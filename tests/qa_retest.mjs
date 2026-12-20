import assert from 'node:assert/strict'
import { createServer } from 'vite'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { parseSession } from '../app/session.ts'
import { collaborationChildren } from '../app/session-runtime-evidence.ts'
import { applyRuntimeItem } from '../app/runtime-records.ts'
import { recordsOf, timings } from '../app/session-activity-data.ts'

const parent = '01a2931a-c745-7b40-8dc4-4a4eb89ab45b'
const child = '01a2931d-a056-74f0-8cb7-7ee06a43ea8e'
const item = (id, tool, state) => ({ type: 'CollabAgentToolCall', id, tool, status: 'completed',
  sender_thread_id: parent, receiver_thread_ids: [child], agents_states: { [child]: state } })
const rows = [
  { type: 'session_meta', payload: { id: parent, cli_version: 'test', cwd: '/workspace' } },
  ...[item('spawn', 'spawn_agent', 'pending_init'), item('wait1', 'wait', 'running'),
    item('wait2', 'wait', { completed: 'Child finished' }), item('wait3', 'wait', { completed: null }),
    item('wait4', 'wait', 'running'), item('wait2', 'wait', { completed: 'Child finished' })]
    .map(item => ({ type: 'event_msg', payload: { type: 'item_completed', item } }))
]
const session = parseSession(rows.map((r, i) => JSON.stringify({
  timestamp: new Date(1800000000000 + i * 1000).toISOString(), ...r })).join('\n'))
const records = recordsOf(session)
assert.deepEqual(collaborationChildren(records), [{ id: child, status: 'completed', result: 'Child finished' }])
assert.deepEqual(collaborationChildren([...records].reverse()), collaborationChildren(records))
assert.equal(session.events.filter(e => e.collaboration?.tool === 'wait').length, 4)
const crowded = parseSession([...rows, ...Array.from({ length: 310 }, (_, i) => ({ type: 'event_msg',
  payload: { type: 'agent_message', message: 'update ' + i } }))].map((r, i) => JSON.stringify({
    timestamp: new Date(1800000000000 + i * 1000).toISOString(), ...r })).join('\n'))
assert.equal(crowded.childStates[0].result, 'Child finished')
assert.equal(crowded.collaborationLaunches, 1)

const events = []
applyRuntimeItem({ type: 'CommandExecution', id: 'cmd', command: 'true', status: 'completed', exit_code: 0 },
  { key: 1, at: 1800000000000 }, new Map(), new Set(), events)
assert.equal(timings(events[0]).total, undefined)
const linked = parseSession([
  { timestamp: '2026-01-01T00:00:00Z', ...rows[0] },
  { timestamp: '2026-01-01T00:00:01Z', type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'shell', call_id: 'cmd', input: '{"cmd":"true"}' } },
  { timestamp: '2026-01-01T00:01:17Z', type: 'event_msg',
    payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'cmd', command: 'true', status: 'completed', exit_code: 0 } } }
].map(JSON.stringify).join('\n'))
assert.equal(timings(linked.events[0]).total, 76000)
assert.equal(timings({ ...linked.events[0], approvalEvidence: { decision: 'Pending', source: 'capture' },
  approvalHistory: [{ clientWaitMs: 500 }, { decision: 'Pending' }] }).response, 500)

const vite = await createServer({ configFile: false, optimizeDeps: { noDiscovery: true, include: [] },
  server: { middlewareMode: true, hmr: false, ws: false }, appType: 'custom' })
try {
  const { SessionSources } = await vite.ssrLoadModule('/app/session-sources.tsx')
  const html = renderToStaticMarkup(React.createElement(SessionSources, { session, records }))
  assert.match(html, /completed/)
  assert.match(html, /Child finished/)
} finally { await vite.close() }
console.log('Retest regressions passed: child state, result retention and proven request timing')
