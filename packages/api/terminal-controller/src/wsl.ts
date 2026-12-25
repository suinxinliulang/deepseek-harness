/** WSL workspace terminals: map the Workspace UNC bridge to a Windows wsl.exe shell. */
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
