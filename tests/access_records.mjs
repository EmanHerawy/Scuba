import { entryStatus } from '../app/access-records.ts'
import assert from 'node:assert/strict'
import { accessEntries, fileTargets, recordedRoot, webTargets } from '../app/access-records.ts'
import { fileTree, networkTree } from '../app/access-tree.ts'
import { parseSession } from '../app/session.ts'

const context = { cwd: '/workspace/scuba/src', root: '/workspace/scuba' }
const read = (path, key = 1, ctx = context) => fileTargets('Read', { file_path: path }, ctx, key)[0]
assert.equal(read('auth.ts').path, '/workspace/scuba/src/auth.ts')
assert.equal(read('/workspace/scuba-old/auth.ts').scope, 'Outside workspace')
assert.equal(read('../auth.ts').scope, 'Workspace')
assert.equal(read('auth.ts', 2, { cwd: context.cwd }).scope, 'Location unknown')
assert.equal(read('auth.ts', 2, {}).path, undefined)
assert.equal(recordedRoot('relative/root'), undefined)
const secret1 = read('/workspace/scuba/.env', 5), secret2 = read('/workspace/scuba/.env', 6)
assert.equal(secret1.masked, true)
assert.equal(secret1.path, undefined)
assert.notEqual(secret1.id, secret2.id)
assert.equal(JSON.stringify(secret1).includes('.env'), false)
assert.equal(fileTargets('Bash', { command: 'cat src/a.ts' }, context, 7)[0].evidence, 'Shell hint')
assert.deepEqual(fileTargets('Bash', { command: 'cat a | other' }, context, 7), [])
const patch = fileTargets('apply_patch', '*** Begin Patch\n*** Delete File: a.ts\n*** Update File: b.ts\n@@\n-old\n+new\n*** End Patch', context, 8)
assert.deepEqual(patch.map(x => x.operation), ['Delete', 'Edit'])
assert.equal(patch[1].proposedPatch.includes('+new'), true)
assert.equal(fileTargets('apply_patch', '*** Update File: .env\n+secret\n*** End Patch', context, 9)[0].proposedPatch, undefined)

const urls = webTargets('WebFetch', { url: 'https://user:pass@localhost:3000/repos/auth/abc?private=value#fragment' })
assert.equal(urls[0].host, 'localhost:3000')
assert.equal(urls[0].path, '/repos/[redacted]/[redacted]')
assert.equal(JSON.stringify(urls).includes('private=value'), false)
assert.deepEqual(webTargets('WebSearch', { query: 'https://example.com' }), [{ query: 'https://example.com', action: 'Search' }])
assert.deepEqual(webTargets('Bash', { command: 'curl https://example.com' }), [])
assert.deepEqual(webTargets('web__run', { open: [{ ref_id: 'https://example.com/a' }, { ref_id: 'turn1' }] }),
  [{ host: 'example.com', path: '/a', action: 'Open' }])
assert.deepEqual(webTargets('WebFetch', { url: 'file:///etc/passwd' }), [])

const event = { key: 1, at: 100, kind: 'Tool call', title: 'Read', input: '', fileTargets: [read('/workspace/scuba/src/auth.ts')] }
const { files } = accessEntries([event, event])
assert.equal(files.length, 1)
assert.equal(fileTree(files)[0].label, '/workspace/scuba')
assert.equal(networkTree([{ event, target: urls[0] }])[0].label, 'localhost:3000')
console.log('Access evidence tests passed')

const commandRecord = { key: 1, at: 1, kind: 'Command', title: 'exec_command', input: '' }
assert.equal(entryStatus({ ...commandRecord, commandStatus: 'declined' }), 'Execution declined')
assert.equal(entryStatus({ ...commandRecord, execution: true, exit: 0 }), 'Command exited 0')
assert.equal(entryStatus({ ...commandRecord, execution: true, exit: 1 }), 'Command exited 1')
assert.equal(entryStatus({ ...commandRecord, execution: true, exit: 0, reportedByCode: true }), 'Success reported')
