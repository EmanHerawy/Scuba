import assert from 'node:assert/strict'
import { activityType, activityTitle, activityPreview, activityStatus, activitySource, isSensitiveRequest } from '../app/activity-presentation.ts'
import { directStep } from '../app/tool-record.ts'
import { networkInterval } from '../app/network-data.ts'

const event = (name, input = {}, extra = {}) => {
  const step = directStep(name, input)
  return { key: 1, at: 1, kind: 'Tool call', title: name, input: '', steps: [step], access: step.access, ...extra }
}
for (const [name, args, type] of [
  ['Read', {file_path:'/workspace/config.ts'}, 'read'],
  ['Edit', {file_path:'/workspace/config.ts'}, 'change'],
  ['exec_command', {cmd:'npm test'}, 'command'],
  ['exec_command', {cmd:'cat /workspace/.env'}, 'read'],
  ['mcp__docs__search', {query:'example'}, 'mcp'],
  ['web_search', {search_query:[{q:'example'}]}, 'web'],
  ['unknown_tool', {}, 'tool']
]) assert.equal(activityType(event(name, args)), type)
const read = event('Read', {file_path:'/workspace/.env'})
assert.equal(activityTitle(read), 'File read')
assert.equal(activityPreview(read), 'Sensitive file')
assert.equal(isSensitiveRequest(read), true)
assert.equal(read.access[0].sensitivityReason, 'environment')
for (const [path, reason] of [
  ['/workspace/.env.local', 'environment'], ['/workspace/.ssh/config', 'credential-directory'],
  ['/workspace/.aws/config', 'credential-directory'], ['/workspace/auth.json', 'credential-config'],
  ['/workspace/.netrc', 'credential-config'], ['/workspace/id_ed25519.pub', 'ssh-key'],
  ['/workspace/cert.pem', 'key-extension'], ['/workspace/store.p12', 'key-extension']
]) {
  const access = event('Read', {file_path:path}).access[0]
  assert.equal(access.sensitivityReason, reason)
  assert.equal(access.target, 'Sensitive file')
}
assert.equal(event('Read', {file_path:'/workspace/environment.ts'}).access[0].sensitive, false)
assert.equal(isSensitiveRequest(event('exec_command', {cmd:'echo API_KEY=example'})), false)
const command = event('exec_command', {cmd:'npm test'}, { execution:true, exit:1, reportedByCode:true, codeMode:true })
assert.equal(activityStatus(command), 'Exit 1 reported')
assert.equal(activitySource(command), 'Session · code request')
assert.equal(activityStatus(event('Read', {file_path:'a.txt'}, {result:'ok'})), 'Result recorded')
assert.equal(activityStatus(event('Read', {file_path:'a.txt'})), 'No result recorded')
assert.equal(activityStatus({key:1,at:1,kind:'User request',title:'',input:'hi'}), undefined)
const mixed = event('exec_command', {}, { steps:[directStep('Read',{file_path:'a'}),directStep('web_search',{})] })
assert.equal(activityType(mixed), 'tool')
assert.equal(activityTitle(mixed), '2 tool requests')

const point = (source_at, rx, tx) => ({time:0, data:{source_at, rx, tx}})
const a = point('2026-01-01T00:00:00Z', 100, 200)
const b = point('2026-01-01T00:00:10Z', 160, 320)
assert.deepEqual(networkInterval(a,b), {from:Date.parse(a.data.source_at),to:Date.parse(b.data.source_at),seconds:10,received:60,sent:120})
assert.equal(networkInterval(b,a), null)
assert.equal(networkInterval(a,point(b.data.source_at, 0, 320)), null)
assert.equal(networkInterval(a,point(b.data.source_at, null, 320)), null)
assert.equal(networkInterval(a,point(null, 160, 320)), null)
assert.equal(networkInterval(undefined,b), null)
assert.equal(networkInterval(a,point(a.data.source_at,100,200)), null)
console.log('Activity types, evidence labels and network intervals passed')
