import assert from 'node:assert/strict'
import { groupSessionFiles } from '../app/session-index.ts'

const files = [
  { key: 'a', session_id: 'ABC', modified_ms: 30, during_run: true },
  { key: 'b', session_id: 'DEF', modified_ms: 20, during_run: true },
  { key: 'c', session_id: 'abc', modified_ms: 10, during_run: false },
  { key: 'd', session_id: null, modified_ms: 9, during_run: false },
  { key: 'e', session_id: null, modified_ms: 8, during_run: false },
]
const groups = groupSessionFiles(files)
assert.deepEqual(groups.map(group => group.files.map(file => file.key)), [['a', 'c'], ['b'], ['d'], ['e']])
assert.equal(files.length, 5)
assert.deepEqual(groupSessionFiles([]), [])
console.log('Session identity grouping and source isolation passed')
