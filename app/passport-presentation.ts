const promptLabels: Record<string, string> = {
  'sandbox approval': 'Sandbox escalation',
  rules: 'Command rules',
  'skill approval': 'Skill scripts',
  'request permissions': 'Permission requests',
  'mcp elicitations': 'MCP input requests'
}

export function approvalPrompt(detail: string) {
  const match = /^(.*): (enabled|disabled)$/.exec(detail)
  if (!match || !Object.hasOwn(promptLabels, match[1])) return undefined
  return { label: promptLabels[match[1]], mayPrompt: match[2] === 'enabled' }
}

export function accessBoundaryNote(sandbox?: string, mounted?: boolean | null, writable?: boolean | null) {
  if (sandbox === 'workspace-write' && mounted === true && writable === false) {
    return 'Codex may allow workspace writes in its sandbox. Docker marks the /workspace mount read-only, which blocks ordinary writes to that mount.'
  }
  return 'Docker defines the container and its mounts. An agent sandbox may add restrictions to commands. Operating system file permissions also apply.'
}
