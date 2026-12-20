import { useId, useState } from 'react'
import type { ReactNode } from 'react'
import type { SessionFile } from './passport-data'
import { groupSessionFiles } from './session-index'
import './session-groups.css'

export type SessionGroupProps = {
  files: SessionFile[]; selection: string | null; activeKey: string | null
  onSelect: (key: string | null) => void
}

export const shortSessionId = (id: string) => id.length > 12 ? id.slice(0, 8) + '…' + id.slice(-6) : id
const name = (file: SessionFile) => file.session_id
  ? 'Session ' + shortSessionId(file.session_id) : 'Session file ' + file.key.slice(0, 8)
const modified = (file: SessionFile) => new Date(file.modified_ms).toLocaleString()

// Only the active file's records are rendered. Switching loads that file independently.
export function SessionGroups({ files, selection, activeKey, onSelect, children }: SessionGroupProps & { children: ReactNode }) {
  const [collapsed, setCollapsed] = useState<string | null>(null)
  const prefix = useId()
  const groups = groupSessionFiles(files)
  return <div className="session-groups">
    <div className="session-groups-heading">
      <div><h3>Sessions <span>· {groups.length}</span></h3>
        <p>Discovered profile sessions{groups.length !== files.length ? ' · ' + files.length + ' source files' : ''}</p></div>
      {selection ? <button type="button" onClick={() => { setCollapsed(null); onSelect(null) }}>Follow latest</button>
        : <span className="session-following">Following latest</span>}
    </div>
    {selection && !files.some(file => file.key === selection) &&
      <p className="session-notice" role="status">The selected session file is no longer available.</p>}
    {groups.map((group, index) => {
      const file = group.files[0]
      const selected = group.files.some(entry => entry.key === activeKey)
      const open = selected && collapsed !== group.identity
      const panel = prefix + '-' + file.key
      return <div className={'session-group' + (selected ? ' selected' : '')} key={group.identity}>
        <button type="button" className="session-group-button" aria-expanded={open} aria-controls={panel}
          onClick={() => {
            if (selected) setCollapsed(open ? group.identity : null)
            else { setCollapsed(null); onSelect(file.key) }
          }}>
          <span><strong title={file.session_id ?? undefined}>{name(file)}</strong><small>File modified {modified(file)}</small></span>
          <span className="session-group-tags">{index === 0 && <span>Latest</span>}
            {!file.during_run && <span>Predates run</span>}<b aria-hidden="true">{open ? '−' : '+'}</b></span>
        </button>
        <div id={panel} className="session-group-content" hidden={!open}>{open && <>
          {group.files.length > 1 && <label className="session-source-select">Session file
            <select value={activeKey ?? file.key} onChange={event => onSelect(event.target.value)}>
              {group.files.map((source, n) => <option key={source.key} value={source.key}>
                {n === 0 ? 'Latest file' : 'Other file'} · {modified(source)}
              </option>)}
            </select>
          </label>}
          {children}
        </>}</div>
      </div>
    })}
  </div>
}

export function SessionSelect({ files, selection, onSelect }: SessionGroupProps) {
  const id = useId()
  if (!files.length && !selection) return null
  return <div className="session-select">
    <label htmlFor={id}>Agent session</label>
    <select id={id} value={selection ?? ''} onChange={event => onSelect(event.target.value || null)}>
      <option value="">Choose a session</option>
      {selection && !files.some(file => file.key === selection) && <option value={selection}>Unavailable selection</option>}
      {files.map(file => <option key={file.key} value={file.key}>{name(file)} · {modified(file)}</option>)}
    </select>
  </div>
}
