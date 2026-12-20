export const sessionTabs = ['Overview', 'Aquarium', 'Activity', 'Access'] as const
export type SessionTab = typeof sessionTabs[number]
