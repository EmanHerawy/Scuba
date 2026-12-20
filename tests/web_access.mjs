import assert from 'node:assert/strict'
import { parseSession } from '../app/session.ts'
import { accessEntries, webTargets } from '../app/access-records.ts'
import { networkTree } from '../app/access-tree.ts'
const timestamp = '2026-01-01T00:00:00Z'
const row = (type, payload) => JSON.stringify({ type, timestamp, payload })
const meta = row('session_meta', { id:'12345678-1234-1234-1234-123456789abc', cli_version:'1', cwd:'/workspace' })
const call = (id, name, input) => row('response_item', {type:'custom_tool_call',call_id:id,name,input})
const source = [
  meta,
  call('a','exec','const r = await tools.web__run({search_query:[{q:"Aswan weather"}]}); text(r)'),
  call('b','exec','await tools.web__run({open:[{ref_id:"turn0search4"},{ref_id:"https://example.org/docs?utm=hidden"}]})'),
  call('c','exec','await tools.web__run({search_query:[{q: dynamicQuery}]})'),
  row('response_item',{type:'function_call',call_id:'d',name:'WebSearch',arguments:JSON.stringify({query:'Jomaila'})}),
  row('response_item',{type:'web_search_call',id:'native',status:'completed',action:{type:'search',queries:['native query'],query:'native query'}}),
  row('response_item',{type:'web_search_call',id:'native',status:'completed',action:{type:'search',query:'native query'}})
].join('\n')
const session = parseSession(source)
const web = accessEntries(session.timelineEvents ?? session.events).network
assert.equal(web.length,5)
assert.ok(web.some(x=>x.target.query==='Aswan weather' && x.target.inferred))
assert.ok(web.some(x=>x.target.reference==='turn0search4' && x.target.inferred))
assert.ok(web.some(x=>x.target.host==='example.org' && x.target.path==='/docs' && x.target.inferred))
assert.ok(web.some(x=>x.target.query==='Jomaila' && !x.target.inferred))
assert.ok(web.some(x=>x.target.query==='native query' && !x.target.inferred))
assert.ok(!JSON.stringify(web.map(x=>x.target)).includes('utm=hidden'))
assert.ok(networkTree(web).some(n=>n.label==='Web searches' && n.children.length===3))
assert.equal(webTargets('web_search',{query:'password=secret-value'})[0].query,'[Query hidden]')
console.log('Web access tests passed')

// Structured Codex web.search extensions can accompany a code-mode request.
const webItem = { type: 'Extension', kind: 'web.search', id: 'exec-web-1',
  query: 'Wikipedia octopus', action: { type: 'search', query: 'Wikipedia octopus' },
  results: [{ type: 'text_result', url: 'https://en.wikipedia.org/wiki/Octopus?tracking=private' },
    { type: 'text_result', url: 'https://user:password@example.org/secret/token-value' }] }
const webEvent = row('event_msg', { type: 'item_completed', item: webItem,
  started_at_ms: Date.parse(timestamp), completed_at_ms: Date.parse(timestamp) })
const recorded = parseSession([meta, webEvent, webEvent,
  row('event_msg', { type: 'item_completed', item: { ...webItem, kind: 'other' } })].join('\n'))
const webRecords = accessEntries(recorded.timelineEvents ?? recorded.events).network
assert.equal(recorded.events.filter(e => e.webRecord).length, 1)
assert.ok(webRecords.some(x => x.target.query === 'Wikipedia octopus' && !x.target.inferred))
assert.ok(webRecords.some(x => x.target.host === 'en.wikipedia.org' && x.target.action === 'Search result'))
assert.ok(!JSON.stringify(webRecords.map(x => x.target)).includes('tracking='))
assert.ok(!JSON.stringify(webRecords.map(x => x.target)).includes('user:password'))
assert.ok(webRecords.some(x => x.target.action === 'Search result' && x.target.path?.includes('[redacted]')))
const opened = parseSession([meta, row('event_msg', { type: 'item_completed', item: {
  type: 'Extension', kind: 'web.search', id: 'open-1', query: 'https://en.wikipedia.org/wiki/Octopus',
  action: { type: 'openPage', url: 'https://en.wikipedia.org/wiki/Octopus' },
  results: [{ type: 'text_result', url: 'https://en.wikipedia.org/wiki/Octopus' }]
} }), row('event_msg', { type: 'item_completed', thread_id: 'another-thread', item: webItem })].join('\n'))
const openTargets = accessEntries(opened.timelineEvents ?? opened.events).network
assert.equal(openTargets.length, 1)
assert.equal(openTargets[0].target.action, 'Open')
assert.equal(openTargets[0].target.host, 'en.wikipedia.org')
assert.equal(opened.events.find(e => e.webRecord)?.webRecord.action, 'open')
console.log('Structured web search tests passed')
