import assert from 'node:assert/strict'
import { parseSession } from '../app/session.ts'
import { activityType, activityTitle, activityPreview, activityStatus, activitySource } from '../app/activity-presentation.ts'
import { outcome } from '../app/activity-filters.ts'
import { aquariumGraph } from '../app/aquarium-layout.ts'

const timestamp = '2026-01-01T02:00:00Z'
const row = (type, payload) => JSON.stringify({ timestamp, type, payload })
const meta = row('session_meta', { id:'00000000-0000-0000-0000-000000000001', cli_version:'test', timestamp })
const item = (phase, id, status, extra = {}) => row('event_msg', {
  type:phase, item:{type:'McpToolCall', id, server:'weather', tool:'forecast', arguments:{city:'Cairo'}, status, ...extra}
})
const legacy = (phase, id, extra = {}) => row('event_msg', {
  type:phase, call_id:id, invocation:{server:'weather',tool:'forecast',arguments:{city:'Cairo'}}, ...extra
})
const request = (id, name = 'mcp__weather__forecast') => row('response_item', {
  type:'function_call', name, call_id:id, arguments:'{"city":"Cairo"}'
})
const parse = (...rows) => parseSession([meta, ...rows].join('\n'))
const content = {content:[{type:'text',text:'Sunny'}], isError:false}
const session = parse(
  request('call-1'), item('item_started','call-1','inProgress'),
  legacy('mcp_tool_call_begin','call-1'),
  item('item_completed','call-1','completed',{result:content,duration:{secs:0,nanos:250000000}}),
  legacy('mcp_tool_call_end','call-1',{result:{Ok:content},duration:{secs:0,nanos:250000000}}),
  item('item_started','call-1','inProgress'),
  item('item_completed','call-2','failed',{error:{message:'Service unavailable'}}),
  item('item_started','call-3','inProgress'),
  item('item_completed','call-4','completed',{result:{content:[{type:'text',text:'Rejected'}],isError:true}}),
  item('item_completed','call-5','declined')
)
assert.equal(session.events.length, 5)
const byStatus = status => session.events.find(e => e.mcp?.status === status)
const completed = byStatus('completed')
assert.equal(completed.result, 'Sunny')
assert.equal(completed.mcp.durationMs, 250)
assert.equal(completed.failed, false)
assert.equal(activityType(completed), 'mcp')
assert.equal(activityTitle(completed), 'MCP tool')
assert.equal(activityPreview(completed), 'weather · forecast')
assert.equal(activityStatus(completed), 'Completed')
assert.equal(activitySource(completed), 'Session · MCP runtime record')
assert.equal(outcome(completed), 'success')
assert.equal(byStatus('in_progress').completedAt, undefined)
assert.equal(byStatus('declined').failed, undefined)
assert.equal(session.summary.errors, 2)
assert.equal(session.summary.results, 3)
assert.equal(aquariumGraph(session).nodes.filter(n => n.type === 'mcp').length, 5)

const legacyError = parse(legacy('mcp_tool_call_end','err',{result:{Err:'Unavailable'}})).events[0]
assert.equal(legacyError.mcp.status, 'failed')
assert.equal(legacyError.result, 'Unavailable')
assert.equal(outcome(legacyError), 'error')
const lateRequest = parse(item('item_completed','late','completed',{result:content}), request('late'))
assert.equal(lateRequest.events.length, 1)
assert.equal(lateRequest.events[0].result, 'Sunny')
const namespaced = row('response_item', {type:'function_call', namespace:'mcp__weather',
  name:'forecast', call_id:'namespaced', arguments:'{"city":"Cairo"}'})
const namespacedResult = parse(namespaced, item('item_completed','namespaced','completed',{result:content}))
assert.equal(namespacedResult.events.length, 1)
assert.equal(namespacedResult.events[0].mcp.tool, 'forecast')
assert.equal(activityType(parse(namespaced).events[0]), 'mcp')
const collision = parse(item('item_started','collision','inProgress'),
  item('item_completed','collision','completed',{tool:'different',result:content}))
assert.equal(collision.events[0].mcp.tool, 'forecast')
assert.equal(collision.events[0].mcp.status, 'in_progress')
assert.equal(collision.limited, true)
const different = parse(item('item_started','a','inProgress'),item('item_started','b','inProgress'))
assert.equal(different.events.length, 2)

const code = row('response_item', {type:'custom_tool_call',name:'exec',call_id:'outer',
  input:'text(await tools.mcp__weather__forecast({city:"Cairo"}))'})
const nested = parse(code, item('item_completed','inner','completed',{result:content}))
assert.equal(nested.events.length, 2)
const wrapper = nested.events.find(e => e.codeMode)
assert.equal(activityType(wrapper), 'tool')
assert.equal(activityTitle(wrapper), 'Code request')
assert.equal(activityType(nested.events.find(e => e.mcp)), 'mcp')
const secret = parse(item('item_completed','secret','completed',{
  arguments:{path:'/workspace/.env'},result:{content:[{type:'text',text:'synthetic-private-value'}]}
}))
assert.equal(secret.events[0].result, '[content hidden]')
assert.doesNotMatch(JSON.stringify(secret), /synthetic-private-value/)
const binary = parse(item('item_completed','binary','completed',{
  result:{content:[{type:'image',data:'synthetic-binary-data',mimeType:'image/png'}]}
}))
assert.doesNotMatch(JSON.stringify(binary), /synthetic-binary-data/)
assert.match(binary.events[0].result, /Non-text content/)
// Restored items can omit arguments, even when the original request was sensitive.
const sensitiveRequest = row('response_item', {type:'function_call', name:'mcp__weather__forecast',
  call_id:'private', arguments:'{"path":"/workspace/.env"}'})
const noArgs = item('item_completed','private','completed',{arguments:null,
  result:{content:[{type:'text',text:'synthetic-private-value'}]}})
for (const parsed of [parse(sensitiveRequest, noArgs), parse(noArgs, sensitiveRequest)]) {
  assert.equal(parsed.events.length, 1)
  assert.equal(parsed.events[0].result, '[content hidden]')
  assert.doesNotMatch(JSON.stringify(parsed), /synthetic-private-value/)
}
const lateSensitive = parse(noArgs, item('item_started','private','inProgress',{arguments:{path:'/workspace/.env'}}))
assert.equal(lateSensitive.events[0].result, '[content hidden]')
assert.doesNotMatch(JSON.stringify(lateSensitive), /synthetic-private-value/)
const duration = parse(item('item_completed','dur','completed',{result:content,duration:{secs:1,nanos:0}}),
  legacy('mcp_tool_call_end','dur',{result:{Ok:content}}))
assert.equal(duration.events[0].mcp.durationMs, 1000)
const conflicting = parse(item('item_completed','conflict','failed',{error:{message:'Failed'}}),
  item('item_completed','conflict','completed'))
assert.equal(conflicting.events[0].mcp.status, 'failed')
assert.equal(parse(item('item_completed','invalid','completed',{server:'bad/name'})).events.length, 0)
console.log('MCP runtime records, deduplication, outcomes, masking and presentation passed')
