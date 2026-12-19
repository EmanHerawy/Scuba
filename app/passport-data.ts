export type ContainerSecurity = {
  runtime_user?: string | null; privileged?: boolean | null; readonly_root?: boolean | null
  no_new_privileges?: boolean | null; drop_all_capabilities?: boolean | null
  workspace_mounted?: boolean | null; workspace_writable?: boolean | null
  network_mode?: string | null
}

export type PassportResponse = {
  container?: ContainerSecurity
  configured_image: string | null
  agent: 'codex' | 'claude' | 'kimi' | null
  identity_source: string | null
  started_at: string | null
  session_status: 'loaded' | 'no_session' | 'unsupported' | 'not_running' | 'discovery_unavailable' | 'read_unavailable'
  session_count: number
  session_modified_ms: number | null
  session_during_run: boolean | null
  session_limited: boolean
  session_text: string | null
}

export type PassportMetadata = Omit<PassportResponse, 'session_text'> & { parseError?: boolean }

export async function fetchPassport(id: string, signal: AbortSignal): Promise<PassportResponse> {
  const token = document.querySelector<HTMLMetaElement>('meta[name="scuba-session"]')?.content ?? ''
  const response = await fetch('/api/passport/' + id + '/auto', {
    signal, headers: { 'x-scuba-session': token }
  })
  if (!response.ok) throw new Error('Docker could not provide passport data.')
  return response.json()
}
