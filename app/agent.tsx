import { useState } from 'react'
import type { Session } from './session'
import { ActivityTimeline } from './activity-timeline'

const date = (at?: number) => at === undefined ? 'Unavailable' : new Date(at).toLocaleString()

export function AgentActivity({ sessions, view, explore }: { sessions: Session[]; view: string; explore: string }) {
  const [selected, select] = useState('')
  const empty = <p>No agent activity is available. Session records are discovered automatically.</p>
  if (view === 'Sessions') return <section><h2>Sessions</h2>{sessions.length ? sessions.map(session =>
    <div key={session.id}><button aria-expanded={selected === session.id} onClick={() => select(selected === session.id ? '' : session.id)}>
      {session.id.slice(0, 8)} · {date(session.started)} · {session.events.length} retained records
    </button>{selected === session.id && <>
      {session.model && <p>Last recorded model · {session.model}</p>}
      {session.cwd && <p>Last recorded workspace · {session.cwd}</p>}
      <ActivityTimeline sessions={[session]}/></>}</div>) : empty}</section>
  if (view === 'Permissions') return <section><h2>Permissions</h2>
    {sessions.filter(session => session.approvalPolicy || session.sandbox || session.mode).map(session => <div key={session.id}>
      <p>Last recorded turn settings · Session {session.id.slice(0, 8)}</p>
      {session.mode && <p>Permission mode · {session.mode}</p>}
      {session.approvalPolicy && <p>Approval policy · {session.approvalPolicy}</p>}
      {session.sandbox && <p>Sandbox policy · {session.sandbox}</p>}
    </div>)}
    <p>Approval history is unavailable. Effective permissions may differ from recorded settings.</p>
  </section>
  if (view === 'Explore') {
    if (['Activity', 'Tool calls', 'Commands', 'Files'].includes(explore)) {
      const scope = explore === 'Tool calls' ? 'tools' : explore === 'Commands' ? 'commands' : explore === 'Files' ? 'files' : 'all'
      return <section><h2>{explore === 'Activity' ? 'Agent activity' : explore}</h2>
        {sessions.length ? <ActivityTimeline key={scope} sessions={sessions} scope={scope}/> : empty}</section>
    }
  }
  return null
}
