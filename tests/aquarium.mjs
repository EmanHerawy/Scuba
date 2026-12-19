import assert from 'node:assert/strict'
import { aquariumGraph } from '../app/aquarium-layout.ts'
import { aquariumExample } from '../app/aquarium-example.ts'

const graph = aquariumGraph(aquariumExample)
assert.equal(graph.nodes.length, 12)
assert.equal(graph.ticks.length, 10)
assert.equal(graph.edges.filter(edge => edge.inferred).length, 2)
assert.equal(graph.nodes[graph.latest].label, 'Model')
assert.ok(graph.nodes.some(node => node.inferred && node.type === 'read'))
assert.ok(graph.nodes.some(node => node.depth >= 3))
assert.ok(graph.nodes.every((node, i) => !i || node.x > graph.nodes[i - 1].x))
assert.ok(graph.nodes.every(node => node.x < graph.width && node.y < graph.height))
assert.ok(graph.nodes.filter(node => node.inferred).every(node => node.status.includes('unverified')))
const empty = aquariumGraph({ ...aquariumExample, events: [] })
assert.equal(empty.nodes.length, 0)
const sensitive = aquariumGraph({ ...aquariumExample, events: [{
  key: 1, at: 1, kind: 'Tool call', title: 'Read', input: 'private',
  access: [{ operation: 'Read', target: 'Sensitive file', sensitive: true }]
}] })
assert.equal(sensitive.nodes[0].summary, 'Sensitive request hidden.')
console.log('Aquarium layout, chronology, branches and redaction passed')
