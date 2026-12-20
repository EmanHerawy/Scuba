import assert from 'node:assert/strict'
import { aquariumGraph } from '../app/aquarium-layout.ts'
import { aquariumExample } from '../app/aquarium-example.ts'
import { directStep } from '../app/tool-record.ts'

const graph = aquariumGraph(aquariumExample)
assert.deepEqual(graph.nodes.map(node => node.type),
  ['user', 'assistant', 'tool', 'command', 'read', 'command', 'assistant'])
assert.deepEqual(graph.nodes.map(node => node.depth), [0, 1, 2, 3, 4, 2, 1])
assert.equal(graph.ticks.length, 5)
assert.equal(graph.edges.filter(edge => edge.kind === 'order').length, graph.nodes.length - 1)
assert.ok(graph.edges.some(edge => edge.kind === 'branch' && edge.from === graph.nodes[1] && edge.to === graph.nodes[5] && edge.inferred))
assert.equal(graph.nodes[5].outcome?.label, 'Exit 1')
assert.equal(graph.nodes[graph.latest].label, 'Model response')
assert.ok(graph.nodes.some(node => node.inferred && node.type === 'read'))
assert.ok(graph.nodes.every((node, i) => !i || node.x > graph.nodes[i - 1].x))
assert.ok(graph.nodes.every(node => node.x < graph.width && node.y < graph.height))
assert.ok(graph.nodes.filter(node => node.inferred).every(node => node.status.includes('unverified')))
const linked = aquariumGraph({ ...aquariumExample, events: [
  { key: 1, at: 1, kind: 'User request', title: '', input: 'Start' },
  { key: 2, at: 2, kind: 'Assistant response', title: '', input: 'Working', parentKey: 1 },
  { key: 3, at: 3, kind: 'Tool call', title: 'Read', input: '', parentKey: 2 },
  { key: 4, at: 4, kind: 'Tool call', title: 'Read', input: '', parentKey: 2 },
  { key: 5, at: 5, kind: 'Assistant response', title: '', input: 'Done', parentKey: 4 },
  { key: 6, at: 6, kind: 'User request', title: '', input: 'Next' },
] })
assert.deepEqual(linked.nodes.map(node => node.depth), [0, 1, 2, 2, 1, 0])
assert.ok(linked.edges.some(edge => edge.kind === 'branch' && edge.from === linked.nodes[1] && edge.to === linked.nodes[3] && !edge.inferred))
assert.equal(linked.nodes[5].turn, 1)
assert.ok(linked.nodes[5].y > linked.nodes[3].y)
const empty = aquariumGraph({ ...aquariumExample, events: [] })
assert.equal(empty.nodes.length, 0)
const sensitive = aquariumGraph({ ...aquariumExample, events: [{
  key: 1, at: 1, kind: 'Tool call', title: 'Read', input: 'private',
  access: [{ operation: 'Read', target: 'Sensitive file', sensitive: true, sensitivityReason: 'environment' }]
}] })
assert.match(sensitive.nodes[0].summary, /Environment file name/)
assert.match(sensitive.nodes[0].summary, /Contents were not inspected/)
assert.ok(!sensitive.nodes[0].summary.includes('private'))

const command = directStep('exec_command', { cmd: 'cat /workspace/.env' })
const shell = aquariumGraph({ ...aquariumExample, events: [{
  key: 1, at: 1, kind: 'Tool call', title: 'exec_command', input: '',
  steps: [command], access: command.access
}] })
assert.equal(shell.nodes[0].type, 'command')
assert.equal(shell.nodes[1].type, 'read')
assert.equal(shell.nodes[1].inferred, true)
assert.match(shell.nodes[1].summary, /Environment file name/)
assert.match(shell.nodes[1].status, /access unverified/)
assert.equal(shell.edges[0].inferred, true)

const mcp = directStep('mcp__example__search', { query: 'test' })
const model = aquariumGraph({ ...aquariumExample, events: [
  { key: 1, at: 1, kind: 'Tool call', title: 'MCP', input: '', steps: [mcp] },
  { key: 2, at: 2, kind: 'Assistant response', title: 'Model', input: 'Done' }
] })
assert.deepEqual(model.nodes.map(node => node.type), ['mcp', 'assistant'])
const patch = directStep('apply_patch', '*** Update File: /workspace/main.ts\n*** Update File: /workspace/.env')
const files = aquariumGraph({ ...aquariumExample, events: [{
  key: 1, at: 1, kind: 'Tool call', title: 'apply_patch', input: '', steps: [patch], access: patch.access
}] })
assert.match(files.nodes[0].summary, /main.ts/)
assert.match(files.nodes[1].summary, /Environment file name/)
assert.equal(files.nodes[1].inferred, false)
console.log('Aquarium layout, chronology, branches and redaction passed')

import { recordRef, nodeRef, resolveEvent, resolveNode } from '../app/aquarium-selection.ts'
const original = aquariumExample.events[3]
const ref = recordRef(original)
const updated = { ...original, key: 900, result: 'New result' }
const shifted = { ...aquariumExample, events: [updated] }
assert.equal(resolveEvent(shifted, ref)?.key, 900)
assert.equal(resolveNode(aquariumGraph(shifted), ref)?.sourceKey, 900)
assert.equal(resolveEvent({ ...shifted, events: [{ ...original, input: 'different request' }] }, ref), undefined)
assert.equal(resolveEvent({ ...shifted, events: [original, { ...original, key: 999 }] }, ref), undefined)
assert.equal(resolveNode(aquariumGraph({ ...shifted, events: [original, { ...original, key: 999 }] }), ref), undefined)
assert.equal(resolveNode(aquariumGraph({ ...shifted, events: [] }), ref), undefined)
const identified = { ...original, sourceId: 'codex-call:test' }
const enriched = { ...identified, key: 901, title: 'Updated tool', input: 'Updated arguments', result: 'Done' }
assert.equal(resolveEvent({ ...shifted, events: [enriched] }, recordRef(identified))?.key, 901)
assert.equal(resolveNode(aquariumGraph({ ...shifted, events: [enriched] }), recordRef(identified))?.sourceKey, 901)
const hint = graph.nodes.find(n => n.inferred && n.type === 'read')
assert.equal(resolveNode(graph, nodeRef(hint))?.sourceKey, hint.sourceKey)
assert.equal(resolveNode(graph, nodeRef(hint))?.part, hint.part)
assert.equal(original.approvalEvidence.decision, 'Approved')
assert.equal(original.approvalEvidence.finishedAt - original.approvalEvidence.executionAt, 36)
assert.equal(original.approvalEvidence.finishedAt - original.approvalEvidence.requestAt, 10132)
console.log('Aquarium selection revalidation and example evidence passed')
