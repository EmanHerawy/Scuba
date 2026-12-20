import type { ActivityType } from './activity-presentation'

export function ActivityIcon({ type }: { type: ActivityType }) {
  const paths: Record<ActivityType, React.ReactNode> = {
    read: <><path d="M5 3h9l5 5v12H5z"/><path d="M14 3v5h5M8 12h8M8 15h6"/></>,
    change: <><path d="M4 20h16M6 16l1-4L16 3l4 4-9 9zM14 5l4 4"/></>,
    command: <><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m7 9 3 3-3 3M12 15h5"/></>,
    mcp: <><path d="M7 8h10a4 4 0 0 1 4 4v4a2 2 0 0 1-4 0v-2M7 8a4 4 0 0 0-4 4v4a2 2 0 0 0 4 0v-2M7 14v3a2 2 0 0 0 4 0v-3m0 3a2 2 0 0 0 4 0v-3M8 8V6a4 4 0 0 1 8 0v2"/></>,
    discovery: <><circle cx="10" cy="10" r="6"/><path d="m14.5 14.5 6 6M7 10h6M10 7v6"/></>,
    subagent: <><rect x="9" y="3" width="6" height="5" rx="1"/><path d="M12 8v4M5 15v-3h14v3"/><rect x="2" y="15" width="6" height="6" rx="1"/><rect x="16" y="15" width="6" height="6" rx="1"/></>,
    web: <><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c4 4 4 14 0 18M12 3c-4 4-4 14 0 18"/></>,
    tool: <><path d="m4 8 4-4 4 4-4 4zM12 16l4-4 4 4-4 4zM10 10l4 4M16 4l4 4-4 4-4-4zM4 16l4-4 4 4-4 4z"/></>,
    user: <><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></>,
    assistant: <><path d="M5 5h14v11h-8l-5 4v-4H5zM8 9h8M8 12h5"/></>
  }
  return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.65"
    strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{paths[type]}</svg>
}
