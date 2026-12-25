/** Path translation for Git snapshots of WSL Workspaces addressed through the Windows UNC bridge. */

/** Linux identity parsed from a WSL Workspace's UNC bridge path. */
export interface WslWorkspacePath {
  readonly distro: string
  readonly linuxPath: string
}

/**
 * Recognize the two Windows UNC spellings that address a WSL distribution.
 * @param path - A Workspace or subdirectory path.
 * @returns distribution and Linux path, or undefined for an ordinary Local path.
 */
export function parseWslWorkspacePath(path: string): WslWorkspacePath | undefined {
  const match = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.*)$/i.exec(path)
  if (match === null) return undefined
  const distro = match[1]
  const tail = match[2]
  if (distro === undefined || tail === undefined) return undefined
  return { distro, linuxPath: `/${tail.replaceAll('\\', '/')}` }
}

/**
 * Spell a Linux path from git as the equivalent Windows UNC bridge path.
 * @param distro - distribution named by the UNC bridge.
 * @param linuxPath - absolute Linux path printed by git.
 * @returns UNC path in the same bridge spelling as the Workspace.
 */
export function wslPathToUnc(distro: string, linuxPath: string): string {
  return `\\\\wsl.localhost\\${distro}\\${linuxPath.replace(/^\/+/, '').replaceAll('/', '\\')}`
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
