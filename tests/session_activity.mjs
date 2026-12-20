import assert from 'node:assert/strict'
import { decisionOf, formatDuration, recordsOf, responseSamples, summarizeActivity, timings, turnsOf } from '../app/session-activity-data.ts'

const event = (key, at, more = {}) => ({ key, at, kind: 'Tool call', title: 'Bash', input: '', ...more })
const approved = event(1, 1000, { sourceId: 'call:1', requestAt: 1000, result: 'failed', failed: true, completedAt: 1132,
  approvalEvidence: { source: 'linked decision', clock: 'session', decision: 'Approved', actor: 'User', lifetime: 'Once',
    checkAt: 1005, checkResolvedAt: 1105, waitAt: 1010, waitEndedAt: 1100, executionAt: 1106, finishedAt: 1132 } })
const reuse = event(2, 1200, { sourceId: 'call:2', completedAt: 1250, result: 'ok',
  approvalEvidence: { source: 'linked reuse', clock: 'session', decision: 'Reused', originalId: 'call:1' } })
const missing = event(3, 1300)
const pending = event(4, 1400, { approvalEvidence: { source: 'prompt record', decision: 'Pending' } })
const user = { key: 5, at: 900, kind: 'User request', title: 'User', input: 'Run tests' }
const records = recordsOf({ events: [approved, reuse, missing, pending, user, { ...approved, completedAt: 1132 }] })
assert.equal(records.length, 5)
assert.equal(turnsOf(records).length, 1)
assert.equal(turnsOf(records.slice(1))[0].prompt, undefined)
assert.equal(decisionOf(missing), 'Unknown')
assert.equal(decisionOf(pending), 'Pending')
assert.equal(decisionOf(reuse), 'Prior grant')
assert.deepEqual(timings(approved), { check: 100, response: 90, execution: 26, total: 132 })
assert.deepEqual(timings(event(6, 2000, { completedAt: 1999, result: 'x' })), {})
const prompts = event(7, 1, { approvalEvidence: { source: 'linked', clock: 'a', prompts: [
  { presentedAt: 1, respondedAt: 11, clock: 'a' }, { presentedAt: 4, respondedAt: 24, clock: 'a' },
  { presentedAt: 0, respondedAt: 100, clock: 'b' }, { presentedAt: 9, respondedAt: 3, clock: 'a' }
] } })
assert.deepEqual(responseSamples(prompts), [10, 20])
const summary = summarizeActivity(records)
assert.equal(summary.operations.length, 4)
assert.equal(summary.errors, 1)
assert.equal(summary.paired.length, 1)
assert.equal(summary.decisions.get('User · Once').length, 1)
assert.equal(summary.decisions.get('Prior grant').length, 1)
assert.equal(summary.decisions.get('Unknown').length, 1)
assert.equal(formatDuration(10132), '10.132s')
console.log('Activity grouping, decisions, timing and coverage passed')
