import assert from 'node:assert/strict'
import { fileAccess } from '../app/access.ts'
import { capabilities, eventRef, folderGroups, sameEvent, sessionRecords, usage } from '../app/session-overview-data.ts'

const root = '/workspace/scuba'
const read = fileAccess('Read', { file_path: 'src/auth.ts' }, root)[0]
assert.deepEqual(read.folder, { path: '/workspace/scuba/src', scope: 'primary' })
assert.equal(fileAccess('Read', { file_path: '/workspace/scuba-old/a.ts' }, root)[0].folder.scope, 'outside')
assert.equal(fileAccess('Read', { file_path: '../shared/a.ts' }, root)[0].folder.path, '/workspace/shared')
assert.equal(fileAccess('Read', { file_path: '/home/user/.ssh/id_rsa' }, root)[0].folder, undefined)
assert.equal(fileAccess('Read', { file_path: '/home/user/.config/app.ts' }, root)[0].folder, undefined)
assert.equal(fileAccess('Read', { file_path: 'src/a.ts' })[0].folder, undefined)
const events = [
  { key: 1, at: 100, kind: 'Tool call', title: 'Read', input: '', failed: false, access: [read] },
  { key: 2, at: 200, kind: 'Tool call', title: 'Read', input: '', access: [read] },
  { key: 3, at: 300, kind: 'Command', title: 'Bash', input: '', execution: true, exit: 0, access: [read] },
  { key: 4, at: 400, kind: 'Tool call', title: 'exec', input: '', codeMode: true, access: [{ ...read, inferred: true }] },
  { key: 5, at: 500, kind: 'User request', title: 'User', input: '' },
]
const records = sessionRecords({ timelineEvents: [...events, events[0]] })
assert.equal(records.length, 5)
assert.equal(sameEvent(events[0], eventRef(events[0])), true)
assert.equal(sameEvent(events[0], { key: 1, at: 101 }), false)
const [folder] = folderGroups(records)
assert.equal(folder.counts.Read, 1)
assert.equal(folder.requests, 3)
assert.equal(capabilities(records).tools.find(row => row.name === 'Read').calls, 2)
assert.deepEqual(usage(records), { user: 1, tools: 4, commands: 1, errors: 0 })
console.log('Session overview evidence, privacy, grouping and usage passed')
