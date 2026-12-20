import type { ContainerSecurity } from './passport-data'

export type Container = { id: string; name: string; image: string; state: string }
export type Inventory = { engine_id: string | null; observed_ms: number; containers: Container[] }
export type Agent = 'codex' | 'claude' | 'kimi'
export type Target = { agent: Agent; evidence: 'Entrypoint' | 'Process seen' }
export type Discovery = {
  id: string; checked_ms: number; outcome: 'confirmed' | 'hint' | 'unknown' | 'unsupported' | 'stopped'
  targets: Target[]; image_hint: Agent | null
}
export type DiscoveryState = Discovery | { outcome: 'pending' | 'unavailable'; id: string }
export type Sources = { logs: boolean; processes: boolean; metrics: boolean }
export function observationStatus(enabled: boolean, state: string | null | undefined, status?: string, sampled = false) {
  if (!enabled) return 'Disabled'
  if (state && ['exited', 'dead', 'created', 'removing'].includes(state.toLowerCase()))
    return sampled ? 'Stopped · historical' : 'Stopped'
  if (state === 'paused') return sampled ? 'Paused · historical' : 'Paused'
  if (state === 'restarting') return sampled ? 'Restarting · historical' : 'Restarting'
  return status ?? 'Awaiting sample'
}
export type Overview = ContainerSecurity & {
  created_at: string | null; started_at: string | null; finished_at: string | null; state: string | null
  restart_count: number | null; memory_limit: number | null; cpu_limit: number | null
  logging_driver: string | null
}
export type Mount = { key: string; kind: string | null; destination: string | null; writable: boolean | null; volume: string | null }
export type TankNetwork = { name: string; ipv4: string | null; ipv6: string | null }
export type Binding = { host: string | null; host_port: string | null; container_port: string; protocol: string }
export type Details = {
  id: string; checked_ms: number; overview: Overview; platform: string | null; working_dir: string | null
  pids_limit: number | null; cap_add: string[] | null; cap_drop: string[] | null; security_options: string[] | null
  env_names: string[] | null; env_count: number | null; mounts: Mount[] | null; mount_count: number | null
  networks: TankNetwork[] | null; network_count: number | null; bindings: Binding[] | null; binding_count: number | null
}
export type Metrics = {
  source_at: string | null; cpu_percent: number | null; memory: number | null; memory_limit: number | null
  rx: number | null; tx: number | null; block_read: number | null; block_write: number | null; pids: number | null
}
export type Process = { pid: number; parent: number | null; name: string; state: string | null; started: string | null; user?: string | null }
export type Log = { stream: string; source_at: string | null; text: string; truncated: boolean }
export type Source<T> = { status: 'available'; data: T } | { status: 'unavailable' | 'interrupted' }
export type Sample = {
  observed_ms: number; overview: Overview; metrics: Source<Metrics> | null
  processes: Source<Process[]> | null; logs: Source<{ records: Log[]; limited: boolean }> | null
}

export const agentNames: Record<Agent, string> = { codex: 'Codex CLI', claude: 'Claude Code', kimi: 'Kimi Code' }
export function targetsFor(discovery?: DiscoveryState): Target[] {
  return discovery?.outcome === 'confirmed' ? discovery.targets : []
}
export function destination(container: Container, discovery?: DiscoveryState): 'details' | 'passport' | 'picker' {
  if (container.state !== 'running' || !discovery || discovery.outcome !== 'confirmed') return 'details'
  return discovery.targets.length > 1 ? 'picker' : discovery.targets.length === 1 ? 'passport' : 'details'
}
export function age(at: number, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - at) / 1000))
  return seconds < 60 ? seconds + 's ago' : seconds < 3600 ? Math.floor(seconds / 60) + 'm ago' : new Date(at).toLocaleString()
}
export function bytes(value?: number | null) {
  if (value == null || !Number.isFinite(value) || value < 0) return 'Unavailable'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let i = 0
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++ }
  return value.toLocaleString(undefined, { maximumFractionDigits: 1 }) + ' ' + units[i]
}
export function withEngine(url: string, engine?: string | null) {
  if (!engine) return url
  return url + (url.includes('?') ? '&' : '?') + new URLSearchParams({ engine })
}
export async function tankRead<T>(url: string, signal?: AbortSignal): Promise<T> {
  const token = document.querySelector<HTMLMetaElement>('meta[name="scuba-session"]')?.content ?? ''
  const response = await fetch(url, { signal, cache: 'no-store', headers: { 'x-scuba-session': token } })
  if (!response.ok) throw new Error(response.status === 404 ? 'This container was removed.'
    : response.status === 409 ? 'The Docker engine changed. Refresh Tanks.'
    : response.status === 403 ? 'Docker access denied.' : 'Docker could not provide this information.')
  return response.json()
}
