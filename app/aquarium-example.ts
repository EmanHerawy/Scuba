import type { AgentEvent, Session } from './session'
import { directStep } from './tool-record.ts'

const start = new Date('2026-01-12T14:32:00').getTime()
const event = (key: number, seconds: number, kind: AgentEvent['kind'], input: string): AgentEvent =>
  ({ key, at: start + seconds * 1000, kind, title: kind, input })
const command = directStep('Bash', { command: 'npm test' })
export const aquariumExample: Session = {
  id: 'example', provider: 'Claude Code', model: '', cwd: '', version: '', approvalPolicy: '',
  sandbox: '', limited: false,
  events: [
    event(1, 0, 'User request', 'Check status.txt and run the tests.'),
    event(2, 4, 'Assistant response', 'I will inspect the file, then run the tests.'),
    { ...event(3, 8, 'Tool call', ''), title: 'Code-mode request', codeMode: true,
      steps: [directStep('exec_command', { cmd: 'cat status.txt' })] },
    { ...event(4, 17, 'Command', ''), title: 'Bash', steps: [command], access: command.access,
      result: 'Example test failure', execution: true, exit: 1,
      requestAt: start + 17000, completedAt: start + 27132, approvalEvidence: {
        decision: 'Approved', actor: 'User', method: 'Interactive prompt', scope: 'Exact command',
        lifetime: 'This session', rule: 'Bash(npm test)', source: 'Example linked permission record',
        clock: 'example', requestAt: start + 17000, checkAt: start + 17005,
        decisionAt: start + 27095, executionAt: start + 27096, finishedAt: start + 27132
      } },
    event(5, 29, 'Assistant response', 'The tests failed. The issue is described in status.txt.')
  ]
}
