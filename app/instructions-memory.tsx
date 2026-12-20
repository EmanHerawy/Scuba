import { useEffect, useRef, useState } from 'react'
import { AppendixModal } from './appendix-modal'
import { fetchMemory, diffLines, memoryRequests, safeMemoryPath } from './session-memory-data'
import type { LoadEvidence, MemoryFile, MemoryResponse, MemorySource } from './session-memory-data'
import type { AgentEvent, Session } from './session'
import { shortSessionId } from './session-groups'

const date = (at?: number | null) => at == null ? 'Unavailable' : new Date(at).toLocaleString()
const basename = (path: string) => path.split('/').at(-1) ?? path
const sourceKey = (s?: MemorySource) => s ? [s.id, s.agent, s.engine, s.profile, s.selection].join('|') : ''
export type CatalogState = { status: 'loading' | 'ready' | 'unavailable'; data?: MemoryResponse }
export function useMemoryCatalog(source: MemorySource | undefined, enabled: boolean) {
  const key = sourceKey(source)
  const [state, setState] = useState<{ key: string; value: CatalogState }>({ key: '', value: { status: 'unavailable' } })
  const [retry, setRetry] = useState(0)
  const completed = useRef('')
  useEffect(() => {
    if (!enabled || !source || !key) return
    const request = key + '|' + retry
    if (completed.current === request) return
    const controller = new AbortController()
    setState({ key, value: { status: 'loading' } })
    fetchMemory(source, 'list', controller.signal).then(data => {
      if (controller.signal.aborted) return
      completed.current = request; setState({ key, value: { status: 'ready', data } })
    }).catch(() => {
      if (controller.signal.aborted) return
      completed.current = request; setState({ key, value: { status: 'unavailable' } })
    })
    return () => controller.abort()
  }, [key, enabled, retry])
  const value: CatalogState = !source ? { status: 'unavailable' } : state.key === key ? state.value : { status: 'loading' }
  return { ...value, refresh: () => setRetry(n => n + 1) }
}

export type MemoryLocation = { key: string; tab: 'Content' | 'History' | 'Changes' }
type Row = { key: string; path: string; scope: string; kind: string; file?: MemoryFile; load?: LoadEvidence }
function fileRows(session: Session, catalog?: MemoryResponse): Row[] {
  const loads = session.instructionLoads ?? []
  const rows: Row[] = (catalog?.files ?? []).map(file => ({
    key: file.key, path: file.path, scope: file.scope, kind: file.kind, file,
    load: loads.filter(l => l.path === file.path).at(-1)
  }))
// Session records remain visible even when the current file cannot be found.
  for (const event of session.timelineEvents ?? session.events) for (const target of event.fileTargets ?? []) {
    const path = target.path && safeMemoryPath(target.path)
    if (!path || target.masked || rows.some(r => r.path === path)) continue
    const name = basename(path)
    const recognized = session.provider === 'Codex CLI' ? /^AGENTS(?:\.override)?\.md$/.test(name)
      : /^CLAUDE(?:\.local)?\.md$/.test(name)
    if (!recognized) continue
    rows.push({ key: 'record:' + path, path, scope: name === 'CLAUDE.local.md' ? 'Local' : 'Recorded path', kind: 'Instructions',
      load: loads.filter(l => l.path === path).at(-1) })
  }
  for (const load of loads) if (load.path && !rows.some(r => r.path === load.path)) {
    rows.push({ key: 'record:' + load.path, path: load.path, scope: 'Recorded path',
      kind: load.path.includes('/memory/') ? 'Memory' : 'Instructions', load })
  }
  return rows.sort((a, b) => a.kind.localeCompare(b.kind) || a.scope.localeCompare(b.scope) || a.path.localeCompare(b.path))
}
export function InstructionsMemory({ session, source, catalog, close, onActivity, initial }: {
  session: Session; source?: MemorySource; catalog: CatalogState & { refresh: () => void }
  close: () => void; onActivity: (event: AgentEvent, location: MemoryLocation) => void; initial?: MemoryLocation
}) {
  const [location, setLocation] = useState<MemoryLocation | null>(initial ?? null)
  const [history, setHistory] = useState<MemoryResponse | null>(null)
  const [contents, setContents] = useState<Record<string, { text: string; at: number }>>({})
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [before, setBefore] = useState('')
  const [after, setAfter] = useState('current')
  const rows = fileRows(session, catalog.data)
  const row = rows.find(r => r.key === location?.key)
  const requests = row ? memoryRequests(session, row.path) : []
  const locationKey = location?.key, tab = location?.tab
  const fileKey = row?.file?.key
  const sourceId = sourceKey(source)
  useEffect(() => {
    if (!source || !fileKey || (tab !== 'History' && tab !== 'Changes')) return
    const controller = new AbortController()
    setLoading(true); setError('')
    fetchMemory(source, 'history', controller.signal, fileKey).then(data => {
      if (controller.signal.aborted) return
      setHistory(data); setBefore(old => old || data.commits?.[0]?.revision || '')
    }).catch(() => { if (!controller.signal.aborted) setError('Git history is unavailable.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [sourceId, fileKey, tab])
  const revisions = tab === 'Content' ? ['current'] : tab === 'Changes' && before ? [before, after] : []
  const revisionKey = revisions.join('|')
  useEffect(() => {
    if (!source || !fileKey || !revisionKey) return
    const controller = new AbortController()
    setLoading(true); setError('')
    Promise.all([...new Set(revisionKey.split('|'))].map(async revision => {
      const data = await fetchMemory(source, 'content', controller.signal, fileKey, revision)
      if (data.content == null) throw new Error('Content unavailable')
      return [revision, { text: data.content, at: data.observed_ms }] as const
    })).then(items => { if (!controller.signal.aborted) setContents(Object.fromEntries(items)) })
      .catch(() => { if (!controller.signal.aborted) { setContents({}); setError('This revision is unavailable or exceeds the safe read limit.') } })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [sourceId, fileKey, revisionKey])
  function selectFile(key: string) {
    setHistory(null); setContents({}); setError(''); setBefore(''); setAfter('current')
    setLocation({ key, tab: 'Content' })
  }
  function selectTab(next: MemoryLocation['tab']) {
    if (!location) return
    setContents({}); setError(''); setLoading(false)
    setLocation({ ...location, tab: next })
  }
  const diff = tab === 'Changes' && contents[before] && contents[after] ? diffLines(contents[before].text, contents[after].text) : null
  const loads = session.instructionLoads ?? []
  return <AppendixModal className="instructions-memory-modal" label="Instructions & Memory" onClose={close}>
    <header className="data-modal-header"><div>
      <h2>Instructions &amp; Memory</h2><p>Session · {shortSessionId(session.id)} · {session.provider}</p>
    </div><button data-modal-focus onClick={close}>Close</button></header>
    {location && <nav className="insight-tabs" aria-label="File views">
      <button onClick={() => { setLocation(null); setError(''); setLoading(false) }}>Back to files</button>
      {(['Content', 'History', 'Changes'] as const).map(t => <button key={t} aria-current={tab === t ? 'page' : undefined}
        onClick={() => selectTab(t)}>{t}</button>)}
    </nav>}
    <div className="data-modal-body" key={locationKey + ':' + tab}>
      {!location ? <>
        <p className="insight-note">Current file discovery and recorded session evidence are shown separately. Discovery covers standard locations. Custom paths may be unavailable.</p>
        {catalog.status === 'loading' && <p role="status">Checking scoped file metadata…</p>}
        {catalog.status === 'unavailable' && <p className="insight-note">Current file discovery is unavailable for this profile.</p>}
        {catalog.data && <p className="insight-note">Files observed {date(catalog.data.observed_ms)}{catalog.data.partial && ' · Partial discovery'}</p>}
        {!!rows.length && <div className="memory-file-head" aria-hidden="true"><span>File</span><span>Scope</span><span>Evidence</span><span>Last observed</span></div>}
        {(['Instructions', 'Memory'] as const).map(kind => <section className="insight-section" key={kind}>
          <h3>{kind}</h3>
          {rows.filter(r => r.kind === kind).map(r => <button className="memory-file-row" key={r.key}
            onClick={() => selectFile(r.key)}>
            <span><strong>{basename(r.path)}</strong><small>{r.path}</small></span>
            <span>{r.scope}</span><span>{r.load ? 'Load recorded' : r.file ? 'Found' : 'Session record'}</span>
            <time>{date(r.file ? catalog.data?.observed_ms : r.load?.at ?? memoryRequests(session, r.path).at(-1)?.event.at)}</time><b>›</b>
          </button>)}
          {!rows.some(r => r.kind === kind) && <p className="insight-note">No {kind.toLowerCase()} evidence available.</p>}
        </section>)}
        {loads.some(l => l.directory) && <section className="insight-section"><h3>Recorded instruction blocks</h3>
          {loads.filter(l => l.directory).map(l => <p className="insight-note" key={l.row}>
            {l.directory} · {date(l.at)} · {l.source}. Individual source files are unverified.</p>)}
        </section>}
        <button onClick={catalog.refresh}>Refresh file metadata</button>
      </> : row ? <>
        <div className="memory-file-title"><h3>{row.path}</h3><p>{row.scope} · {row.kind}
          {row.load && ' · Load recorded ' + date(row.load.at)}</p></div>
        {tab === 'Content' && (contents.current ? <>
          <p className="insight-note">Current file · read {date(contents.current.at)}. This may differ from the session version.</p>
          <pre className="memory-content">{contents.current.text}</pre>
        </> : !loading && <p className="insight-note">Current content is unavailable.</p>)}
        {tab === 'History' && <>
          <section className="insight-section"><h3>Session interactions</h3>
            {requests.length ? requests.map((r, i) => <button className="insight-list-row" key={i}
              onClick={() => onActivity(r.event, { key: row.key, tab: 'History' })}>
              <span>{date(r.event.at)} · {r.operation} {r.evidence === 'File change record'
                ? r.event.fileChangeStatus === 'completed' ? 'completed (reported)' : r.event.fileChangeStatus === 'failed'
                  ? 'failed' : 'status unavailable' : r.evidence === 'Code hint' || r.evidence === 'Shell hint' ? 'unverified' : 'requested'}</span>
              <strong>{r.evidence}</strong><b>View in Activity ›</b>
            </button>) : <p className="insight-note">No matching interactions in retained records.</p>}
          </section>
          {row.load && <section className="insight-section"><h3>Recorded load</h3>
            <p>{date(row.load.at)} · {row.load.source} · Record {row.load.row}</p></section>}
          <section className="insight-section"><h3>Git commits</h3>
            {history?.history_available && history.commits?.length ? history.commits.map(c =>
              <button className="insight-list-row" key={c.revision} onClick={() => {
                setBefore(c.revision); setAfter('current'); setContents({}); setLocation({ ...location, tab: 'Changes' })
              }}><span>{date(c.at)}</span><strong>{c.revision.slice(0, 10)}</strong><b>Compare ›</b></button>)
              : <p className="insight-note">{loading ? 'Checking Git history…' : 'Git history is unavailable or has no recorded commits for this file.'}</p>}
          </section>
          <p className="insight-note">Requests describe intended operations. Reported changes do not establish current file state or authorship.</p>
        </>}
        {tab === 'Changes' && <>
          {history?.history_available && !!history.commits?.length ? <>
            <div className="memory-revisions">
              {([['Before', before, setBefore], ['After', after, setAfter]] as const).map(([label, value, set]) =>
                <label key={label}>{label}<select value={value} onChange={e => { setContents({}); set(e.target.value) }}>
                  <option value="current">Current file</option>
                  {history.commits!.map(c => <option key={c.revision} value={c.revision}>Git · {c.revision.slice(0, 10)} · {date(c.at)}</option>)}
                </select></label>)}
            </div>
            {diff ? <><p className="insight-note">{diff.some(l => l.kind !== 'same') ? 'Observed difference between available revisions. Actor unknown.' : 'No visible differences between the masked revisions.'}</p>
              <pre className="memory-diff">{diff.map((l, i) => <span key={i} className={l.kind}>{l.kind === 'add' ? '+ ' : l.kind === 'remove' ? '− ' : '  '}{l.text}{'\n'}</span>)}</pre>
            </> : !loading && <p className="insight-note">Comparison unavailable for these revisions or file size.</p>}
          </> : <p className="insight-note">{loading ? 'Checking available revisions…' : 'Two available revisions are required for a comparison.'}</p>}
          {requests.filter(r => r.patch).map((r, i) => <section className="insight-section" key={i}>
            <h3>Proposed patch · {date(r.event.at)}</h3><p className="insight-note">Submitted patch. Application is unverified.</p>
            <pre className="memory-content">{r.patch}</pre><button onClick={() => onActivity(r.event, { key: row.key, tab: 'Changes' })}>View in Activity</button>
          </section>)}
        </>}
        {loading && <p role="status">Loading selected evidence…</p>}
        {error && <p role="status" className="insight-note">{error}</p>}
      </> : <p className="insight-note">This file is no longer in the current discovery results.</p>}
    </div>
  </AppendixModal>
}
