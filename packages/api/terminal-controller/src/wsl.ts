/** WSL workspace terminals: map the Workspace UNC bridge to a Windows wsl.exe shell. */
import type { SandboxExecutionPolicy } from '@deepseek-ai/dsh-sandbox'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { TerminalShell } from './types.ts'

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
 * WSL UNC bridge paths become their native Linux path; drive paths become
 * `/mnt/<drive>/...`; paths already in Linux spelling pass through.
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
 * Build the Bubblewrap runner prefix for an Agent terminal's WSL shell under
 * the Session's resolved file-effect policy. Paths in the policy are Host
 * UNC bridge paths and become the matching Linux paths before the wrapper is
 * handed to wsl.exe.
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

/**
 * Resolve the Windows WSL front end as the only user-terminal shell in a WSL workspace.
 * wsl.exe receives the Linux directory directly and starts the distribution's default shell.
 * @param subprocess - local Windows subprocess provider.
 * @param target - parsed WSL Workspace identity.
 * @param signal - resolution cancellation.
 * @returns one verified shell profile for the running distribution.
 */
export async function resolveWslShell(
  subprocess: SubprocessRuntime, target: WslTerminalTarget, signal: AbortSignal,
): Promise<TerminalShell> {
  const path = await subprocess.resolveExecutable('wsl.exe', undefined, signal)
  return {
    path,
    name: `WSL · ${target.distro}`,
    args: ['-d', target.distro, '--cd', target.linuxPath],
  }
}
