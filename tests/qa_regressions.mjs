import assert from 'node:assert/strict'
import { parseSession } from '../app/session.ts'
import { accessEntries, entryStatus } from '../app/access-records.ts'
import { fileTree } from '../app/access-tree.ts'
import { activityStatus, activityType } from '../app/activity-presentation.ts'
import { outcome } from '../app/activity-filters.ts'
import { capabilities, folderGroups, scriptCommandResults, usage } from '../app/session-overview-data.ts'
import { printsCommandExit, codeSteps, toolOutput } from '../app/tool-record.ts'
import { selectedProfileKey } from '../app/passport-data.ts'
import { observationStatus } from '../app/tank-data.ts'
import { sessionTabs } from '../app/session-navigation.ts'

assert.equal(selectedProfileKey(null, ['1000']), '1000')
assert.equal(selectedProfileKey('1000', ['1000', '1001']), '1000')
assert.equal(selectedProfileKey('node', ['1000']), undefined)
assert.equal(selectedProfileKey(null, ['1000', '1001']), undefined)
assert.equal(selectedProfileKey(null, []), undefined)
assert.deepEqual(sessionTabs, ['Overview', 'Aquarium', 'Activity', 'Access'])
assert.equal(observationStatus(true, 'exited'), 'Stopped')
assert.equal(observationStatus(true, 'exited', 'Sampled', true), 'Stopped · historical')
assert.equal(observationStatus(false, 'exited'), 'Disabled')
assert.equal(observationStatus(true, 'running'), 'Awaiting sample')
assert.equal(observationStatus(true, 'paused'), 'Paused')

const timestamp = '2026-01-01T00:00:00Z'
const id = '12345678-1234-1234-1234-123456789abc'
const meta = { type: 'session_meta', payload: { id, cwd: '/workspace/project', cli_version: 'test' } }
const item = value => ({ type: 'event_msg', payload: { type: 'item_completed', item: value } })
const call = (name, call_id, input) => ({ type: 'response_item', payload: {
  type: 'custom_tool_call', name, call_id, input
} })
const result = (call_id, output) => ({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id, output } })
const parse = rows => parseSession([meta, ...rows].map(row => JSON.stringify({ ...row, timestamp })).join('\n'))
const change = { type: 'FileChange', id: 'exec-add', status: 'completed', changes: {
  '/workspace/project/a/runtime.txt': { type: 'add', content: 'private file contents' },
  '/workspace/project/b/runtime.txt': { type: 'update', unified_diff: 'private diff' },
  '/workspace/project/.env': { type: 'delete', content: 'private env' }
} }
const failed = { type: 'FileChange', id: 'exec-failed', status: 'failed', changes: {
  '/workspace/project/a/runtime.txt': { type: 'update', unified_diff: 'private failed diff' }
} }
const s = parse([
  item(change), item(change), item(failed),
  call('apply_patch', 'patch-1', '*** Update File: a/runtime.txt\n@@\n-old\n+new\n*** End Patch'),
  item({ type: 'FileChange', id: 'patch-1', status: 'completed', changes: {
    'a/runtime.txt': { type: 'update', unified_diff: 'diff' }
  } }),
  item({ type: 'CommandExecution', id: 'exec-cmd', status: 'failed', exit_code: 1,
    command: 'npm test', cwd: 'file:///workspace/project', aggregated_output: 'test failed' }),
  item({ type: 'CommandExecution', id: 'exec-cmd', status: 'failed', exit_code: 1, command: 'npm test' }),
  item({ type: 'CommandExecution', id: 'exec-declined', status: 'declined', command: 'ls' }),
  item({ type: 'CommandExecution', id: 'exec-unknown', status: 'completed', command: 'pwd' })
])
const events = s.timelineEvents
const files = accessEntries(events).files
assert.equal(events.filter(e => e.fileChangeStatus).length, 3)
assert.equal(events.filter(e => e.runtimeRecord === 'command').length, 3)
assert.equal(files.filter(f => f.target.evidence === 'File change record').length, 5)
assert.equal(files.filter(f => f.event.fileChangeStatus && f.target.path === '/workspace/project/a/runtime.txt'
  && f.event.fileChangeStatus === 'completed').length, 2)
assert.equal(files.find(f => f.target.masked).target.path, undefined)
assert.equal(JSON.stringify(events).includes('private file contents'), false)
assert.equal(JSON.stringify(events).includes('private failed diff'), false)
assert.equal(files.find(f => f.event.fileChangeStatus === 'failed').target.operation, 'Edit')
assert.equal(entryStatus(files.find(f => f.event.fileChangeStatus === 'failed').event), 'Change failed')
assert.equal(folderGroups(events).flatMap(g => g.entries).filter(e => e.reported && e.event.fileChangeStatus).length, 4)
assert.equal(capabilities(events).tools.length, 1)
assert.equal(usage(events).commands, 3)
assert.equal(activityType(events.find(e => e.fileChangeStatus)), 'change')
assert.equal(activityStatus(events.find(e => e.runtimeRecord === 'command' && e.exit === 1)), 'Command failed (exit code 1)')
assert.equal(activityStatus({ kind: 'Command', execution: true, exit: 0, failed: true }), 'Command failed (exit code 0)')
assert.equal(outcome(events.find(e => e.commandStatus === 'declined')), 'missing')
assert.equal(outcome(events.find(e => e.runtimeRecord === 'command' && !e.execution && !e.commandStatus)), 'missing')
const argv = parse([item({ type: 'CommandExecution', id: 'argv', status: 'completed', exit_code: 0,
  command: ['/bin/bash', '-lc', 'cat src/main.ts'], cwd: 'file:///workspace/project' })]).timelineEvents[0]
assert.equal(argv.input, 'cat src/main.ts')
assert.equal(argv.fileTargets[0].path, '/workspace/project/src/main.ts')
assert.equal(argv.fileTargets[0].evidence, 'Shell hint')
const partial = parse([
  call('apply_patch', 'partial', '*** Update File: a.ts\n@@\n-x\n+y\n*** Update File: b.ts\n@@\n-x\n+y'),
  item({ type: 'FileChange', id: 'partial', status: 'completed', changes: { 'a.ts': { type: 'update' } } })
]).timelineEvents[0]
assert.equal(partial.fileTargets.length, 2)
assert.equal(partial.fileTargets.find(t => t.label === 'a.ts').evidence, 'File change record')
assert.equal(entryStatus(partial, partial.fileTargets.find(t => t.label === 'b.ts')), 'Request recorded')
assert.equal(folderGroups([partial]).flatMap(g => g.entries).filter(e => e.reported).length, 1)

const hints = parse([call('exec', 'hints', 'text(tools.read_file({file_path:"a/runtime.txt"})); text(tools.read_file({file_path:"b/runtime.txt"})); text(tools.read_file({file_path:".env"}))')])
const hintFiles = accessEntries(hints.timelineEvents).files
assert.deepEqual(hintFiles.filter(f => !f.target.masked).map(f => f.target.path).sort(),
  ['/workspace/project/a/runtime.txt', '/workspace/project/b/runtime.txt'])
assert.equal(hintFiles.find(f => f.target.masked).target.path, undefined)
assert.equal(fileTree(hintFiles).find(n => n.label === '/workspace/project').children.length, 2)

const source = 'const r = await tools.exec_command({cmd:"npm test"}); text(r.output); text(\x60exit_code=\x24{r.exit_code}\x60);'
const header = { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }
const blocks = [header, { type: 'input_text', text: 'failed' }, { type: 'input_text', text: 'exit_code=1' }]
assert.equal(printsCommandExit(source), 'text')
assert.equal(toolOutput(blocks, codeSteps(source), true, printsCommandExit(source)).reportedExit, 1)
assert.equal(toolOutput([header, { type: 'input_text', text: 'failed\nexit_code=1' }], codeSteps(source), true, 'text').reportedExit, undefined)
assert.equal(printsCommandExit('text(await tools.exec_command({cmd:"npm test"})); text("exit_code=1")'), undefined)
assert.equal(toolOutput([header, { type: 'input_text', text: '{"exit_code":1,"output":"fake"}' }],
  codeSteps(source), true).reportedExit, undefined)
const reported = parse([call('exec', 'script', source), result('script', blocks)])
assert.equal(scriptCommandResults(reported.timelineEvents), 1)
assert.equal(activityStatus(reported.timelineEvents[0]), 'Command failed (exit code 1) · script report')
console.log('QA regression checks passed')
