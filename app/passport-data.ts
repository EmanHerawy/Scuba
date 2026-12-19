export type ContainerSecurity = {
  runtime_user?: string | null; privileged?: boolean | null; readonly_root?: boolean | null
  no_new_privileges?: boolean | null; drop_all_capabilities?: boolean | null
  workspace_mounted?: boolean | null; workspace_writable?: boolean | null
  network_mode?: string | null
}

export type SessionFile = {
  key: string; session_id: string | null; modified_ms: number; during_run: boolean
}

export type PassportResponse = {
  container?: ContainerSecurity
  configured_image: string | null
  agent: 'codex' | 'claude' | 'kimi' | null
  identity_source: string | null
  started_at: string | null
  session_status: 'loaded' | 'no_session' | 'unsupported' | 'not_running' | 'discovery_unavailable' | 'read_unavailable' | 'selection_missing'
  session_count: number
  session_files: SessionFile[]
  session_key: string | null
  session_modified_ms: number | null
  session_during_run: boolean | null
  session_limited: boolean
  session_text: string | null
}

export type PassportMetadata = Omit<PassportResponse, 'session_text'> & { parseError?: boolean }

export async function fetchPassport(
  id: string, signal: AbortSignal, etag?: string | null, selection?: string | null
): Promise<{ data: PassportResponse | null; etag: string | null }> {
  const token = document.querySelector<HTMLMetaElement>('meta[name="scuba-session"]')?.content ?? ''
  const query = selection ? '?' + new URLSearchParams({ selection }) : ''
  const response = await fetch('/api/passport/' + id + '/auto' + query, {
    signal, cache: 'no-store',
    headers: { 'x-scuba-session': token, ...(etag ? { 'If-None-Match': etag } : {}) }
  })
  if (response.status === 304) return { data: null, etag: response.headers.get('etag') ?? etag ?? null }
  if (!response.ok) throw new Error('Docker could not provide passport data.')
  return { data: await response.json(), etag: response.headers.get('etag') }
}
