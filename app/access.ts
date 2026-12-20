export type SensitiveReason = 'environment' | 'credential-directory' | 'credential-config' | 'ssh-key' | 'key-extension'
export type FileAccess = {
  operation: 'Read' | 'Edit' | 'Change'; target: string; sensitive: boolean; inferred?: boolean; reportedChange?: boolean; sensitivityReason?: SensitiveReason
  folder?: { path: string; scope: 'primary' | 'outside' }
}

const sensitivePath = /(?:^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.gnupg|\.netrc|\.npmrc|credentials?(?:\.[^\\/]*)?|auth\.json|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|[^\\/]*\.(?:pem|key|p12|pfx))(?=$|[\\/])/i
export const sensitiveReasonLabels: Record<SensitiveReason, string> = {
  environment: 'Environment file name',
  'credential-directory': 'Credential directory name',
  'credential-config': 'Credential configuration name',
  'ssh-key': 'SSH key name',
  'key-extension': 'Key or certificate extension'
}
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

function sensitivityReason(path: string): SensitiveReason | undefined {
  const match = sensitivePath.exec(path)
  if (!match) return undefined
  const name = match[0].replace(/^[\\/]/, '').toLowerCase()
  if (name === '.env' || name.startsWith('.env.')) return 'environment'
  if (['.ssh', '.aws', '.gnupg'].includes(name)) return 'credential-directory'
  if (/^id_(rsa|ed25519|ecdsa)(\.pub)?$/.test(name)) return 'ssh-key'
  if (/\.(pem|key|p12|pfx)$/.test(name)) return 'key-extension'
  return 'credential-config'
}

// Group paths lexically while the request still has its original target.
// Unknown or sensitive locations never become folder labels.
function absolutePath(path: string): string | undefined {
  if (!path.startsWith('/') || /[\\\u0000-\u001f]/.test(path)) return undefined
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return '/' + parts.join('/')
}

function folderFor(path: string, cwd?: string): FileAccess['folder'] {
  const root = cwd && absolutePath(cwd)
  if (!root || !path || path.includes('\\')) return undefined
  const full = absolutePath(path.startsWith('/') ? path : root + '/' + path)
  if (!full) return undefined
  const folder = full.slice(0, full.lastIndexOf('/')) || '/'
  if (sensitivePath.test(full) || /(?:^|\/)(?:\.[^/]+|[^/]{65,})(?:\/|$)/.test(folder)
    || !/^[\p{L}\p{N}._ /-]+$/u.test(folder)) return undefined
  const primary = folder === root || folder.startsWith(root === '/' ? '/' : root + '/')
  return { path: folder, scope: primary ? 'primary' : 'outside' }
}

function target(path: string, operation: FileAccess['operation'], cwd?: string): FileAccess {
  const reason = sensitivityReason(path)
  const sensitive = !!reason
  const name = path.split(/[\\/]/).at(-1) ?? ''
  const folder = !sensitive ? folderFor(path, cwd) : undefined
  return {
    operation, sensitive,
    target: sensitive ? 'Path hidden' : /^[\p{L}\p{N}._ -]{1,80}$/u.test(name) ? name : 'Workspace file',
    ...(reason ? { sensitivityReason: reason } : {}),
    ...(folder ? { folder } : {}),
  }
}

// Only explicit file tools, patch headers, and simple single-file read commands
// are classified. Arbitrary shell commands do not establish file access.
export function fileAccess(name: string, input: unknown, cwd?: string): FileAccess[] {
  let data = object(input)
  if (typeof input === 'string') {
    try { data = object(JSON.parse(input)) } catch { /* patch text */ }
  }
  const tool = name.toLowerCase()
  // Code-mode tool calls can contain a literal shell request. This is evidence
  // of submitted code only, so keep the classification explicitly inferred.
  if (tool === 'exec' && typeof input === 'string') {
    const matches = [...input.matchAll(/tools\.exec_command\(\s*\{\s*cmd\s*:\s*("(?:\\.|[^"\\])*"|'[^'\\]*'|`[^`\\$]*`)/g)]
    if (matches.length === 1) {
      try {
        const literal = matches[0][1]
        const cmd: unknown = literal.startsWith('"') ? JSON.parse(literal) : literal.slice(1, -1)
        return fileAccess('exec_command', { cmd }, cwd).map(item => ({ ...item, inferred: true }))
      } catch { return [] }
    }
  }
  const path = [data.file_path, data.filePath, data.path, data.notebook_path].find(value => typeof value === 'string')
  if (typeof path === 'string') {
    if (['read', 'read_file', 'view_file'].includes(tool)) return [target(path, 'Read', cwd)]
    if (['edit', 'multiedit', 'notebookedit'].includes(tool)) return [target(path, 'Edit', cwd)]
    if (['write', 'create_file', 'delete_file'].includes(tool)) return [target(path, 'Change', cwd)]
  }
  if (tool === 'apply_patch' && typeof input === 'string') {
    return [...input.matchAll(/^\*\*\* (Update|Add|Delete) File: (.+)$/gm)].slice(0, 10)
      .map(match => target(match[2], match[1] === 'Update' ? 'Edit' : 'Change', cwd))
  }
  if (['exec_command', 'shell', 'shell_command', 'bash'].includes(tool)) {
    const command = [data.cmd, data.command].find(value => typeof value === 'string')
    if (typeof command === 'string') {
      const match = /^(?:cat|head|tail)\s+(?:--\s+)?["']?([^\s"';&|<>]+)["']?(?:\s+(?:[12]?>\s*\/dev\/null|[12]>&[12]))*\s*$/.exec(command.trim())
      if (match) return [target(match[1], 'Read', cwd)]
    }
  }
  return []
}
