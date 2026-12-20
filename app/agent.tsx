import type { Session } from './session'
import { useState } from 'react'
import { ActivityTimeline } from './activity-timeline'
import { shortSessionId } from './session-groups'

export function AgentActivity({ session, view, explore }: { session?: Session; view: string; explore: string }) {
  const [full, setFull] = useState(false)
  const empty = <p>No agent activity is available. Session records are discovered automatically.</p>
  if (view === 'Permissions') return <section><h2>Permissions</h2>
    {session && (session.approvalPolicy || session.sandbox || session.mode) && <div>
      <p>Last recorded turn settings · Session {shortSessionId(session.id)}</p>
      {session.mode && <p>Permission mode · {session.mode}</p>}
      {session.approvalPolicy && <p>Approval policy · {session.approvalPolicy}</p>}
      {session.sandbox && <p>Sandbox policy · {session.sandbox}</p>}
    </div>}
    <p>Approval history is unavailable. Effective permissions may differ from recorded settings.</p>
  </section>
  if (view === 'Explore') {
    if (['Activity', 'Tool calls', 'Commands', 'Files'].includes(explore)) {
      const scope = explore === 'Tool calls' ? 'tools' : explore === 'Commands' ? 'commands' : explore === 'Files' ? 'files' : 'all'
      return <section><h2>{explore === 'Activity' ? 'Agent activity' : explore}</h2>
        {session && explore === 'Activity' && <button onClick={() => setFull(value => !value)}>
          {full ? 'Show activity summary' : 'Full timeline'}</button>}
        {session ? <ActivityTimeline key={session.id + scope + full} session={session} scope={scope}
          variant={explore === 'Activity' && !full ? 'overview' : 'full'}/> : empty}</section>
    }
  }
  return null
}
