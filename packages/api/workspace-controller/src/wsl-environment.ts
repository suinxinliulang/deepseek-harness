/**
 * Host-side discovery of running WSL distributions, the remembered environment
 * selection, and the Linux-directory browsing helpers used by the WSL
 * workspace picker.
 *
 * DSH's workspace registry remains path-based. A WSL workspace is registered
 * through the Windows filesystem's `\\wsl.localhost\<distro>\...` view so the
 * shipped file tree, search, diff, and session-cwd validation keep working,
 * while model tools execute through the matching `wsl:<distro>` execution
 * host. The UNC spelling is a storage and bridge detail; the picker and UI
 * expose the native Linux path.
 */

import { execFile } from 'node:child_process'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type {
  WslDirectoryListing, WslEnvironmentOption, WslEnvironmentState, WslLegacySession,
} from './types.ts'

const LOCAL_ENVIRONMENT: WslEnvironmentOption = { id: 'local', kind: 'local', label: '本机' }
const WSL_EXECUTABLE = 'wsl.exe'
const WSL_COMMAND_TIMEOUT_MS = 15_000
const WSL_STATE_FILE = 'wsl-workspace-environment.json'

interface ProcessOutput {
  readonly stdout: Buffer
  readonly stderr: Buffer
}

/** Absolute profile directory that owns the remembered environment preference. */
function profileDirectory(): string {
  const profile = process.env.DSH_PROFILE_DIR
  if (profile !== undefined && profile !== '') return profile
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, 'profiles', process.env.DSH_PROFILE ?? 'desktop')
}

/** Path of the durable environment preference. */
function preferencePath(): string {
  return join(profileDirectory(), WSL_STATE_FILE)
}

/** Run `wsl.exe` without a shell and with a bounded wait and output buffer. */
function runFile(args: readonly string[], timeoutMs = WSL_COMMAND_TIMEOUT_MS): Promise<ProcessOutput> {
  return new Promise((resolve, reject) => {
    execFile(
      WSL_EXECUTABLE,
      [...args],
      { encoding: 'buffer', windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = stderr.toString('utf16le').replace(/\0/g, '').trim() || error.message
          reject(new Error(detail, { cause: error }))
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })
}

/**
 * Enumerate distributions that are running right now. Any missing WSL
 * installation or failed probe is treated as "no WSL options" rather than a
 * broken Local environment.
 * @returns distribution names in the order reported by WSL.
 */
export async function listRunningWslDistros(): Promise<string[]> {
  if (process.platform !== 'win32') return []
  try {
    const { stdout } = await runFile(['--list', '--running', '--quiet'], 5_000)
    const text = stdout.toString('utf16le').replace(/^\uFEFF/, '').replace(/\0/g, '')
    return [...new Set(text.split(/\r?\n/).map(line => line.trim()).filter(line => line !== ''))]
  } catch {
    return []
  }
}

/**
 * Stable environment id and execution-host handle for one distribution.
 * @param distro - WSL distribution name.
 * @returns `wsl:<encoded name>`.
 */
export function wslEnvironmentId(distro: string): string {
  return `wsl:${encodeURIComponent(distro)}`
}

/** Read the remembered environment id, defaulting to Local. */
async function readPreferredId(): Promise<string> {
  try {
    const raw = JSON.parse(await readFile(preferencePath(), 'utf8')) as unknown
    if (raw !== null && typeof raw === 'object' && 'preferredId' in raw) {
      const preferred = (raw as { preferredId?: unknown }).preferredId
      if (typeof preferred === 'string' && preferred !== '') return preferred
    }
  } catch {
    // A missing or unreadable preference file means the fresh-install default.
  }
  return LOCAL_ENVIRONMENT.id
}

/** Persist one selected environment id. */
async function writePreferredId(preferredId: string): Promise<void> {
  const path = preferencePath()
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify({ preferredId }, null, 2)}\n`, 'utf8')
}

/**
 * Current environment state. Only running distributions are listed. If the
 * remembered WSL environment is not running, the effective environment is
 * Local while the preference is kept for a later restart of that distribution.
 * @returns effective and remembered environment state.
 */
export async function readWslEnvironmentState(): Promise<WslEnvironmentState> {
  const distros = await listRunningWslDistros()
  const environments: WslEnvironmentOption[] = [
    LOCAL_ENVIRONMENT,
    ...distros.map(distro => ({
      id: wslEnvironmentId(distro),
      kind: 'wsl' as const,
      label: `WSL · ${distro}`,
      distro,
    })),
  ]
  const preferredId = await readPreferredId()
  const activeId = environments.some(environment => environment.id === preferredId)
    ? preferredId
    : LOCAL_ENVIRONMENT.id
  const legacySessions = await legacyWslSessions(distros)
  return {
    activeId,
    preferredId,
    environments,
    ...(activeId === preferredId ? {} : { fallbackFrom: preferredId }),
    ...(legacySessions.length === 0 ? {} : { legacySessions }),
  }
}

interface LegacyWslRecord {
  readonly sessionId: string
  readonly linuxPath: string
}

let legacyScan: Promise<LegacyWslRecord[]> | undefined

/**
 * The old single-distro plugin used the handle `wsl`. Those sessions were
 * created in a Windows Workspace but recorded a Linux execution directory in a
 * `workspace-root/change` event. Read the immutable logs once, without making
 * the sessions live, so the WSL environment can still show them in history.
 */
async function scanLegacyWslSessions(): Promise<LegacyWslRecord[]> {
  const sessionRoot = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'sessions')
  const records: LegacyWslRecord[] = []
  let workspaceDirectories: import('node:fs').Dirent[]
  try {
    workspaceDirectories = await readdir(sessionRoot, { withFileTypes: true })
  } catch {
    return records
  }
  for (const workspaceDirectory of workspaceDirectories) {
    if (!workspaceDirectory.isDirectory()) continue
    let sessionDirectories: import('node:fs').Dirent[]
    try {
      sessionDirectories = await readdir(join(sessionRoot, workspaceDirectory.name), { withFileTypes: true })
    } catch {
      continue
    }
    for (const sessionDirectory of sessionDirectories) {
      if (!sessionDirectory.isDirectory()) continue
      const directory = join(sessionRoot, workspaceDirectory.name, sessionDirectory.name)
      let files: string[]
      try {
        files = await readdir(directory)
      } catch {
        continue
      }
      const logName = files.find(name => name.startsWith('session.') && name.endsWith('.jsonl.zstd'))
      if (logName === undefined) continue
      try {
        const text = zstdDecompressSync(await readFile(join(directory, logName))).toString('utf8')
        let linuxPath: string | undefined
        for (const line of text.split('\n')) {
          if (line === '') continue
          let event: unknown
          try {
            event = JSON.parse(line)
          } catch {
            continue
          }
          if (event === null || typeof event !== 'object') continue
          const candidate = event as {
            type?: unknown
            data?: { host?: { id?: unknown; cwd?: unknown } }
          }
          if (candidate.type !== 'workspace-root/change') continue
          const hostId = candidate.data?.host?.id
          // Include sessions already migrated from the old `wsl` handle to the
          // current `wsl:<distro>` handle. Their session log keeps the original
          // Windows workspace cwd at the header; the sidebar still needs to
          // attach them to the WSL environment/workspace after a reload.
          if (typeof hostId !== 'string' || (hostId !== 'wsl' && !hostId.startsWith('wsl:'))) continue
          const hostCwd = candidate.data?.host?.cwd
          if (typeof hostCwd === 'string' && hostCwd.startsWith('/')) linuxPath = hostCwd
        }
        if (linuxPath !== undefined) records.push({ sessionId: sessionDirectory.name, linuxPath })
      } catch {
        // A foreign/corrupt session log must not break local environment discovery.
      }
    }
  }
  return records
}

/** Scan legacy session logs once per Host process. */
async function legacyWslSessions(distros: readonly string[]): Promise<WslLegacySession[]> {
  if (distros.length === 0) return []
  legacyScan ??= scanLegacyWslSessions()
  const records = await legacyScan
  if (records.length === 0) return []
  // The old provider's shipped configuration used Ubuntu. Prefer it when
  // present; otherwise attach the historical record to the running distro.
  const distro = distros.includes('Ubuntu') ? 'Ubuntu' : distros[0]
  if (distro === undefined) return []
  const environmentId = wslEnvironmentId(distro)
  return records.map(record => ({ ...record, environmentId }))
}

/**
 * Remember one currently available environment.
 * @param id - `local` or the id of a WSL environment currently in `environments`.
 * @returns the state after the durable write.
 */
export async function setWslEnvironment(id: string): Promise<WslEnvironmentState> {
  const state = await readWslEnvironmentState()
  if (!state.environments.some(environment => environment.id === id)) {
    throw new RemoteError('gateway/bad-request', `Workspace environment "${id}" is not running`, {})
  }
  await writePreferredId(id)
  return await readWslEnvironmentState()
}

/** Normalize a user-supplied Linux path, rejecting relative paths and NULs. */
function normalizeLinuxPath(value: string): string {
  if (!value.startsWith('/') || value.includes('\0')) {
    throw new RemoteError('gateway/bad-request', `WSL directory must be an absolute Linux path: ${JSON.stringify(value)}`, {})
  }
  return posix.normalize(value)
}

/**
 * Turn a Linux absolute path into the UNC path used only as the Workspace's
 * Windows-side bridge spelling.
 * @param distro - WSL distribution name.
 * @param linuxPath - absolute Linux directory path.
 * @returns `\\wsl.localhost\<distro>\<path>`.
 */
export function wslWorkspacePath(distro: string, linuxPath: string): string {
  const normalized = normalizeLinuxPath(linuxPath)
  const rest = normalized.replace(/^\/+/, '').replaceAll('/', '\\')
  return `\\\\wsl.localhost\\${distro}\\${rest}`
}

/** Run one executable inside a distribution and return UTF-8 stdout. */
async function runWsl(distro: string, executable: string, args: readonly string[]): Promise<string> {
  const result = await runFile(['--distribution', distro, '--exec', executable, ...args])
  return result.stdout.toString('utf8')
}

/** Throw a stable gateway error for an environment that disappeared between menu and action. */
async function requireRunningDistro(distro: string): Promise<void> {
  const state = await readWslEnvironmentState()
  if (!state.environments.some(environment => environment.kind === 'wsl' && environment.distro === distro)) {
    throw new RemoteError('gateway/bad-request', `WSL distribution "${distro}" is not running`, {})
  }
}

/**
 * Read one directory inside a running WSL distribution. The omitted path
 * starts at that distribution user's `$HOME`, never an automatically adopted
 * Workspace.
 * @param request - distribution and optional absolute directory.
 * @returns listing, parent, and the distribution's home directory.
 */
export async function listWslDirectories(
  request: { readonly distro: string; readonly path?: string },
): Promise<WslDirectoryListing> {
  await requireRunningDistro(request.distro)
  let home: string
  try {
    home = normalizeLinuxPath((await runWsl(request.distro, '/usr/bin/printenv', ['HOME'])).trim())
  } catch (error) {
    throw new RemoteError('gateway/bad-request', `Cannot read the WSL user's HOME: ${errorText(error)}`, {})
  }
  const directory = request.path === undefined ? home : normalizeLinuxPath(request.path)
  let names: string[]
  try {
    const output = await runWsl(request.distro, '/usr/bin/find', [
      directory, '-mindepth', '1', '-maxdepth', '1', '-type', 'd', '-printf', '%f\\0',
    ])
    names = output.split('\0').filter(name => name !== '' && name !== '.' && name !== '..')
  } catch (error) {
    throw new RemoteError('gateway/bad-request', `Cannot list WSL directory "${directory}": ${errorText(error)}`, {})
  }
  names.sort((left, right) => left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' }))
  return {
    distro: request.distro,
    path: directory,
    home,
    ...(directory === '/' ? {} : { parent: posix.dirname(directory) }),
    directories: names.map(name => ({ name, path: posix.join(directory, name) })),
  }
}

/** Readable message of an unknown thrown value. */
function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
