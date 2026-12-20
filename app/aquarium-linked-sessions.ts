import { useCallback, useEffect, useRef, useState } from 'react'
import type { Session } from './session'
import type { SessionFile } from './passport-data'
import { linkedCandidates } from './aquarium-collaboration'

export type RelatedSessionLoader = (key: string, signal: AbortSignal) => Promise<Session | undefined>

export function useLinkedSessions(session: Session | undefined, files: SessionFile[], load: RelatedSessionLoader | undefined,
  visible: boolean, watching: boolean) {
  const [linked, setLinked] = useState<Map<string, Session>>(new Map())
  const [loading, setLoading] = useState(false)
  const [revision, setRevision] = useState(0)
  const lastRefresh = useRef(0)
  const refresh = useCallback(() => setRevision(n => n + 1), [])
  const fileKey = JSON.stringify(files.map(f => [f.session_id, f.key]))
  const references = session ? JSON.stringify(linkedCandidates(session, new Map())) : ''
  const sessionId = session?.id
  useEffect(() => {
    const requested = revision !== lastRefresh.current
    if (!session || !visible || !load || (!watching && !requested)) { setLoading(false); return }
    lastRefresh.current = revision
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    const catalog = new Map<string, SessionFile>()
    for (const f of [...files].sort((a, b) => a.modified_ms - b.modified_ms))
      if (f.session_id) catalog.set(f.session_id.toLowerCase(), f)
    async function check() {
      setLoading(true)
      const found = new Map<string, Session>()
      const attempted = new Set<string>()
      try {
        for (let round = 0; round < 3 && attempted.size < 12; round++) {
          const candidates = linkedCandidates(session!, found)
            .filter(c => !attempted.has(c.id + ':' + c.parent) && catalog.has(c.id))
            .slice(0, 12 - attempted.size)
          if (!candidates.length) break
          for (let i = 0; i < candidates.length; i += 3) {
            const batch = candidates.slice(i, i + 3)
            batch.forEach(c => attempted.add(c.id + ':' + c.parent))
            await Promise.all(batch.map(async c => {
              try {
                const child = await load!(catalog.get(c.id)!.key, controller.signal)
                if (child?.id.toLowerCase() === c.id && child.parentThreadId === c.parent) found.set(c.id, child)
              } catch { /* Missing sources remain unavailable. */ }
            }))
            if (controller.signal.aborted) return
          }
        }
        if (!controller.signal.aborted) setLinked(found)
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
          if (watching) timer = setTimeout(() => void check(), 15000)
        }
      }
    }
    void check()
    return () => { controller.abort(); clearTimeout(timer) }
    // Stable source identities keep live updates from interrupting in-flight reads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, fileKey, references, load, visible, watching, revision])
  return { linked, loading, refresh }
}
