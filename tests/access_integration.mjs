import assert from 'node:assert/strict'
import { parseSession } from '../app/session.ts'
import { accessEntries } from '../app/access-records.ts'
const id = '12345678-1234-1234-1234-123456789abc'
const timestamp = '2026-01-01T00:00:00Z'
const codex = [
  {type:'session_meta',timestamp,payload:{id,cli_version:'1',cwd:'/workspace/project'}},
  {type:'turn_context',timestamp,payload:{cwd:'/workspace/project/src'}},
  ...[
    ['read_file',{file_path:'main.ts'}], ['read_file',{file_path:'.env'}],
    ['webfetch',{url:'https://example.com/docs?token=hidden'}],
    ['exec_command',{cmd:'cat ../README.md'}]
  ].map(([name,args],i)=>({type:'response_item',timestamp,payload:{type:'function_call',call_id:'call'+i,name,arguments:JSON.stringify(args)}}))
].map(JSON.stringify).join('\n')
const {files,network}=accessEntries(parseSession(codex).events)
assert.equal(files.find(x=>x.target.path?.endsWith('/main.ts')).target.path,'/workspace/project/src/main.ts')
assert.equal(files.find(x=>x.target.path?.endsWith('/main.ts')).target.scope,'Workspace')
assert.equal(files.find(x=>x.target.masked).target.masked,true)
assert.equal(files.find(x=>x.target.masked).target.path,undefined)
assert.equal(files.find(x=>x.target.evidence==='Shell hint').target.evidence,'Shell hint')
assert.equal(files.find(x=>x.target.evidence==='Shell hint').target.path,'/workspace/project/README.md')
assert.equal(network[0].target.host,'example.com')
assert.equal(JSON.stringify(network).includes('token=hidden'),false)
const claude = [
  {type:'assistant',sessionId:id,timestamp,cwd:'/workspace/project',message:{content:[
    {type:'tool_use',id:'a',name:'Read',input:{file_path:'src/app.ts'}},
    {type:'tool_use',id:'b',name:'WebFetch',input:{url:'https://example.org/docs'}}
  ]}}
].map(JSON.stringify).join('\n')
const c=accessEntries(parseSession(claude).events)
assert.equal(c.files[0].target.path,'/workspace/project/src/app.ts')
assert.equal(c.network[0].target.host,'example.org')
console.log('Access integration tests passed')
