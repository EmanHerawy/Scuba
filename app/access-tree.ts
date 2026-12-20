import type { FileEntry, NetworkEntry } from './access-records.ts'

export type AccessNode<T> = { id: string; label: string; kind: 'group' | 'leaf'; entries: T[]; children: AccessNode<T>[] }
const node = <T>(id: string, label: string, kind: AccessNode<T>['kind']): AccessNode<T> =>
  ({ id, label, kind, entries: [], children: [] })

function child<T>(parent: AccessNode<T>, id: string, label: string, kind: AccessNode<T>['kind']) {
  let item = parent.children.find(item => item.id === id)
  if (!item) { item = node<T>(id, label, kind); parent.children.push(item) }
  return item
}
function sort<T extends { event: { at: number; key: number } }>(nodes: AccessNode<T>[]) {
  for (const item of nodes) {
    item.entries.sort((a, b) => b.event.at - a.event.at || b.event.key - a.event.key)
    sort(item.children)
  }
  nodes.sort((a, b) => (b.entries[0]?.event.at ?? 0) - (a.entries[0]?.event.at ?? 0) || a.id.localeCompare(b.id))
}

export function fileTree(entries: FileEntry[]): AccessNode<FileEntry>[] {
  const top = node<FileEntry>('files', 'Files', 'group')
  for (const entry of entries) {
    const t = entry.target
    const rootId = t.scope === 'Workspace' ? 'workspace:' + t.root : t.scope
    const root = child(top, rootId, t.scope === 'Workspace' ? t.root ?? 'Workspace' : t.scope, 'group')
    root.entries.push(entry)
    const parts = t.path ? (t.scope === 'Workspace' && t.root
      ? t.path.slice(t.root === '/' ? 1 : t.root.length + 1) : t.path.slice(1)).split('/').filter(Boolean) : []
    let parent = root, prefix = rootId
    for (const part of parts.slice(0, -1)) {
      prefix += '/' + part
      parent = child(parent, prefix, part, 'group'); parent.entries.push(entry)
    }
    const leaf = child(parent, prefix + ':file:' + t.id, t.label, 'leaf')
    leaf.entries.push(entry)
  }
  sort(top.children)
  return top.children
}

export function networkTree(entries: NetworkEntry[]): AccessNode<NetworkEntry>[] {
  const top = node<NetworkEntry>('network', 'Web activity', 'group')
  const hosts = new Map<string, NetworkEntry[]>()
  for (const entry of entries) {
    const t = entry.target
    if (t.query || t.reference) {
      const group = child(top, t.query ? 'search:' : 'reference:', t.query ? 'Web searches' : 'Web references', 'group')
      group.entries.push(entry)
      const label = t.query ?? ('Reference ' + t.reference)
      const leaf = child(group, group.id + ':' + t.action + ':' + label, label, 'leaf')
      leaf.entries.push(entry)
    } else if (t.host) hosts.set(t.host, [...(hosts.get(t.host) ?? []), entry])
  }
  for (const [host, rows] of hosts) {
    const hasPaths = rows.some(row => !!row.target.path)
    const root = child(top, 'host:' + host, host, hasPaths ? 'group' : 'leaf')
    root.entries.push(...rows)
    if (hasPaths) for (const entry of rows) {
      const path = entry.target.path
      const leaf = child(root, root.id + ':path:' + (path ?? ''), path ?? 'Host requests', 'leaf')
      leaf.entries.push(entry)
    }
  }
  sort(top.children)
  return top.children
}
