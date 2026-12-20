import type { SessionFile } from './passport-data'

export type SessionGroupProps = {
  files: SessionFile[]; selection: string | null; activeKey: string | null
  onSelect: (key: string | null) => void
}

export const shortSessionId = (id: string) => id.length > 12 ? id.slice(0, 8) + '…' + id.slice(-6) : id
const name = (file: SessionFile) => file.session_id
  ? 'Session ' + shortSessionId(file.session_id) : 'Session file ' + file.key.slice(0, 8)
export const sessionName = name
