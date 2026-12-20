import { safeMemoryPath } from './session-memory-data.ts'
import { displayText, sensitiveInput } from './tool-record.ts'

const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {}
export const threadId = (v: unknown): string | undefined => typeof v === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) ? v.toLowerCase() : undefined
export type SkillActivation = { name: string; path: string; at: number; source: 'Codex selected skill instructions' }
export type Collaboration = {
  tool: string; status: string; sender: string; message?: string
  receivers: { id: string; status: string; result?: string }[]
}
export type ChildState = Collaboration['receivers'][number]
export function mergeChildState(prior: ChildState, next: ChildState, tool: string): ChildState {
  const terminal = ['completed', 'errored', 'shutdown', 'not_found'].includes(prior.status)
  const restarting = tool === 'resume_agent' || tool === 'send_input'
  const status = next.status === 'unknown' || next.status === 'pending_init' && prior.status !== 'unknown'
    || terminal && next.status === 'running' && !restarting ? prior.status : next.status
  return { ...prior, ...next, status, ...(next.result === undefined && prior.result !== undefined ? { result: prior.result } : {}) }
}

// Session views can supply records in either order. Fold snapshots in log order,
// retaining a completed result when later snapshots omit it.
export function collaborationChildren(events: { at: number; key: number; collaboration?: Collaboration }[]): ChildState[] {
  const ordered = events.filter(e => e.collaboration).sort((a, b) => a.at - b.at || a.key - b.key)
  const children = new Map<string, ChildState>()
  for (const { collaboration: c } of ordered) {
    if (!c) continue
    if (c.tool === 'spawn_agent') for (const r of c.receivers) if (!children.has(r.id)) children.set(r.id, { ...r })
    for (const r of c.receivers) {
      const prior = children.get(r.id)
      if (!prior) continue
      children.set(r.id, mergeChildState(prior, r, c.tool))
    }
  }
  return [...children.values()]
}
export function parentThread(payload: Record<string, unknown>): string | undefined {
  const spawn = obj(obj(obj(payload.source).subagent).thread_spawn)
  return threadId(payload.parent_thread_id) ?? threadId(spawn.parent_thread_id)
}
export function selectedSkills(payload: Record<string, unknown>, at: number): SkillActivation[] {
  if (payload.type !== 'message' || payload.role !== 'user') return []
  const metadata = obj(payload.internal_chat_message_metadata_passthrough)
  if (!Array.isArray(metadata.content_item_kinds) || !metadata.content_item_kinds.includes('skills.selected_skill_instructions')) return []
  if (!Array.isArray(payload.content)) return []
  const provenance = Array.isArray(metadata.content_item_metadata) ? metadata.content_item_metadata : []
  const kinds = metadata.content_item_kinds as unknown[]
  return payload.content.flatMap((part, index) => {
    if (kinds[index] !== 'skills.selected_skill_instructions' || obj(obj(provenance[index]).provenance).type !== 'skills') return []
    const text = obj(part).text
    if (typeof text !== 'string' || text.length > 100000) return []
    const match = /^<skill>\s*<name>([^<]{1,100})<\/name>\s*<path>([^<]{1,768})<\/path>[\s\S]*<\/skill>\s*$/.exec(text)
    const rawPath = match?.[2].trim()
    const path = rawPath && safeMemoryPath(rawPath.replaceAll('@', '_')) ? rawPath : undefined
    const name = match?.[1].trim()
    return path && path.endsWith('/SKILL.md') && name && /^[\p{L}\p{N}._ -]{1,100}$/u.test(name)
      ? [{ name, path, at, source: 'Codex selected skill instructions' as const }] : []
  })
}
const tools = new Set(['spawn_agent', 'send_input', 'resume_agent', 'wait', 'close_agent', 'send_message', 'followup_task', 'interrupt_agent', 'list_agents'])
export function collaborationItem(item: Record<string, unknown>, session: string): Collaboration | undefined {
  if (item.type !== 'CollabAgentToolCall' || typeof item.tool !== 'string' || !tools.has(item.tool)) return
  const sender = threadId(item.sender_thread_id)
  if (sender !== session.toLowerCase() || !['completed', 'failed', 'interrupted', 'in_progress'].includes(String(item.status))) return
  const states = obj(item.agents_states)
  const receivers = (Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : []).slice(0, 100).flatMap(raw => {
    const id = threadId(raw)
    if (!id) return []
    const state = states[id]
    const value = obj(state)
    const status = typeof state === 'string' ? state : Object.keys(value)[0] ?? 'unknown'
    const known = ['pending_init', 'running', 'completed', 'errored', 'shutdown', 'not_found'].includes(status) ? status : 'unknown'
    return [{ id, status: known, ...(known === 'completed' && typeof value.completed === 'string'
      ? { result: displayText(value.completed, 4000) } : {}) }]
  })
  const message = typeof item.prompt === 'string' && !sensitiveInput(item.prompt)
    ? displayText(item.prompt, 2000) : undefined
  return { tool: item.tool, status: String(item.status), sender, receivers, ...(message ? { message } : {}) }
}
