import assert from 'node:assert/strict'
import { parseSession } from '../app/session.ts'
import { agentJourney, linkedCandidates } from '../app/aquarium-collaboration.ts'
import { aquariumGraph } from '../app/aquarium-layout.ts'
import { agentScene } from '../app/aquarium-agent-scene.ts'

const [root, a, b, nested, stranger] = [1, 2, 3, 4, 5].map(n =>
  '00000000-0000-0000-0000-' + String(n).padStart(12, '0'))
const meta = (id, parent) => ({ type: 'session_meta', payload: {
  id, cli_version: 'test', cwd: '/workspace', ...(parent ? { parent_thread_id: parent } : {})
} })
const call = (sender, receiver, tool, id, prompt) => ({ type: 'event_msg', payload: {
  type: 'item_completed', item: { type: 'CollabAgentToolCall', id, tool, status: 'completed',
    sender_thread_id: sender, receiver_thread_ids: [receiver], agents_states: { [receiver]: 'running' }, prompt }
} })
const parse = rows => parseSession(rows.map((r, i) => JSON.stringify({
  timestamp: new Date(1800000000000 + i * 1000).toISOString(), ...r
})).join('\n'))
const main = parse([meta(root), call(root, a, 'spawn_agent', 'ra'), call(root, b, 'spawn_agent', 'rb')])
const first = parse([meta(a, root), call(a, b, 'send_input', 'ab', 'Review the changes'),
  call(a, nested, 'spawn_agent', 'ac'), call(a, stranger, 'send_input', 'ax', 'password=secret')])
const second = parse([meta(b, root), call(b, a, 'send_message', 'ba', 'Review complete')])
const grandchild = parse([meta(nested, a), call(nested, a, 'send_input', 'ca', 'Task complete')])
const impostor = parse([meta(stranger, b), call(stranger, root, 'send_input', 'xr')])
const linked = new Map([[a, first], [b, second], [nested, grandchild], [stranger, impostor]])
const graph = agentJourney(main, linked, false)
assert.equal(graph.lanes.length, 5)
assert.equal(graph.lanes.find(l => l.id === nested).parent, a)
assert.equal(graph.lanes.find(l => l.id === stranger).loaded, false)
assert.ok(graph.rows.some(r => r.from === a && r.to === b && r.tool === 'send_input'))
assert.ok(graph.rows.some(r => r.from === b && r.to === a && r.tool === 'send_message'))
assert.ok(graph.rows.some(r => r.from === nested && r.to === a))
assert.ok(!graph.rows.some(r => r.from === stranger), 'unverified parent must not add activity')
assert.equal(first.events.find(e => e.collaboration?.receivers[0]?.id === b).collaboration.message, 'Review the changes')
assert.equal(first.events.find(e => e.collaboration?.receivers[0]?.id === stranger).collaboration.message, undefined)
assert.ok(linkedCandidates(main, new Map([[a, first]])).some(c => c.id === nested && c.parent === a))
assert.ok(agentJourney(main, linked, true).rows.length >= graph.rows.length)
const canvas = aquariumGraph(main)
const spawn = main.events.find(e => e.collaboration?.tool === 'spawn_agent' && e.collaboration.receivers[0].id === a)
const spawnNode = canvas.nodes.find(n => n.sourceKey === spawn.key && n.part === 'record')
assert.equal(agentScene(main, linked, canvas, spawn.at - 1, undefined, 48).agents.length, 0)
const scene = agentScene(main, linked, canvas, spawn.at, spawnNode, 48)
assert.ok(scene.agents.some(agent => agent.id === a && agent.available))
assert.ok(scene.pulse && scene.pulse.to.x > scene.pulse.from.x)
assert.equal(scene.agents.find(agent => agent.id === a).status, 'running')
const waiting = parse([meta(root), call(root, a, 'spawn_agent', 'launch'),
  { type: 'event_msg', payload: { type: 'item_completed', item: {
    type: 'CollabAgentToolCall', id: 'wait', tool: 'wait', status: 'completed', sender_thread_id: root,
    receiver_thread_ids: [a], agents_states: { [a]: { completed: 'Done' } }
  } } }])
const waitingGraph = aquariumGraph(waiting)
const waitEvent = waiting.events.find(e => e.collaboration?.tool === 'wait')
const waitNode = waitingGraph.nodes.find(n => n.sourceKey === waitEvent.key && n.part === 'record')
const resultScene = agentScene(waiting, new Map([[a, first]]), waitingGraph, waitEvent.at, waitNode, 48)
assert.equal(resultScene.agents.find(agent => agent.id === a).status, 'completed')
assert.ok(resultScene.pulse && resultScene.pulse.from.x > resultScene.pulse.to.x)
const busy = parse([meta(root), call(root, a, 'spawn_agent', 'early'),
  ...Array.from({ length: 310 }, (_, i) => ({ type: 'response_item', payload: {
    type: 'function_call', name: 'exec_command', call_id: 'cmd-' + i, arguments: JSON.stringify({ cmd: 'true' })
  } }))])
assert.ok(agentJourney(busy, new Map(), false).rows.some(r => r.tool === 'spawn_agent'),
  'older collaboration records remain visible when the activity window is full')
console.log('Aquarium communication tests passed')
