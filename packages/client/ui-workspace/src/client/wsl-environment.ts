/**
 * Browser-side WSL environment state helpers. The Host remains authoritative
 * for which distributions are running and for the remembered selection; this
 * module only maps Workspace bridge paths back to an environment.
 */

import type {
  WslEnvironmentOption, WslEnvironmentState, WslLegacySession,
} from '@deepseek-ai/dsh-api-workspace-controller/client'

/** Renderable state of the sidebar environment selector. */
export interface WslEnvironmentSnapshot {
  readonly phase: 'loading' | 'ready' | 'error'
  readonly activeId: string
  readonly preferredId: string
  readonly environments: readonly WslEnvironmentOption[]
  readonly fallbackFrom?: string
  readonly legacySessions?: readonly WslLegacySession[]
  readonly error?: string
}

/** State rendered before the first Host answer. */
export const initialWslEnvironment: WslEnvironmentSnapshot = {
  phase: 'loading',
  activeId: 'local',
  preferredId: 'local',
  environments: [{ id: 'local', kind: 'local', label: '本机' }],
}

/** Convert a successful Host state answer into a renderable snapshot. */
export function wslSnapshotOf(state: WslEnvironmentState): WslEnvironmentSnapshot {
  return { ...state, phase: 'ready' }
}

/** Parsed Linux identity of a Workspace's UNC bridge path. */
export interface WslWorkspacePath {
  readonly distro: string
  readonly linuxPath: string
}

/**
 * Recognize the two Windows UNC spellings that address a WSL distribution.
 * @param path - A Workspace path.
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
 * Environment id that owns a Workspace path. Local paths return `local`.
 * @param path - A Workspace path.
 * @returns environment id.
 */
export function environmentIdOfWorkspacePath(path: string): string {
  const parsed = parseWslWorkspacePath(path)
  return parsed === undefined ? 'local' : `wsl:${encodeURIComponent(parsed.distro)}`
}

/**
 * Human-facing path for a Workspace. WSL bridge paths are shown as the Linux
 * path the user actually picked; Local paths pass through unchanged.
 * @param path - A Workspace path.
 * @returns display path.
 */
export function displayWorkspacePath(path: string): string {
  return parseWslWorkspacePath(path)?.linuxPath ?? path
}

/**
 * Filter a list of Workspace views to the effective environment. When the
 * snapshot is not ready yet, only the Local environment is known and paths are
 * filtered against it so a remembered WSL selection cannot leak Local rows.
 * @param workspaces - Workspace rows in Host order.
 * @param environment - Sidebar environment snapshot.
 * @returns Workspaces that belong to the effective environment.
 */
export function workspacesInEnvironment<Workspace extends { readonly path: string }>(
  workspaces: readonly Workspace[],
  environment: WslEnvironmentSnapshot,
): Workspace[] {
  return workspaces.filter(workspace => environmentIdOfWorkspacePath(workspace.path) === environment.activeId)
}
