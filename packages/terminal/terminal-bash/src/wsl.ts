/** WSL path and confinement helpers for persistent bash terminal sessions. */
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'

/** Linux identity parsed from a WSL Workspace's Windows UNC bridge path. */
export interface WslTerminalTarget {
  readonly distro: string
  readonly linuxPath: string
}

/**
 * Recognize the two Windows UNC spellings that address a WSL distribution.
 * @param path - A Workspace or working-directory path.
 * @returns distribution and Linux path, or undefined for an ordinary Local path.
 */
export function parseWslWorkspacePath(path: string): WslTerminalTarget | undefined {
  const match = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.*)$/i.exec(path)
  if (match === null) return undefined
  const distro = match[1]
  const tail = match[2]
  if (distro === undefined || tail === undefined) return undefined
  return { distro, linuxPath: `/${tail.replaceAll('\\', '/')}` }
}

/**
 * Translate a Windows path into the Linux path a WSL process can open.
 * @param path - a path formed on the Windows Host.
 * @returns the equivalent path inside the distribution.
 */
export function windowsPathToWsl(path: string): string {
  const bridge = parseWslWorkspacePath(path)
  if (bridge !== undefined) return bridge.linuxPath
  const drive = /^([A-Za-z]):[\\/](.*)$/su.exec(path)
  if (drive !== null) return `/mnt/${(drive[1] as string).toLowerCase()}/${(drive[2] as string).replaceAll('\\', '/')}`
  return path
}

/**
 * Build the Bubblewrap prefix for a WSL persistent bash shell under the
 * Session's file-effect policy, with its Host paths translated to Linux.
 * @param policy - Session file-effect policy.
 * @returns the runner prefix including its trailing `--`, or undefined for danger-full-access.
 */
export function wslBwrapArgs(policy: SandboxExecutionPolicy): string[] | undefined {
  if (policy.mode === 'danger-full-access') return undefined
  const args = ['/usr/bin/bwrap', '--ro-bind', '/', '/', '--dev', '/dev', '--unshare-pid', '--proc', '/proc', '--die-with-parent']
  if (policy.mode === 'workspace-write') {
    args.push('--tmpfs', '/tmp')
    const roots = new Set([policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])].map(windowsPathToWsl))
    for (const root of roots) args.push('--bind', root, root)
  }
  return args
}
