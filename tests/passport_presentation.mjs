import assert from 'node:assert/strict'
import { accessBoundaryNote, approvalPrompt } from '../app/passport-presentation.ts'

assert.deepEqual(approvalPrompt('sandbox approval: disabled'), { label: 'Sandbox escalation', mayPrompt: false })
assert.deepEqual(approvalPrompt('request permissions: enabled'), { label: 'Permission requests', mayPrompt: true })
assert.deepEqual(approvalPrompt('mcp elicitations: enabled'), { label: 'MCP input requests', mayPrompt: true })
assert.equal(approvalPrompt('unknown: enabled'), undefined)
assert.equal(approvalPrompt('rules: unknown'), undefined)
assert.match(accessBoundaryNote('workspace-write', true, false), /\/workspace mount read-only/)
assert.match(accessBoundaryNote('workspace-write', true, true), /Operating system file permissions/)
assert.match(accessBoundaryNote(undefined, undefined, undefined), /Docker/)
console.log('Permission scope and approval prompt presentation passed')
