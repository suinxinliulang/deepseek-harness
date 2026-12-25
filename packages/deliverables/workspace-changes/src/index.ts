/**
 * Combines Git snapshots and file-tool captures for each top-level turn. Only the turn number enters the
 * Session log. Comparisons expire with the Session.
 * @see [Understand the implementation](../README.md#understand-the-implementation)
 */
import { homedir, tmpdir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-agent'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subprocess'
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { FsTarget } from '@deepseek-ai/dsh-fs'
import { GitRunner } from './git.ts'
import { TurnRecorder } from './recorder.ts'
import type { WorkspaceChanges } from './types.ts'

export type {
  WorkspaceChangedFile, WorkspaceChanges, WorkspaceChangesSummary, WorkspaceDiffHunk, WorkspaceFileDiff,
} from './types.ts'

/** Stable Loader identity. */
export const name = 'workspace-changes'

/** Services used to run git, resolve mutation targets, and observe turns. */
export const inject = ['subprocess', 'fs']

/** Snapshot, capture, and comparison bounds. Invalid values fail plugin load. */
export interface Config {
  /** Milliseconds one git command may run before the turn's record is abandoned. */
  timeoutMs: number
  /** Bytes of git output retained per command; a larger diff listing abandons the record. */
  outputMaxBytes: number
  /** Maximum files carried by one summary; `total` still reports the complete count. */
  maxFiles: number
  /**
   * Bytes a file may hold to be captured around a file-tool edit or read from a snapshot for its comparison.
   * A larger file gets no comparison; one captured around a file-tool edit is also listed without counts.
   */
  maxFileBytes: number
  /** Milliseconds a line comparison may run before it degrades to whole-file replacement. */
  diffTimeoutMs: number
}

/** Schemastery validation for {@link Config}. */
export const Config: z<Config> = z.object({
  timeoutMs: z.number().default(3_000),
  outputMaxBytes: z.number().default(8 * 1024 * 1024),
  maxFiles: z.number().default(500),
  maxFileBytes: z.number().default(2 * 1024 * 1024),
  diffTimeoutMs: z.number().default(100),
})

/** The original directory of a summarized Session: a top-level Session with a recorded directory. */
function eligible(session: Session): string | undefined {
  const { cwd, origin, delegationDepth } = session.header
  return origin === 'subagent' || (delegationDepth ?? 0) > 0 ? undefined : cwd
}

/**
 * Whether a Session's recorded directory is the Windows UNC bridge for a WSL
 * workspace. Such a Session's file tools intentionally select the WSL
 * execution host, but the files are still reachable through that same UNC
 * path, so their before/after copies can be captured by the local recorder.
 * @param cwd - Session header directory.
 * @returns whether the directory addresses a WSL workspace.
 */
function isWslWorkspaceDirectory(cwd: string | undefined): boolean {
  return cwd !== undefined && /^\\\\wsl(?:\.localhost|\$)\\[^\\]+\\./i.test(cwd)
}

/**
 * Translate a file-tool target on a WSL execution host to its UNC bridge path
 * for the local capture store. Other remote hosts return undefined: their
 * files are not reachable through the local filesystem.
 * @param target - resolved filesystem target presented by the file tool.
 * @param actor - tool execution that owns the target, carrying its selected host.
 * @returns UNC path for a WSL target, otherwise undefined.
 */
function wslCapturePath(target: FsTarget, actor: object | undefined): string | undefined {
  if (actor === undefined) return undefined
  const host = (actor as { readonly host?: unknown }).host
  const hostId = typeof host === 'string'
    ? host
    : host !== null && typeof host === 'object' && 'id' in host
      ? (host as { readonly id?: unknown }).id
      : undefined
  if (typeof hostId !== 'string' || !hostId.startsWith('wsl:')) return undefined
  let distro: string
  try {
    distro = decodeURIComponent(hostId.slice(4))
  } catch {
    return undefined
  }
  if (distro === '') return undefined
  const key = String(target.targetKey)
  const separator = key.lastIndexOf('\0')
  if (separator < 0) return undefined
  const realPath = key.slice(separator + 1)
  if (!realPath.startsWith('/')) return undefined
  return `\\\\wsl.localhost\\${distro}\\${realPath.slice(1).replaceAll('/', '\\')}`
}

/**
 * Resolve the git executable once. On macOS the Xcode stub at `/usr/bin/git`
 * opens an installer dialog instead of running, so it counts as absent until
 * developer tools are selected.
 * @param ctx - subprocess capability.
 * @param signal - plugin lifetime.
 * @returns the executable path, or null when git is unavailable.
 */
async function resolveGit(ctx: Context, signal: AbortSignal): Promise<string | null> {
  let executable: string
  try {
    executable = await ctx.subprocess.resolveExecutable('git', undefined, signal)
  } catch {
    return null
  }
  if (process.platform !== 'darwin' || executable !== '/usr/bin/git') return executable
  const probe = ctx.subprocess.spawn({
    argv: ['/usr/bin/xcode-select', '-p'], cwd: homedir(),
    stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } }, graceMs: 1_000, signal,
  })
  const outcome = await probe.done.catch(() => ({ exitCode: null }))
  return outcome.exitCode === 0 ? executable : null
}

/**
 * Observe top-level turns of every Session with a working directory, capture
 * file-tool edits, announce change summaries, and serve them with their
 * comparisons as `workspaceChanges`.
 * @param ctx - host context with `subprocess` and `fs`.
 * @param config - validated bounds.
 */
export function apply(ctx: Context, config: Config): void {
  for (const [field, value] of [
    ['timeoutMs', config.timeoutMs], ['outputMaxBytes', config.outputMaxBytes], ['maxFiles', config.maxFiles],
    ['maxFileBytes', config.maxFileBytes], ['diffTimeoutMs', config.diffTimeoutMs],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`workspace-changes requires a positive integer ${field}`)
  }
  const lifetime = new AbortController()
  const recorders = new Map<Session, TurnRecorder>()
  const mutations = new WeakMap<object, TurnRecorder>()
  const byId = new Map<SessionId, TurnRecorder>()
  const forget = (session: Session): Promise<void> => {
    const recorder = recorders.get(session)
    recorders.delete(session)
    byId.delete(session.id)
    return recorder?.dispose() ?? Promise.resolve()
  }
  ctx.effect(() => async () => {
    lifetime.abort()
    await Promise.all([...recorders.keys()].map(forget))
  })
  const service: WorkspaceChanges = {
    summary: (sessionId, seq) => byId.get(sessionId)?.summary(seq),
    diff: (sessionId, seq, index, signal) => byId.get(sessionId)?.diff(seq, index, signal) ?? Promise.resolve(undefined),
  }
  ctx.provide('workspaceChanges', service)
  let runner: Promise<GitRunner | null> | undefined
  let wslRunner: Promise<GitRunner | null> | undefined
  const gitRunner = (): Promise<GitRunner | null> => {
    runner ??= resolveGit(ctx, lifetime.signal).then((executable) => {
      if (executable === null) {
        ctx.logger.info('workspace-changes: git is unavailable; only file-tool edits are summarized')
        return null
      }
      return new GitRunner(ctx.subprocess, executable, { timeoutMs: config.timeoutMs, outputMaxBytes: config.outputMaxBytes })
    })
    return runner
  }
  const wslGitRunner = (): Promise<GitRunner | null> => {
    wslRunner ??= ctx.subprocess.resolveExecutable('wsl.exe', undefined, lifetime.signal).then((wslExecutable) => {
      return new GitRunner(ctx.subprocess, 'git', { timeoutMs: config.timeoutMs, outputMaxBytes: config.outputMaxBytes }, wslExecutable)
    }, () => null)
    return wslRunner
  }
  const recorderFor = (session: Session, original: string): TurnRecorder => {
    let recorder = recorders.get(session)
    if (recorder === undefined) {
      // The Session's directory now; `workspace-root/change` events report later moves.
      recorder = new TurnRecorder(session, ctx.get('workingDirectory')?.get(session) ?? original, {
        git: gitRunner(), wslGit: wslGitRunner, tempRoot: tmpdir(), maxFiles: config.maxFiles,
        maxFileBytes: config.maxFileBytes, diffTimeoutMs: config.diffTimeoutMs,
        warn: (message) => { ctx.logger.warn(message) },
      })
      recorders.set(session, recorder)
      byId.set(session.id, recorder)
    }
    return recorder
  }
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      const original = eligible(session)
      if (original !== undefined) recorderFor(session, original).start(event.data.turn)
      return
    }
    if (event.type === 'workspace-root/change') recorders.get(session)?.moveTo(event.data.cwd)
    else if (event.type === 'tool/result') recorders.get(session)?.observe(event)
    else if (event.type === 'turn/end') recorders.get(session)?.end(event.data.turn)
  })
  ctx.on('session/disposed', (session) => { void forget(session) })
  ctx.on('agent/turn-stopping', async ({ agent, turn }) => {
    await recorders.get(agent.session)?.stopping(turn)
  })
  const capture = async (target: FsTarget, actor: object | undefined): Promise<void> => {
    const recorder = actor === undefined ? undefined : mutations.get(actor)
    if (recorder === undefined) return
    const capturedPath = wslCapturePath(target, actor) ?? ctx.fs.processPath(target)
    recorder.capture(capturedPath)
    await recorder.settled()
  }
  ctx.on('fs/write-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('fs/edit-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('fs/delete-intent', async (target, actor, next) => {
    const intent = await next()
    await capture(target, actor)
    return intent
  }, { prepend: true })
  ctx.on('tools/pre-execute', async (exec, next) => {
    const session = exec.agent?.session
    // A call bound to a non-WSL host mutates files outside the Session
    // directory. WSL workspaces also use a non-local tool host, but their
    // Session directory is the UNC view of those same files and file tools
    // emit capture intents for them, so record that bridge explicitly.
    const recordable = exec.host === undefined
      || (session !== undefined && isWslWorkspaceDirectory(session.header.cwd))
    const recorder = session === undefined || !recordable ? undefined : recorders.get(session)
    if (recorder !== undefined) {
      mutations.set(exec, recorder)
      await recorder.settled()
    }
    return next()
  })
}
