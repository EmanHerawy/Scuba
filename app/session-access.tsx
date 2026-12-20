import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { accessEntries, entryStatus } from './access-records.ts'
import type { AccessEvent, FileEntry, NetworkEntry } from './access-records.ts'
import { fileTree, networkTree } from './access-tree.ts'
import type { AccessNode } from './access-tree.ts'
import { outcome } from './activity-filters.ts'
import { activityType } from './activity-presentation'
import type { AgentEvent } from './session'
type EventRef = { key: number; at: number }
import './session-access.css'

type Entry = FileEntry | NetworkEntry
type Column = 'files' | 'network'
type Panel = { column: Column; id: string }
const absoluteTime = (at: number) => new Date(at).toLocaleString()
function relative(at: number) {
  const s = Math.max(0, Math.floor((Date.now() - at) / 1000))
  return s < 60 ? s + 's' : s < 3600 ? Math.floor(s / 60) + 'm' : s < 86400 ? Math.floor(s / 3600) + 'h' : new Date(at).toLocaleDateString()
}
const action = (entry: Entry) => 'operation' in entry.target ? entry.target.operation : entry.target.action
const evidence = (entry: Entry) => 'evidence' in entry.target ? entry.target.evidence : 'Tool request'
const patchFor = (entry: Entry) => 'operation' in entry.target ? entry.target.proposedPatch : undefined
const searchable = (entry: Entry) => 'operation' in entry.target
  ? [entry.target.label, entry.target.path, entry.target.root, entry.target.scope].filter(Boolean).join(' ')
  : [entry.target.host, entry.target.path].filter(Boolean).join(' ')
function findNode<T>(nodes: AccessNode<T>[], id: string): AccessNode<T> | undefined {
  for (const node of nodes) {
    if (node.id === id) return node
    const nested = findNode(node.children, id)
    if (nested) return nested
  }
}

export function SessionAccess({ records, active, focusFiles, checkedAt, stale, limited, onActivity, onWebActivity, onSources, onViewTank }: {
  records: AccessEvent[]; active: boolean; focusFiles: number; checkedAt?: number; stale: boolean; limited: boolean
  onActivity: (ref: EventRef) => void; onWebActivity: () => void; onSources: () => void; onViewTank: () => void
}) {
  const entries = useMemo(() => accessEntries(records), [records])
  const files = useMemo(() => fileTree(entries.files), [entries])
  const network = useMemo(() => networkTree(entries.network), [entries])
  const [panel, setPanel] = useState<Panel | null>(null)
  const [patch, setPatch] = useState<string | null>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const origin = useRef<HTMLElement | null>(null)
  const fileTreeRef = useRef<HTMLDivElement>(null)
  const lastFocusRequest = useRef(0)
  const current = panel?.column === 'files' ? findNode(files, panel.id) : panel ? findNode(network, panel.id) : undefined
  const webRecords = records.some(event => activityType(event) === 'web')
  useLayoutEffect(() => {
    if (!active || !focusFiles || lastFocusRequest.current === focusFiles) return
    lastFocusRequest.current = focusFiles
    const first = fileTreeRef.current?.querySelector<HTMLElement>('[role=treeitem][tabindex="0"]')
      ?? fileTreeRef.current?.querySelector<HTMLElement>('h2')
    first?.focus({ preventScroll: true })
    fileTreeRef.current?.scrollIntoView({ block: 'nearest' })
  }, [active, focusFiles])
  useLayoutEffect(() => {
    if (panel && dialog.current && !dialog.current.open) {
      origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      dialog.current.showModal()
    }
  }, [panel])
  function close() {
    dialog.current?.close(); setPanel(null); setPatch(null)
    if (origin.current?.isConnected) origin.current.focus({ preventScroll: true })
    origin.current = null
  }
  function open(column: Column, id: string) { setPatch(null); setPanel({ column, id }) }
  function visit(event: AgentEvent) { close(); onActivity({ key: event.key, at: event.at }) }
  const history: Entry[] = current?.entries ?? []
  const file = panel?.column === 'files' ? history[0] as FileEntry | undefined : undefined
  const changes = file?.target.proposedPatch
  const first = history.at(-1)?.event.at, last = history[0]?.event.at
  const deleted = panel?.column === 'files' && history.filter(row => 'operation' in row.target
    && row.target.evidence === 'Tool request' && outcome(row.event) === 'success'
    && row.target.operation !== 'Read').at(0)?.target
  const deletion = deleted && 'operation' in deleted && deleted.operation === 'Delete'
  return <div className="access-page">
    <div className="access-columns">
      <div ref={fileTreeRef}><AccessColumn title="Files & Folders" column="files" entries={entries.files} build={fileTree}
        onOpen={id => open('files', id)} /></div>
      <AccessColumn title="Network" column="network" entries={entries.network} build={networkTree}
        onOpen={id => open('network', id)}
        emptyActions={<>{webRecords && <button onClick={onWebActivity}>Web activity</button>}
          <button onClick={onViewTank}>View Tank · Network</button></>}/>
    </div>
    <div className="access-footer"><span>{stale ? 'Last successful observation' : 'Selected session'} · {checkedAt ? relative(checkedAt) + ' ago' : 'Check unavailable'}
      {limited && ' · Retained records only'}</span><button onClick={onSources}>Data sources</button></div>
    <dialog ref={dialog} className="session-inspector access-inspector" onCancel={e => { e.preventDefault(); close() }}>
      {panel && <><div className="session-inspector-top"><h2>{current?.label ?? 'Interaction history'}</h2>
        <button onClick={close} autoFocus>Close</button></div>
        <div className="session-inspector-body">
          {!current ? <p className="session-empty">This interaction is no longer in the retained source.</p> : <>
            {file?.target.path && <code className="access-path">{file.target.path}</code>}
            {deletion && <p className="session-page-warning">Deletion reported in the last successful change record.</p>}
            <dl className="session-facts"><div><dt>First interaction</dt><dd>{first ? absoluteTime(first) : 'Unavailable'}</dd></div>
              <div><dt>Last interaction</dt><dd>{last ? absoluteTime(last) : 'Unavailable'}</dd></div></dl>
            <p className="session-note">Interactions in retained records. {panel.column === 'network'
              ? 'These are tool requests. HTTP method, status and duration are unavailable.'
              : 'Reported success does not establish the file’s current state.'}</p>
            <h3>{panel.column === 'files' ? 'Interaction history' : 'Request history'}</h3>
            <div className="access-history">{history.map((row, index) => <div className="access-history-row" key={row.event.key + ':' + index}>
              <div><strong>{action(row)}</strong><small>{evidence(row)} · {entryStatus(row.event)}</small>
                <time title={absoluteTime(row.event.at)}>{absoluteTime(row.event.at)}</time></div>
              <button onClick={() => visit(row.event)}>View in Activity</button>
              {patchFor(row) && <button onClick={() => setPatch(patchFor(row) ?? null)}>View changes</button>}
            </div>)}</div>
            {patch && <section className="access-patch"><h3>Proposed patch</h3><pre>{patch}</pre>
              <button onClick={() => setPatch(null)}>Hide changes</button></section>}
            {changes && !patch && <p className="session-note">A proposed patch is available in the history.</p>}
          </>}
        </div></>}
    </dialog>
  </div>
}

function AccessColumn<T extends Entry>({ title, column, entries, build, onOpen, emptyActions }: {
  title: string; column: Column; entries: T[]; build: (entries: T[]) => AccessNode<T>[]
  onOpen: (id: string) => void; emptyActions?: React.ReactNode
}) {
  const [query, setQuery] = useState('')
  const [filterOpen, setFilterOpen] = useState(false)
  const [act, setAct] = useState('all'), [result, setResult] = useState('all')
  const [scope, setScope] = useState('all'), [source, setSource] = useState('all')
  const initial = useMemo(() => build(entries), []) // initial expansion stays stable as records arrive
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(initial.filter(n => n.kind === 'group'
    && (n.id.startsWith('workspace:') || (!initial.some(x => x.id.startsWith('workspace:')) && n.id === 'Location unknown'))).map(n => n.id)))
  const [focused, setFocused] = useState('')
  const tree = useRef<HTMLDivElement>(null)
  const order = useRef(new Map<string, number>())
  const filtered = entries.filter(row => (!query.trim() || searchable(row).toLowerCase().includes(query.trim().toLowerCase()))
    && (act === 'all' || action(row) === act) && (result === 'all' || outcome(row.event) === result)
    && (source === 'all' || evidence(row) === source)
    && (scope === 'all' || ('scope' in row.target && row.target.scope === scope)))
  const nodes = build(filtered)
  function stable(items: AccessNode<T>[]): AccessNode<T>[] {
    for (const item of items) if (!order.current.has(item.id)) order.current.set(item.id, order.current.size)
    return [...items].sort((a, b) => order.current.get(a.id)! - order.current.get(b.id)!)
  }
  const roots = stable(nodes)
  const activeFilters = !!query || act !== 'all' || result !== 'all' || scope !== 'all' || source !== 'all'
  const actions = column === 'files' ? ['Read', 'Write', 'Edit', 'Create', 'Delete', 'Change'] : ['Fetch', 'Open', 'Find']
  function toggle(id: string, value?: boolean) {
    setExpanded(old => { const next = new Set(old); if (value ?? !old.has(id)) next.add(id); else next.delete(id); return next })
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>, item: AccessNode<T>) {
    if (event.target !== event.currentTarget) return
    const all = Array.from(tree.current?.querySelectorAll<HTMLElement>('[role=treeitem]') ?? [])
    const index = all.indexOf(event.currentTarget)
    let next: HTMLElement | null | undefined
    if (event.key === 'ArrowDown') next = all[index + 1]
    else if (event.key === 'ArrowUp') next = all[index - 1]
    else if (event.key === 'Home') next = all[0]
    else if (event.key === 'End') next = all.at(-1)
    else if (event.key === 'ArrowRight' && item.kind === 'group') {
      if (!expanded.has(item.id)) toggle(item.id, true); else next = all[index + 1]
    } else if (event.key === 'ArrowLeft') {
      if (item.kind === 'group' && expanded.has(item.id)) toggle(item.id, false)
      else next = event.currentTarget.parentElement?.closest<HTMLElement>('[role=treeitem]')
    } else if (event.key === 'Enter' || event.key === ' ') {
      if (item.kind === 'group') toggle(item.id); else onOpen(item.id)
    } else return
    event.preventDefault(); event.stopPropagation(); next?.focus()
  }
  function render(item: AccessNode<T>, first: boolean, depth: number): React.ReactNode {
    const last = item.entries[0]?.event.at, latest = item.entries[0]
    const open = expanded.has(item.id)
    return <div key={item.id} role="treeitem" aria-expanded={item.kind === 'group' ? open : undefined}
      tabIndex={focused ? focused === item.id ? 0 : -1 : first ? 0 : -1}
      onFocus={e => { if (e.target === e.currentTarget) setFocused(item.id) }}
      onKeyDown={e => keyDown(e, item)}
      onClick={e => { e.stopPropagation(); if (item.kind === 'group') toggle(item.id); else onOpen(item.id) }}>
      <div className="access-tree-row" style={{ paddingInlineStart: 8 + depth * 14 }}>
        <span className="access-tree-name"><i aria-hidden="true">{item.kind === 'group' ? open ? '▾' : '▸' : '·'}</i>{item.label}</span>
        <span>{latest && action(latest)}</span>
        {last != null && <time title={absoluteTime(last)} dateTime={new Date(last).toISOString()}>{relative(last)}</time>}
      </div>
      {item.kind === 'group' && open && <div role="group">{stable(item.children).map(child => render(child, false, depth + 1))}</div>}
    </div>
  }
  function reset() { setQuery(''); setAct('all'); setResult('all'); setScope('all'); setSource('all') }
  const distinct = column === 'files'
    ? new Set(entries.flatMap(row => 'path' in row.target && row.target.path ? [row.target.path] : [])).size
    : new Set(entries.map(row => 'host' in row.target ? row.target.host + (row.target.path ?? '') : '')).size
  const knownFiles = column !== 'files' || entries.every(row => 'path' in row.target && !!row.target.path)
  const unit = column === 'files' ? 'interactions' : 'target requests'
  return <section className="access-card">
    <header className="access-heading"><div><span className="passport-eyebrow">Session records</span><h2 tabIndex={-1}>{title}</h2></div>
      {!!entries.length && <p>{activeFilters ? 'Showing ' + filtered.length + ' of ' + entries.length + ' ' + unit
        : (knownFiles ? distinct + (column === 'files' ? ' files · ' : ' destinations · ') : '') + entries.length + ' ' + unit}</p>}</header>
    {!!entries.length && <div className="access-search"><label><span className="passport-sr">Search {column}</span>
      <input type="search" placeholder={column === 'files' ? 'Search files or folders' : 'Search destinations'} value={query}
        onChange={e => setQuery(e.target.value)}/></label>
      <button aria-expanded={filterOpen} onClick={() => setFilterOpen(!filterOpen)}>Filter{activeFilters ? ' · Active' : ''}</button></div>}
    {!!entries.length && filterOpen && <div className="access-filters">
      <label>Action<select value={act} onChange={e => setAct(e.target.value)}><option value="all">All actions</option>
        {actions.map(a => <option key={a}>{a}</option>)}</select></label>
      <label>Outcome<select value={result} onChange={e => setResult(e.target.value)}><option value="all">All outcomes</option>
        <option value="success">Success reported</option><option value="error">Error reported</option>
        <option value="result">Result recorded</option><option value="missing">No result recorded</option></select></label>
      {column === 'files' && <><label>Scope<select value={scope} onChange={e => setScope(e.target.value)}><option value="all">All scopes</option>
        {['Workspace', 'Outside workspace', 'Location unknown'].map(s => <option key={s}>{s}</option>)}</select></label>
        <label>Evidence<select value={source} onChange={e => setSource(e.target.value)}><option value="all">All evidence</option>
          {['Tool request', 'Shell hint', 'Code hint'].map(s => <option key={s}>{s}</option>)}</select></label></>}
    </div>}
    {activeFilters && <button className="access-clear" onClick={reset}>Clear filters</button>}
    {entries.length ? <>
      <div className="access-columns-label"><span>{column === 'files' ? 'Path' : 'Destination'}</span><span>Last action</span><span>When</span></div>
      <div className="access-tree" ref={tree} role="tree" aria-label={title}>
        {roots.map((item, index) => render(item, index === 0, 0))}
      </div>
      {!filtered.length && <p className="session-empty">No matches in this column.</p>}
    </> : <div className="access-empty"><strong>{column === 'files' ? 'No recorded interactions in this session' : 'Session destinations unavailable'}</strong>
      <p>{column === 'files' ? 'Only recognized file tool requests and hints appear here.' : 'No supported web request contains a linked destination. Container traffic cannot identify session destinations.'}</p>
      {emptyActions && <div className="session-section-actions">{emptyActions}</div>}</div>}
    <p className="access-source">Source · {column === 'files' ? 'Session tool records' : 'Linked web tool requests'}</p>
  </section>
}
