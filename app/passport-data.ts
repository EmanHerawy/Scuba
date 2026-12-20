import type { ApprovalCapture } from './approval-capture.ts'
export type Harness = 'codex' | 'claude' | 'kimi'
export type Candidate = { agent: Harness; user: string | null; evidence: string }
export type Discovery = { candidates: Candidate[]; hint: Harness | null; checked: boolean }
export const harnessName = (agent?: Harness | null) =>
  agent === 'codex' ? 'Codex CLI' : agent === 'claude' ? 'Claude Code' : agent === 'kimi' ? 'Kimi Code' : 'Unknown agent'

export type ContainerSecurity = {
  runtime_user?: string | null; privileged?: boolean | null; readonly_root?: boolean | null
  no_new_privileges?: boolean | null; drop_all_capabilities?: boolean | null
  workspace_mounted?: boolean | null; workspace_writable?: boolean | null
  network_mode?: string | null; state?: string | null; started_at?: string | null
  memory_limit?: number | null; cpu_limit?: number | null; networks?: string[] | null
  mounts?: { kind: string | null; destination?: string | null; writable: boolean | null }[] | null
}

export type SessionFile = {
  key: string; session_id: string | null; modified_ms: number; during_run: boolean
  title?: string | null; workspace?: string | null; metadata_checked?: boolean
}
export type Profile = { user: string | null; home: string | null; config_home: string | null; verified: boolean }
export type SettingItem = {
  name: string; kind: string; description: string | null; source: string; field: string; state: string
}
export type SettingSection = {
  key: string; label: string; status: string; value: string | null; source: string; field: string
  note: string | null; items: SettingItem[]; checked_at?: number
}
export type PassportResponse = {
  container?: ContainerSecurity
  configured_image: string | null; agent: Harness | null; identity_source: string | null
  profile?: Profile | null; profile_options?: string[]; settings?: SettingSection[]; settings_checked?: boolean
  started_at: string | null
  session_status: 'loaded' | 'catalog' | 'no_session' | 'unsupported' | 'not_running' | 'discovery_unavailable' | 'read_unavailable' | 'selection_missing' | 'selection_required'
  session_count: number; session_files: SessionFile[]
  session_key: string | null; session_modified_ms: number | null; session_during_run: boolean | null
  session_limited: boolean; session_text: string | null
  approval_records?: ApprovalCapture[]
  approval_capture_status?: 'complete' | 'partial' | 'not_recorded' | 'unavailable' | null
}
export type PassportMetadata = Omit<PassportResponse, 'session_text'> & { parseError?: boolean }

// The resolved account name can differ from the Docker profile option (for
// example, UID 1000 can resolve to account "node").
export function selectedProfileKey(choice: string | null, options?: string[]): string | undefined {
  if (!options?.length) return undefined
  if (choice) return options.includes(choice) ? choice : undefined
  return options.length === 1 ? options[0] : undefined
}

export async function fetchPassport(
  id: string, signal: AbortSignal, etag?: string | null, selection?: string | null,
  agent?: Harness, engine?: string | null, profile?: string | null, catalog = false
): Promise<{ data: PassportResponse | null; etag: string | null }> {
  const token = document.querySelector<HTMLMetaElement>('meta[name="scuba-session"]')?.content ?? ''
  const params = new URLSearchParams()
  if (selection) params.set('selection', selection)
  if (agent) params.set('agent', agent)
  if (engine) params.set('engine', engine)
  if (profile) params.set('profile', profile)
  if (catalog) params.set('catalog', 'true')
  else params.set('settings', 'false')
  const query = params.toString()
  const response = await fetch('/api/passport/' + id + '/auto' + (query ? '?' + query : ''), {
    signal, cache: 'no-store',
    headers: { 'x-scuba-session': token, ...(etag ? { 'If-None-Match': etag } : {}) }
  })
  if (response.status === 304) return { data: null, etag: response.headers.get('etag') ?? etag ?? null }
  if (!response.ok) throw new Error('Docker could not provide passport data.')
  return { data: await response.json(), etag: response.headers.get('etag') }
}
