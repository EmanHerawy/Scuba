import assert from 'node:assert/strict'
import { codeSteps, directStep, displayText, toolOutput } from '../app/tool-record.ts'
import { parseSession } from '../app/session.ts'
import { commandEvent, eventLabel, fileEvent, matchesFile, outcome, toolNames } from '../app/activity-filters.ts'

const code = 'const r = await tools.exec_command({cmd:"ls -la /workspace",yield_time_ms:1000}); text(JSON.stringify({exit_code:r.exit_code,output:r.output}))'
const steps = codeSteps(code)
assert.equal(steps.length, 1)
assert.equal(steps[0].name, 'exec_command')
assert.equal(steps[0].label, 'Shell · ls')
assert.equal(steps[0].request, 'ls -la /workspace')
assert.equal(steps[0].inferred, true)
assert.equal(codeSteps('/* tools.fake({}) */ text("tools.fake({})")').length, 0)
assert.equal(codeSteps('text(await tools.exec_command({cmd: variable}))')[0].request, '')
assert.equal(codeSteps('text(await tools.exec_command({cmd:`cat ${path}`}))')[0].request, '')
const web = codeSteps('const r = await tools.web__run({search_query:[{q:"weather Cairo"}],response_length:"short"}); text(r)')
assert.equal(web[0].label, 'Web search')
assert.match(web[0].request, /weather Cairo/)
const header = { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }
const result = toolOutput([header, {type:'input_text',text:JSON.stringify({exit_code:1,output:'not found'})}], steps, true)
assert.equal(result.reportedExit, 1)
assert.equal(result.text, 'not found')
assert.equal(toolOutput([header, {type:'input_text',text:'weather result'}], web, true).text, 'weather result')
assert.equal(toolOutput('private data', [directStep('exec_command',{cmd:'cat .env'})], false).text, '[Sensitive output hidden]')
assert.equal(directStep('exec_command',{cmd:'ls',justification:'check credentials'}).sensitive, false)
assert.equal(directStep('exec_command',{cmd:'cat /workspace/.env > /dev/null'}).access[0].sensitive, true)
assert.doesNotMatch(displayText('api_key=synthetic-canary\nhello'), /synthetic-canary/)
assert.equal(displayText('x'.repeat(30), 10), 'x'.repeat(10) + '\n[Truncated]')
const timestamp = '2026-01-01T02:00:00Z'
const id = '00000000-0000-0000-0000-000000000001'
const rows = [
  { type:'session_meta', payload:{id,cli_version:'test',timestamp} },
  { type:'event_msg', payload:{type:'user_message',message:'List the folder'} },
  { type:'response_item', payload:{type:'custom_tool_call',name:'exec',call_id:'1',input:code} },
  { type:'response_item', payload:{type:'custom_tool_call_output',call_id:'1',output:[header,{type:'input_text',text:'{"exit_code":1,"output":"not found"}'}]} },
  { type:'event_msg', payload:{type:'agent_message',message:'The command failed.'} },
  { type:'response_item', payload:{type:'custom_tool_call',name:'exec',call_id:'2',input:'text(await tools.exec_command({cmd:"cat .env"}))'} },
  { type:'response_item', payload:{type:'custom_tool_call_output',call_id:'2',output:[header,{type:'input_text',text:'sensitive-canary'}]} }
].map(row=>JSON.stringify({...row,timestamp})).join('\n')
const parsed = parseSession(rows)
const calls = parsed.timelineEvents.filter(e=>e.kind==='Tool call')
assert.equal(calls.length, 2)
assert.equal(outcome(calls[1]), 'error')
assert.equal(calls[1].reportedByCode, true)
assert.deepEqual(toolNames(calls[1]), ['exec_command'])
assert.equal(commandEvent(calls[1]), true)
assert.equal(fileEvent(calls[0]), true)
assert.equal(matchesFile(calls[0], 'sensitive'), true)
assert.equal(eventLabel(calls[1]), 'Shell · ls')
assert.equal(JSON.stringify(parsed).includes('sensitive-canary'), false)
console.log('Code-mode requests, result blocks, filters, outcomes and masking passed')
