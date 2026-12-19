import type { SessionFile } from './passport-data'

export type SessionGroup = { identity: string; files: SessionFile[] }

// A profile can contain multiple copies of one session. Unknown IDs stay separate.
export function groupSessionFiles(files: SessionFile[]): SessionGroup[] {
  const groups = new Map<string, SessionGroup>()
  for (const file of files) {
    const identity = file.session_id ? 'session:' + file.session_id.toLowerCase() : 'file:' + file.key
    const group = groups.get(identity)
    if (group) group.files.push(file)
    else groups.set(identity, { identity, files: [file] })
  }
  return [...groups.values()]
}
