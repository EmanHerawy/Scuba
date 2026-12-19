import type { AgentEvent, Session } from './session'
import { directStep } from './tool-record.ts'

const start = new Date('2026-01-12T14:32:00').getTime()
const event = (key: number, seconds: number, kind: AgentEvent['kind'], input: string): AgentEvent =>
  ({ key, at: start + seconds * 1000, kind, title: kind, input })
const tool = (key: number, seconds: number, name: string, args: object): AgentEvent => {
  const step = directStep(name, args)
  return { ...event(key, seconds, 'Tool call', ''), title: name, steps: [step], access: step.access, result: 'Example result' }
}
const code: AgentEvent = {
  ...event(4, 16, 'Tool call', ''), title: 'Code-mode request', codeMode: true,
  steps: [directStep('exec_command', { cmd: 'npm test' }), directStep('Read', { file_path: 'status.txt' })]
}
export const aquariumExample: Session = {
  id: 'example', provider: 'Claude Code', model: '', cwd: '', version: '', approvalPolicy: '',
  sandbox: '', limited: false,
  events: [
    event(1, 0, 'User request', 'Check the project and explain the failing test.'),
    event(2, 5, 'Assistant response', 'I will inspect the project and run the tests.'),
    tool(3, 9, 'Read', { file_path: 'status.txt' }), code,
    tool(5, 29, 'Bash', { command: 'npm test' }),
    event(6, 42, 'Assistant response', 'The test failed. I found the relevant file.'),
    event(7, 55, 'User request', 'Please update the file.'),
    event(8, 60, 'Assistant response', 'I will make the change.'),
    tool(9, 72, 'Edit', { file_path: 'status.txt' }),
    event(10, 85, 'Assistant response', 'The update is ready.')
  ]
}
