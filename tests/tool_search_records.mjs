import assert from 'node:assert/strict'
import { parseSession } from '../app/session.ts'
import { activityType, activityTitle, activityPreview, activityStatus, activitySource } from '../app/activity-presentation.ts'
import { outcome, searchable, toolNames } from '../app/activity-filters.ts'
import { aquariumGraph } from '../app/aquarium-layout.ts'
const timestamp = '2026-01-01T02:00:00Z'
const row = (type, payload) => JSON.stringify({ timestamp, type, payload })
const meta = row('session_meta', {id:'00000000-0000-0000-0000-000000000001',cli_version:'test',timestamp})
const call = (id, args = {goal:'Find weather tools'}, execution = 'client') => row('response_item', {
  type:'tool_search_call', call_id:id, execution, status:'completed', arguments:args
})
const output = (id, tools, status = 'completed', execution = 'client') => row('response_item', {
  type:'tool_search_output', call_id:id, execution, status, tools
})
const parse = (...rows) => parseSession([meta,...rows].join('\n'))
const defs = [{type:'namespace',name:'weather',tools:[{type:'function',name:'forecast'},{type:'function',name:'current'}]},
  {type:'function',name:'other'}]
const parsed = parse(call('a'),output('a',defs),output('a',defs),call('a'))
assert.equal(parsed.events.length, 1)
const event = parsed.events[0]
assert.equal(activityType(event), 'discovery')
assert.equal(activityTitle(event), 'Tool search')
assert.equal(activityPreview(event), 'Find weather tools')
assert.equal(activityStatus(event), 'Completed')
assert.equal(activitySource(event), 'Session · tool search record')
assert.equal(event.search.definitions, 2)
assert.deepEqual(event.search.names, ['weather · forecast','weather · current','other'])
assert.deepEqual(toolNames(event), ['tool_search'])
assert.equal(outcome(event), 'success')
assert.match(searchable(event), /forecast/)
assert.equal(aquariumGraph(parsed).nodes[0].type, 'discovery')
assert.equal(parsed.summary.requests, 1)
assert.equal(parsed.summary.results, 1)
const hosted = parse(call(null,{paths:['weather']},'server'),output(null,defs,'completed','server'))
assert.equal(hosted.events.length, 2)
assert.equal(hosted.events.filter(e => e.search.standalone).length, 1)
assert.equal(hosted.summary.requests, 1)
assert.equal(activityTitle(hosted.events.find(e => e.search.standalone)), 'Tool search results')
const late = parse(output('late',defs),call('late'))
assert.equal(late.events.length, 1)
assert.equal(late.events[0].search.standalone, false)
assert.equal(late.events[0].search.status, 'completed')
const failed = parse(call('f'),output('f',[],'failed')).events[0]
assert.equal(activityStatus(failed), 'Search error reported')
assert.equal(outcome(failed), 'error')
const secret = parse(output('s',defs),call('s',{goal:'Read /workspace/.env'})).events[0]
assert.equal(secret.result, '[content hidden]')
assert.deepEqual(secret.search.names, [])
const masked = parse(call('s',{goal:'Read /workspace/.env'}),output('s',defs)).events[0]
assert.equal(masked.result, '[content hidden]')
assert.doesNotMatch(JSON.stringify(masked), /weather · forecast/)
const limited = parse(call('many'),output('many',Array.from({length:105},(_,i)=>({type:'function',name:'tool'+i}))))
assert.equal(limited.events[0].search.definitions, 105)
assert.equal(limited.events[0].search.names.length, 100)
assert.equal(limited.events[0].search.namesLimited, true)
const code = row('response_item',{type:'custom_tool_call',name:'exec',call_id:'outer',
  input:'text(await tools.tool_search({query:"weather",limit:5}))'})
const codeEvent = parse(code).events[0]
assert.equal(activityType(codeEvent), 'discovery')
assert.equal(activityTitle(codeEvent), 'Tool search in code')
assert.equal(activityStatus(codeEvent), 'Search found in code')
assert.equal(codeEvent.search, undefined)
const printed = row('response_item',{type:'custom_tool_call_output',call_id:'outer',
  output:[{type:'input_text',text:'Script completed\nWall time 0.1 seconds\nOutput:\n'},{type:'input_text',text:'{"status":"completed","tools":[{"name":"get_weather"}]}'}]})
const codeResult = parse(code,printed).events[0]
assert.equal(codeResult.search.reportedByCode, true)
assert.equal(codeResult.search.status, 'unknown')
assert.equal(codeResult.failed, undefined)
assert.deepEqual(codeResult.search.names, ['get_weather'])
assert.equal(activityStatus(codeResult), 'Code-reported result')
assert.equal(activitySource(codeResult), 'Session · code-reported search')
console.log('Tool-search requests, results, hosted records, masking and presentation passed')
