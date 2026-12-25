/** WSL path, host, output, and directory helpers for the worktree service. */
import { mkdir, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** Linux identity parsed from a WSL Workspace's Windows UNC bridge path. */
export interface WslWorkspacePath {
  readonly distro: string
  readonly linuxPath: string
}

const PATH_ENV = new Set(['GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_INDEX_FILE'])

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
 * Spell a Linux path printed by git as the equivalent Windows UNC bridge path.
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

/**
 * Translate a path-valued environment entry for a WSL git child.
 * @param key - environment variable name.
 * @param value - value already set by the worktree command runner.
 * @returns the WSL path for git object/index environment entries, otherwise the value unchanged.
 */
export function wslEnvironmentValue(key: string, value: string): string {
  return PATH_ENV.has(key) ? windowsPathToWsl(value) : value
}

/**
 * Convert absolute Linux paths in one git output field to UNC paths.
 * Only a field that is itself a path or the `worktree <path>` field of a
 * `git worktree list --porcelain` entry is changed; ref names, object ids,
 * and other field text are untouched.
 * @param field - one line or NUL-delimited git output field.
 * @param distro - distribution named by the Session's UNC bridge.
 * @returns the field with path values in the Host's UNC spelling.
 */
export function wslOutputField(field: string, distro: string): string {
  if (field.startsWith('/')) return wslPathToUnc(distro, field)
  if (field.startsWith('worktree /')) return `worktree ${wslPathToUnc(distro, field.slice('worktree '.length))}`
  return field
}

/**
 * Convert absolute Linux path lines in bounded git stdout to UNC paths.
 * @param text - stdout of a git command run in WSL.
 * @param distro - distribution named by the Session's UNC bridge.
 * @returns stdout with path lines translated for the worktree service.
 */
export function wslStdout(text: string, distro: string): string {
  return text.split('\n').map(line => {
    const carriageReturn = line.endsWith('\r') ? '\r' : ''
    const body = carriageReturn === '' ? line : line.slice(0, -1)
    return wslOutputField(body, distro) + carriageReturn
  }).join('\n')
}

/**
 * Whether an execution host is the WSL distribution named by a directory's UNC bridge.
 * @param hostId - execution-host identity from the working-directory selection.
 * @param directory - directory the Session would work in.
 * @returns true for the same distribution's `wsl:<encoded-distro>` host.
 */
export function isWslHostForDirectory(hostId: string, directory: string): boolean {
  const target = parseWslWorkspacePath(directory)
  if (target === undefined || !hostId.startsWith('wsl:')) return false
  try {
    return decodeURIComponent(hostId.slice(4)) === target.distro
  } catch {
    return false
  }
}

/**
 * Allocate a WSL worktree pool and its new checkout directory through the UNC bridge.
 * The same exclusive directory creation the local Node helper performs applies to
 * the shared filesystem; the new pool receives its self-ignoring `.gitignore`.
 * @param poolPath - UNC path of the Worktree pool.
 * @param destination - UNC path of the checkout to create.
 * @returns once both directories exist; an existing destination rejects.
 */
export async function prepareWslDirectory(poolPath: string, destination: string): Promise<void> {
  await mkdir(dirname(poolPath), { recursive: true })
  let created = false
  try {
    await mkdir(poolPath)
    created = true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' || !(await stat(poolPath)).isDirectory()) throw error
  }
  if (created) await writeFile(join(poolPath, '.gitignore'), '*\n', { flag: 'wx' })
  await mkdir(dirname(destination), { recursive: true })
  await mkdir(destination)
}
