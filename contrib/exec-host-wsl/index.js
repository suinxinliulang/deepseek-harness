/**
 * WSL execution host provider for DeepSeek Harness.
 *
 * DSH's experimental execution-host registry already routes the file, shell
 * and search tools to another machine. The shipped SSH provider does that
 * through OpenSSH; this provider does the same for a local WSL distribution
 * through wsl.exe. It bootstraps a pinned Node.js and ripgrep inside WSL on
 * first use, then serves the registry's stdio protocol from a daemon there.
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { appendFile, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, posix } from 'node:path'
import { Transform } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { serialize as serializeV8 } from 'node:v8'
import { gunzipSync } from 'node:zlib'

/** Cordis plugin name. */
export const name = 'exec-host-wsl'

/** The registry, tools and subprocess provider are all shipped with DSH. */
export const inject = ['execHosts', 'subprocess']

const DAEMON_BANNER = '// dsh-exec-host-daemon '
const CACHE_DIR = '.cache/dsh/exec-host-wsl'
const DEFAULT_NODE_SOURCES = ['https://nodejs.org/dist', 'https://npmmirror.com/mirrors/node']
const DEFAULT_RIPGREP_SOURCES = ['https://registry.npmjs.org', 'https://registry.npmmirror.com']
const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 90_000
const RIPGREP_TARBALL_MAX_BYTES = 64 * 1024 * 1024
const BASH_DEFAULT_TIMEOUT_MS = 120_000
const BASH_MAX_TIMEOUT_MS = 3_600_000
const BASH_MAX_BYTES = 50 * 1024

/** Where the provider records its last failed open for troubleshooting. */
const DIAGNOSTIC_LOG = join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'wsl-exec-host-last-error.log')

/**
 * Mirrors of the shipped `BOOTSTRAP_RELEASES` for the two Linux targets this
 * machine family uses. When the shipped module can be imported it is preferred
 * so an installed DSH release always decides which builds are current.
 */
const FALLBACK_RELEASES = [
  {
    name: 'node',
    version: '24.22.3',
    builds: [
      { target: 'linux-x64', artifact: { source: 'node-distribution', format: 'tar.gz', sha256: '061ec3e3062115705b56b51fa9cc330ab50d34b6969387d4e4b1a50c6809acc2', member: 'bin/node' } },
      { target: 'linux-arm64', artifact: { source: 'node-distribution', format: 'tar.gz', sha256: '261af2af250dfd7e9f25cf151d1b2713a0adf8f10a9ad116c4947f68627affe8', member: 'bin/node' } },
    ],
  },
  {
    name: 'ripgrep',
    version: '1.18.0',
    builds: [
      {
        target: 'linux-x64',
        artifact: {
          source: 'npm', package: '@vscode/ripgrep-linux-x64', format: 'tar.gz', member: 'package/bin/rg',
          integrity: 'sha512-mQ3bVrUpnD2vs7QT0vX90Lt0cnUq467uFtEktIdsJJmW296RoSULRGqWgzG1AKxyBpNDD6l4ZO4qKf6SgyC23Q==',
          executableSha256: '193906679498de4d939345b937fa24e0e69a03c244bd70c859f5e41232713f21',
        },
      },
      {
        target: 'linux-arm64',
        artifact: {
          source: 'npm', package: '@vscode/ripgrep-linux-arm64', format: 'tar.gz', member: 'package/bin/rg',
          integrity: 'sha512-lQ/5zTG++U0E3IhVgS4EPTTn/U4okncaRMM5GOFfOYZywS4nuD31GhkHbNYlDk5CuDC68+hYJ0/eQeyCKJDA+g==',
          executableSha256: 'e152ea689d6e8420357e592f0d8253b96476c164118ca3e6e13074fa1705ddda',
        },
      },
    ],
  },
]

/** An expected failure whose code is specific to this provider. */
export class WslHostError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'WslHostError'
    this.code = code
  }
}

/** Quote one literal for a POSIX shell script. */
function shQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'"
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function trimSlash(value) {
  return value.replace(/\/+$/, '')
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function tail(text, limit = 1200) {
  const value = String(text ?? '').replaceAll('\0', '').trim()
  return value.length > limit ? '…' + value.slice(-limit) : value
}

/**
 * The V8 structured-clone wire version the DSH Host process serializes with.
 * Node's `node:v8` serializer uses a versioned header. Electron 44 and the
 * official Node 24 build differ here (16 vs 15), even though both report the
 * same Node version. Only the host-to-daemon direction needs adjustment when
 * the host is newer; V8 readers accept the preceding wire version.
 */
function localV8WireVersion() {
  try {
    const header = serializeV8(null)
    return header.length > 1 ? header[1] : undefined
  } catch {
    return undefined
  }
}

/**
 * Rewrite the version byte of each complete 4-byte-length-prefixed V8 frame
 * on its way through. The frames are the execution-host protocol's own; this
 * changes only the two-byte clone header (`0xff, version`).
 */
function frameVersionTransform(fromVersion, toVersion) {
  let pending = Buffer.alloc(0)
  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        pending = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk])
        let offset = 0
        const frames = []
        while (pending.length - offset >= 4) {
          const size = pending.readUInt32BE(offset)
          if (size === 0 || size > 256 * 1024 * 1024) throw new Error(`exec-host-wsl: invalid frame size ${size}`)
          if (pending.length - offset < 4 + size) break
          const frame = Buffer.from(pending.subarray(offset, offset + 4 + size))
          if (frame[4] === 0xff && frame[5] === fromVersion) frame[5] = toVersion
          frames.push(frame)
          offset += 4 + size
        }
        pending = pending.subarray(offset)
        callback(null, frames.length === 0 ? undefined : Buffer.concat(frames))
      } catch (error) {
        callback(error)
      }
    },
    flush(callback) {
      callback(pending.length === 0 ? undefined : new Error('exec-host-wsl: truncated V8 frame at end of stream'))
    },
  })
}

function isHttpsUrl(value) {
  try {
    return new URL(value).protocol === 'https:'
  } catch {
    return false
  }
}

function readString(value, key, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw new Error(`${key} must be a string`)
  return value
}

function readPositiveInt(value, key, fallback) {
  if (value === undefined || value === null) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} must be a positive integer`)
  return value
}

function readSources(value, key, fallback) {
  if (value === undefined || value === null) return [...fallback]
  if (!Array.isArray(value) || value.length === 0 || value.some(source => typeof source !== 'string' || !isHttpsUrl(source))) {
    throw new Error(`${key} must be a non-empty array of https URLs`)
  }
  return [...new Set(value.map(trimSlash))]
}

function normalizeConfig(raw) {
  if (!isRecord(raw) && raw !== undefined && raw !== null) throw new Error('config must be an object')
  const input = isRecord(raw) ? raw : {}
  const bootstrap = isRecord(input.bootstrap) ? input.bootstrap : {}
  const nodeBootstrap = isRecord(bootstrap.node) ? bootstrap.node : {}
  const ripgrepBootstrap = isRecord(bootstrap.ripgrep) ? bootstrap.ripgrep : {}
  const distro = readString(input.distro, 'distro', '')
  if (/[\0\r\n]/.test(distro) || distro.startsWith('-')) throw new Error('distro must be a plain WSL distribution name')
  const node = readString(input.node, 'node', '')
  if (node !== '' && !node.startsWith('/')) throw new Error('node must be an absolute Linux path inside WSL')
  const daemonPath = readString(input.daemonPath, 'daemonPath', '')
  if (daemonPath !== '' && !daemonPath.startsWith('/')) throw new Error('daemonPath must be an absolute Linux path inside WSL')
  const ripgrep = readString(input.ripgrep, 'ripgrep', '')
  if (ripgrep !== '' && !ripgrep.startsWith('/')) throw new Error('ripgrep must be an absolute Linux path inside WSL')
  const nodeVersion = readString(nodeBootstrap.version, 'bootstrap.node.version', '')
  if (nodeVersion !== '' && !/^\d+\.\d+\.\d+$/.test(nodeVersion)) {
    throw new Error('bootstrap.node.version must be an exact version such as 24.22.3')
  }
  const handle = readString(input.handle, 'handle', 'wsl')
  const displayName = readString(input.displayName, 'displayName', 'WSL')
  if (handle === '') throw new Error('handle must not be empty')
  if (displayName === '') throw new Error('displayName must not be empty')
  if (input.discoverRunning !== undefined && typeof input.discoverRunning !== 'boolean') {
    throw new Error('discoverRunning must be a boolean')
  }
  return {
    discoverRunning: input.discoverRunning === true,
    handle,
    displayName,
    distro,
    node,
    daemonPath,
    ripgrep,
    authTimeoutMs: readPositiveInt(input.authTimeoutMs, 'authTimeoutMs', 10_000),
    killGraceMs: readPositiveInt(input.killGraceMs, 'killGraceMs', 2_000),
    maxOutputBytes: readPositiveInt(input.maxOutputBytes, 'maxOutputBytes', 64 * 1024),
    bootstrap: {
      node: {
        version: nodeVersion,
        sources: readSources(nodeBootstrap.sources, 'bootstrap.node.sources', DEFAULT_NODE_SOURCES),
        downloadTimeoutMs: readPositiveInt(nodeBootstrap.downloadTimeoutMs, 'bootstrap.node.downloadTimeoutMs', DEFAULT_BOOTSTRAP_TIMEOUT_MS),
      },
      ripgrep: {
        sources: readSources(ripgrepBootstrap.sources, 'bootstrap.ripgrep.sources', DEFAULT_RIPGREP_SOURCES),
        downloadTimeoutMs: readPositiveInt(ripgrepBootstrap.downloadTimeoutMs, 'bootstrap.ripgrep.downloadTimeoutMs', DEFAULT_BOOTSTRAP_TIMEOUT_MS),
      },
    },
  }
}

/**
 * Distributions WSL currently reports as running. Used only for dynamic
 * execution-host registration; the environment picker performs its own probe.
 * A missing WSL executable is the ordinary Local-only deployment.
 */
function runningWslDistros() {
  if (process.platform !== 'win32') return []
  try {
    const stdout = execFileSync('wsl.exe', ['--list', '--running', '--quiet'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000,
      windowsHide: true,
    })
    const text = stdout.toString('utf16le').replace(/^\uFEFF/, '').replaceAll('\0', '')
    return [...new Set(text.split(/\r?\n/).map(line => line.trim()).filter(line => line !== ''))]
  } catch {
    return []
  }
}

/** Directories in which the running installation keeps its shipped packages. */
function dshPackageRoots() {
  const roots = []
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR !== '') {
    roots.push(process.env.DSH_INSTALL_DIR)
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
    roots.push(join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh'))
  }
  return roots
}

async function importShipped(specifier, relativeFile) {
  try {
    return await import(specifier)
  } catch {
    // The loader may not install the peer lookup for linked plugins. Read the
    // sibling package from the verified running installation as a fallback.
  }
  for (const root of dshPackageRoots()) {
    try {
      const file = join(root, '..', relativeFile)
      if (existsSync(file)) return await import(pathToFileURL(file).href)
    } catch {
      // Try the next candidate.
    }
  }
  return undefined
}

let releasesPromise
function loadBootstrapReleases() {
  releasesPromise ??= (async () => {
    const shipped = await importShipped(
      '@deepseek-ai/dsh-exec-host/bootstrap-releases',
      join('dsh-exec-host', 'lib', 'types', 'bootstrap-releases.js'),
    )
    const releases = shipped?.BOOTSTRAP_RELEASES
    return Array.isArray(releases) && releases.length > 0 ? releases : FALLBACK_RELEASES
  })()
  return releasesPromise
}

function findBuild(releases, releaseName, target) {
  const release = releases.find(candidate => candidate?.name === releaseName)
  const build = release?.builds?.find(candidate => candidate?.target === target)
  return { release, build }
}

async function loadDaemon() {
  const candidates = []
  try {
    const resolved = import.meta.resolve('@deepseek-ai/dsh-exec-host/daemon.js')
    if (resolved.startsWith('file:')) candidates.push(new URL(resolved))
  } catch {
    // Fall through to the installation-relative candidates.
  }
  for (const root of dshPackageRoots()) {
    candidates.push(pathToFileURL(join(root, '..', 'dsh-exec-host', 'lib', 'daemon.js')))
  }
  let chosen
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) { chosen = candidate; break }
    } catch {
      // Try the next candidate.
    }
  }
  if (chosen === undefined) {
    throw new WslHostError(
      'WSL_DAEMON_UNAVAILABLE',
      'Cannot find the installed DSH execution-host daemon bundle. Reinstall the matching DSH release.',
    )
  }
  const source = await readFile(chosen, 'utf8')
  const newline = source.indexOf('\n')
  const first = source.slice(0, newline)
  if (newline < 0 || !first.startsWith(DAEMON_BANNER) || Buffer.byteLength(first) > 4096) {
    throw new WslHostError('WSL_DAEMON_UNAVAILABLE', 'The installed execution-host daemon has no valid metadata banner.')
  }
  let metadata
  try {
    metadata = JSON.parse(first.slice(DAEMON_BANNER.length))
  } catch (cause) {
    throw new WslHostError('WSL_DAEMON_UNAVAILABLE', 'The installed execution-host daemon has invalid metadata.', { cause })
  }
  if (typeof metadata?.version !== 'string' || typeof metadata?.node !== 'string'
    || !Number.isInteger(metadata?.protocol?.major) || !Number.isInteger(metadata?.protocol?.minor)
    || !Array.isArray(metadata?.capabilities)) {
    throw new WslHostError('WSL_DAEMON_UNAVAILABLE', 'The installed execution-host daemon has incomplete metadata.')
  }
  return { source, ...metadata, digest: sha256Hex(source) }
}

function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(String(text).trim())
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareVersion(left, right) {
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] - right[index]
  }
  return 0
}

/**
 * Check the small comparator language the daemon banner uses, such as
 * `^24.22.3 || >=26.13.1`. An unrecognised token is ignored so a future banner
 * is not rejected by an older provider copy.
 */
function satisfiesVersion(versionText, range) {
  const version = parseVersion(versionText)
  if (version === undefined) return false
  for (const alternative of String(range).split('||')) {
    const tokens = alternative.trim().split(/\s+/).filter(Boolean)
    if (tokens.length === 0) continue
    let accepted = true
    for (const token of tokens) {
      const match = /^(\^|~|>=|<=|>|<|=)?v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(token)
      if (match === null) continue
      const operator = match[1] ?? '='
      const wanted = [Number(match[2]), Number(match[3]), Number(match[4])]
      const order = compareVersion(version, wanted)
      if (operator === '=') accepted = order === 0
      else if (operator === '>') accepted = order > 0
      else if (operator === '>=') accepted = order >= 0
      else if (operator === '<') accepted = order < 0
      else if (operator === '<=') accepted = order <= 0
      else if (operator === '^' || operator === '~') {
        let upper
        if (operator === '~') upper = [wanted[0], wanted[1] + 1, 0]
        else if (wanted[0] > 0) upper = [wanted[0] + 1, 0, 0]
        else if (wanted[1] > 0) upper = [0, wanted[1] + 1, 0]
        else upper = [0, 0, wanted[2] + 1]
        accepted = order >= 0 && compareVersion(version, upper) < 0
      }
      if (!accepted) break
    }
    if (accepted) return true
  }
  return false
}

/** Read a byte response with a size cap and a deadline. */
async function fetchBytes(url, { signal, timeoutMs, maxBytes }) {
  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  let response
  try {
    response = await fetch(url, { signal: combined })
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    throw new Error(`Cannot download ${url}: ${messageOf(error)}`)
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`${url} answered HTTP ${response.status}`)
  }
  if (!response.body) throw new Error(`${url} returned no body`)
  const chunks = []
  let received = 0
  try {
    for await (const chunk of response.body) {
      received += chunk.byteLength
      if (received > maxBytes) throw new Error(`${url} sent more than ${maxBytes} bytes`)
      chunks.push(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength))
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    throw new Error(`Cannot download ${url}: ${messageOf(error)}`)
  }
  return Buffer.concat(chunks, received)
}

async function fetchText(url, options) {
  return (await fetchBytes(url, options)).toString('utf8')
}

function tarMember(archive, member) {
  const text = (header, start, end) => header.subarray(start, end).toString('utf8').replace(/\0.*$/s, '')
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512)
    const name = [text(header, 345, 500), text(header, 0, 100)].filter(Boolean).join('/').replace(/^\.\//, '')
    if (name === '') break
    const size = Number.parseInt(text(header, 124, 136).trim(), 8)
    const type = text(header, 156, 157)
    offset += 512
    if (name === member && (type === '0' || type === '\0' || type === '')) {
      return archive.subarray(offset, offset + size)
    }
    if (!Number.isFinite(size)) break
    offset += Math.ceil(size / 512) * 512
  }
  return undefined
}

async function downloadRipgrep(artifact, version, sources, timeoutMs, signal) {
  const tarball = `${artifact.package.split('/').at(-1)}-${version}.tgz`
  const failures = []
  for (const base of sources) {
    const url = `${base}/${artifact.package}/-/${tarball}`
    try {
      const bytes = await fetchBytes(url, { signal, timeoutMs, maxBytes: RIPGREP_TARBALL_MAX_BYTES })
      const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`
      if (actual !== artifact.integrity) throw new Error(`integrity mismatch (found ${actual})`)
      const executable = tarMember(gunzipSync(bytes), artifact.member)
      if (executable === undefined) throw new Error(`no ${artifact.member} member`)
      const digest = sha256Hex(executable)
      if (digest !== artifact.executableSha256) throw new Error(`ripgrep SHA-256 is ${digest}, not ${artifact.executableSha256}`)
      return Buffer.from(executable)
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      failures.push(`${url}: ${messageOf(error)}`)
    }
  }
  throw new WslHostError('WSL_RIPGREP_BOOTSTRAP_FAILED', `Cannot install managed ripgrep: ${failures.join('; ')}`)
}

// wsl.exe forwards a multi-line argument to Linux shells unreliably, so scripts
// passed on its command line stay on one line. Longer scripts (the Node.js
// installer) travel on standard input to `/bin/sh -s`, which avoids quoting.
const DIGEST_SCRIPT = 'if [ -f "$1" ]; then sha256sum -- "$1" | cut -d " " -f 1; fi'

const UPLOAD_SCRIPT = [
  'set -eu',
  'target=$1',
  'expected=$2',
  'mode=$3',
  'dir=$(dirname -- "$target")',
  'mkdir -p -- "$dir"',
  'tmp="$target.upload.$$"',
  'cleanup() { rm -f -- "$tmp"; }',
  'trap cleanup EXIT HUP INT TERM',
  'cat > "$tmp"',
  'actual=$(sha256sum -- "$tmp" | cut -d " " -f 1)',
  'if [ "$actual" != "$expected" ]; then echo "checksum mismatch: expected $expected, got $actual" >&2; exit 1; fi',
  'chmod "$mode" -- "$tmp"',
  'mv -f -- "$tmp" "$target"',
].join('; ')

function nodeInstallScript({ version, target, archiveName, destination, checksum, sources, timeoutMs }) {
  const maxTime = Math.max(1, Math.ceil(timeoutMs / 1000))
  const baseDir = posix.dirname(destination)
  const archiveMember = `node-v${version}-${target}/bin/node`
  const lines = [
    'set -eu',
    'umask 077',
    `base=${shQuote(baseDir)}`,
    `destination=${shQuote(destination)}`,
    `archiveMember=${shQuote(archiveMember)}`,
    'mkdir -p -- "$base"',
    'tmpbase="$base/.tmp"',
    'mkdir -p -- "$tmpbase"',
    'tmp=$(mktemp -d "$tmpbase/node.XXXXXX")',
    'cleanup() { rm -rf -- "$tmp"; }',
    'trap cleanup EXIT HUP INT TERM',
    'for source in ' + sources.map(shQuote).join(' ') + '; do',
    `  url="$source/v${version}/${archiveName}"`,
    '  echo "Downloading $url" >&2',
    `  if ! curl -fsSL --connect-timeout 15 --max-time ${maxTime} -o "$tmp/node.tar.gz" "$url"; then`,
    '    echo "Download failed from $url" >&2',
    '    continue',
    '  fi',
    `  if ! printf '%s  %s\\n' ${shQuote(checksum)} "$tmp/node.tar.gz" | sha256sum -c - >/dev/null 2>&1; then`,
    '    echo "Checksum mismatch from $url" >&2',
    '    continue',
    '  fi',
    '  rm -rf -- "$tmp/extract"',
    '  mkdir -p -- "$tmp/extract"',
    '  if ! tar -xzf "$tmp/node.tar.gz" -C "$tmp/extract" --strip-components=2 "$archiveMember"; then',
    '    echo "Extract failed from $url" >&2',
    '    continue',
    '  fi',
    '  test -s "$tmp/extract/node" || continue',
    '  chmod 0755 -- "$tmp/extract/node"',
    '  mkdir -p -- "$destination/bin"',
    '  mv -f -- "$tmp/extract/node" "$destination/bin/node"',
    `  echo "Installed Node.js v${version}"`,
    '  exit 0',
    'done',
    `echo "Could not install Node.js v${version} from any configured source" >&2`,
    'exit 1',
  ]
  return lines.join('\n') + '\n'
}

/**
 * Create the provider's transport. The returned object is deliberately only
 * the `ExecHostTransport` shape for `apply`; `ensurePrepared` is exported for
 * smoke-testing the bootstrap without a live registry.
 */
export function createWslHost(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  const state = {
    probe: undefined,
    prepared: undefined,
    pending: undefined,
    daemonPath: undefined,
    daemonDigest: undefined,
    wslExecutable: undefined,
    ripgrepFailure: undefined,
  }
  const hostCwd = homedir()

  async function resolveWsl(signal) {
    if (state.wslExecutable !== undefined) return state.wslExecutable
    try {
      state.wslExecutable = await ctx.subprocess.resolveExecutable('wsl.exe', undefined, signal)
      return state.wslExecutable
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      const fallback = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'wsl.exe')
      if (existsSync(fallback)) {
        state.wslExecutable = fallback
        return fallback
      }
      throw new WslHostError(
        'WSL_UNREACHABLE',
        'wsl.exe was not found. Install WSL and make wsl.exe available on PATH, or run DSH with access to Windows Subsystem for Linux.',
        { cause: error },
      )
    }
  }

  async function runLinux(args, { signal, input } = {}) {
    const executable = await resolveWsl(signal)
    const argv = [
      executable,
      ...(config.distro === '' ? [] : ['--distribution', config.distro]),
      // `--exec` bypasses WSL's default shell. Without it wsl.exe joins the
      // command line and hands it to bash, which loses our argument quoting.
      '--exec',
      ...args,
    ]
    let handle
    try {
      handle = ctx.subprocess.spawn({
        argv,
        cwd: hostCwd,
        graceMs: config.killGraceMs,
        ...(signal === undefined ? {} : { signal }),
        stdio: {
          stdin: input === undefined ? 'ignore' : 'pipe',
          stdout: { maxBytes: config.maxOutputBytes },
          stderr: { maxBytes: config.maxOutputBytes },
        },
      })
    } catch (error) {
      throw new WslHostError('WSL_COMMAND_FAILED', `Cannot start wsl.exe: ${messageOf(error)}`, { cause: error })
    }
    handle.stdin?.on('error', () => {})
    if (input !== undefined) {
      if (handle.stdin === undefined) {
        handle.terminate()
        throw new WslHostError('WSL_COMMAND_FAILED', 'The subprocess provider returned no stdin pipe for wsl.exe.')
      }
      handle.stdin.end(input)
    }
    let outcome
    try {
      outcome = await handle.done
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      throw new WslHostError('WSL_COMMAND_FAILED', `wsl.exe failed: ${messageOf(error)}`, { cause: error })
    }
    if (signal?.aborted) {
      try { await handle.waitForExit() } catch {}
      throw signal.reason ?? new Error('WSL command was aborted')
    }
    const stdout = handle.collected.stdout?.readFrom(0) ?? { text: '', lossy: false }
    const stderr = handle.collected.stderr?.readFrom(0) ?? { text: '', lossy: false }
    return {
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      stdout: stdout.text,
      stderr: stderr.text,
      stdoutTruncated: stdout.lossy === true,
      stderrTruncated: stderr.lossy === true,
    }
  }

  function describeFailure(result) {
    const detail = tail(result.stderr) || tail(result.stdout)
    return detail === '' ? '' : ` ${detail}`
  }

  async function probeHost(signal) {
    const result = await runLinux(['/bin/sh', '-c', 'printf "%s\\n" "$HOME"; uname -m'], { signal })
    if (result.exitCode !== 0) {
      const label = config.distro === '' ? 'the default WSL distribution' : `WSL distribution "${config.distro}"`
      throw new WslHostError(
        'WSL_UNREACHABLE',
        `Cannot reach ${label}. Make sure WSL is installed, the distribution exists and this Windows user can start it.${describeFailure(result)}`,
      )
    }
    const lines = result.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const home = lines[0]
    const machine = lines[1]
    if (home === undefined || machine === undefined || !home.startsWith('/')) {
      throw new WslHostError('WSL_UNREACHABLE', `Unexpected answer while probing WSL: ${tail(result.stdout) || '(empty output)'}`)
    }
    let arch = machine
    if (machine === 'x86_64' || machine === 'amd64') arch = 'x64'
    else if (machine === 'aarch64' || machine === 'arm64') arch = 'arm64'
    else if (machine === 'ppc64le' || machine === 's390x') { /* keep */ }
    return { home, machine, target: `linux-${arch}` }
  }

  async function digestRemote(path, signal) {
    const result = await runLinux(['/bin/sh', '-c', DIGEST_SCRIPT, 'sh', path], { signal })
    if (result.exitCode !== 0) {
      throw new WslHostError('WSL_COMMAND_FAILED', `Cannot read ${path} inside WSL.${describeFailure(result)}`)
    }
    return result.stdout.trim().split(/\s+/)[0] ?? ''
  }

  async function uploadRemote(path, content, mode, expectedSha, failureCode, signal) {
    const result = await runLinux(['/bin/sh', '-c', UPLOAD_SCRIPT, 'sh', path, expectedSha, mode], {
      signal,
      input: content,
    })
    if (result.exitCode !== 0) {
      throw new WslHostError(failureCode, `Cannot install ${path} inside WSL.${describeFailure(result)}`)
    }
  }

  async function readNodeVersion(nodePath, signal, { soft = false } = {}) {
    let result
    try {
      result = await runLinux([nodePath, '--version'], { signal })
    } catch (error) {
      if (soft) return undefined
      throw new WslHostError('WSL_NODE_NOT_FOUND', `Cannot run Node.js at ${nodePath} inside WSL: ${messageOf(error)}`, { cause: error })
    }
    if (result.exitCode !== 0) {
      if (soft) return undefined
      throw new WslHostError(
        'WSL_NODE_NOT_FOUND',
        `Node.js at ${nodePath} could not run inside WSL. Install a supported Linux Node.js there or leave config.node unset to use the managed copy.${describeFailure(result)}`,
      )
    }
    const match = /v?(\d+\.\d+\.\d+)/.exec(result.stdout)
    if (match === null) {
      if (soft) return undefined
      throw new WslHostError('WSL_NODE_UNSUPPORTED', `Node.js at ${nodePath} did not report a version: ${tail(result.stdout)}`)
    }
    return match[1]
  }

  async function readNodeWireVersion(nodePath, signal) {
    const expression = "process.stdout.write(String(require('node:v8').serialize(null)[1]))"
    const result = await runLinux([nodePath, '-e', expression], { signal })
    if (result.exitCode !== 0) return undefined
    const value = Number.parseInt(result.stdout.trim(), 10)
    return Number.isInteger(value) && value >= 0 ? value : undefined
  }

  async function nodeChecksum(version, archiveName, nodeBuild, sources, timeoutMs, signal) {
    if (version === '') return nodeBuild.artifact.sha256
    // The pinned build's digest is authoritative from the shipped release data.
    if (nodeBuild.artifact.sha256 !== undefined && archiveName === `node-v${version}-${nodeBuild.target}.tar.gz`) {
      return nodeBuild.artifact.sha256
    }
    const failures = []
    for (const base of sources) {
      const url = `${base}/v${version}/SHASUMS256.txt`
      try {
        const text = await fetchText(url, { signal, timeoutMs, maxBytes: 4 * 1024 * 1024 })
        for (const line of text.split(/\r?\n/)) {
          const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line)
          if (match !== null && match[2] === archiveName) return match[1].toLowerCase()
        }
        failures.push(`${url}: no entry for ${archiveName}`)
      } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
        failures.push(`${url}: ${messageOf(error)}`)
      }
    }
    throw new WslHostError(
      'WSL_NODE_BOOTSTRAP_FAILED',
      `Cannot verify Node.js v${version} for ${nodeBuild.target}: a matching checksum was not found. ${failures.join('; ')}`,
    )
  }

  async function ensureNode(probe, releases, bundle, signal) {
    const { release: nodeRelease, build: nodeBuild } = findBuild(releases, 'node', probe.target)
    if (nodeRelease === undefined || nodeBuild === undefined) {
      throw new WslHostError(
        'WSL_NODE_UNSUPPORTED',
        `No managed Node.js build is available for ${probe.target}. Set config.node to an existing Node.js executable inside WSL.`,
      )
    }
    const version = config.bootstrap.node.version || nodeRelease.version
    const cacheDir = posix.join(probe.home, CACHE_DIR, 'node', `v${version}-${probe.target}`)
    const nodePath = config.node !== '' ? config.node : posix.join(cacheDir, 'bin', 'node')
    let installedVersion
    if (config.node !== '') {
      installedVersion = await readNodeVersion(nodePath, signal)
    } else {
      installedVersion = await readNodeVersion(nodePath, signal, { soft: true })
      if (installedVersion !== version) {
        const archiveName = `node-v${version}-${probe.target}.tar.gz`
        const checksum = await nodeChecksum(
          version, archiveName, { ...nodeBuild, target: probe.target }, config.bootstrap.node.sources,
          config.bootstrap.node.downloadTimeoutMs, signal,
        )
        if (config.bootstrap.node.downloadTimeoutMs > 0) {
          const script = nodeInstallScript({
            version, target: probe.target, archiveName, destination: cacheDir, checksum,
            sources: config.bootstrap.node.sources, timeoutMs: config.bootstrap.node.downloadTimeoutMs,
          })
          const result = await runLinux(['/bin/sh', '-s'], { signal, input: script })
          if (result.exitCode !== 0) {
            throw new WslHostError(
              'WSL_NODE_BOOTSTRAP_FAILED',
              `Cannot install managed Node.js v${version} inside WSL. Check network access and the sources in bootstrap.node.sources, or set config.node to an existing Linux Node.js executable.${describeFailure(result)}`,
            )
          }
        }
        installedVersion = await readNodeVersion(nodePath, signal)
      }
    }
    if (installedVersion === undefined || !satisfiesVersion(installedVersion, bundle.node)) {
      throw new WslHostError(
        'WSL_NODE_UNSUPPORTED',
        `Node.js ${installedVersion ?? '(unknown)'} at ${nodePath} is not supported by this DSH execution-host daemon (requires ${bundle.node}). Install Node.js 24.22.3 or 26.13.1+ inside WSL, or leave config.node unset to use the managed Node.js.`,
      )
    }
    return { nodePath, nodeVersion: installedVersion }
  }

  async function ensureDaemon(probe, bundle, signal) {
    const path = config.daemonPath !== ''
      ? config.daemonPath
      : posix.join(probe.home, CACHE_DIR, `daemon-${bundle.protocol.major}.js`)
    if (state.daemonPath === path && state.daemonDigest === bundle.digest) return path
    let current = ''
    try {
      current = await digestRemote(path, signal)
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      // The directory may not exist yet. The upload step creates it.
    }
    if (current !== bundle.digest) {
      await uploadRemote(path, bundle.source, '0600', bundle.digest, 'WSL_DAEMON_BOOTSTRAP_FAILED', signal)
    }
    state.daemonPath = path
    state.daemonDigest = bundle.digest
    return path
  }

  async function ensureRipgrep(probe, releases, signal) {
    if (config.ripgrep !== '') return config.ripgrep
    if (state.ripgrepFailure !== undefined) return undefined
    try {
      const { release, build } = findBuild(releases, 'ripgrep', probe.target)
      if (release === undefined || build === undefined) {
        throw new WslHostError('WSL_RIPGREP_BOOTSTRAP_FAILED', `No managed ripgrep build is available for ${probe.target}.`)
      }
      const path = posix.join(probe.home, CACHE_DIR, `rg-${release.version}-${probe.target}`)
      let current = ''
      try { current = await digestRemote(path, signal) } catch (error) {
        if (signal?.aborted) throw signal.reason ?? error
      }
      if (current !== build.artifact.executableSha256) {
        const bytes = await downloadRipgrep(
          build.artifact, release.version, config.bootstrap.ripgrep.sources,
          config.bootstrap.ripgrep.downloadTimeoutMs, signal,
        )
        await uploadRemote(path, bytes, '0700', build.artifact.executableSha256, 'WSL_RIPGREP_BOOTSTRAP_FAILED', signal)
      }
      return path
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error
      state.ripgrepFailure = messageOf(error)
      ctx.logger?.warn?.('exec-host-wsl: ripgrep is unavailable in "%s": %s. glob and grep will fail until this plugin reloads.', config.displayName, state.ripgrepFailure)
      return undefined
    }
  }

  async function prepareAll(signal) {
    const probe = state.probe ?? await probeHost(signal)
    state.probe = probe
    const releases = await loadBootstrapReleases()
    const bundle = await loadDaemon()
    const node = await ensureNode(probe, releases, bundle, signal)
    const daemonWireVersion = await readNodeWireVersion(node.nodePath, signal)
    const daemonPath = await ensureDaemon(probe, bundle, signal)
    const ripgrepPath = await ensureRipgrep(probe, releases, signal)
    return { probe, bundle, ...node, daemonPath, ripgrepPath, daemonWireVersion }
  }

  async function ensurePrepared(signal) {
    if (state.prepared !== undefined) return state.prepared
    if (state.pending === undefined) {
      state.pending = prepareAll(signal)
        .then((value) => { state.prepared = value; return value })
        .finally(() => { state.pending = undefined })
    }
    return state.pending
  }

  async function connect(prepared) {
    const executable = await resolveWsl()
    const args = [
      executable,
      ...(config.distro === '' ? [] : ['--distribution', config.distro]),
      '--cd', prepared.probe.home,
      '--exec',
      prepared.nodePath,
      prepared.daemonPath,
      'serve', '--stdio', '--auth-timeout-ms', String(config.authTimeoutMs),
    ]
    if (prepared.ripgrepPath !== undefined) args.push('--ripgrep', prepared.ripgrepPath)
    let handle
    try {
      handle = ctx.subprocess.spawn({
        argv: args,
        cwd: hostCwd,
        graceMs: config.killGraceMs,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: config.maxOutputBytes } },
      })
    } catch (error) {
      throw new WslHostError('WSL_SPAWN_FAILED', `Cannot start the WSL execution daemon: ${messageOf(error)}`, { cause: error })
    }
    if (handle.stdin === undefined || handle.stdout === undefined) {
      handle.terminate()
      throw new WslHostError('WSL_SPAWN_FAILED', 'The subprocess provider dropped a stdio pipe for the WSL execution daemon.')
    }
    let output = handle.stdin
    let outputTransform
    const hostWireVersion = localV8WireVersion()
    if (hostWireVersion !== undefined && prepared.daemonWireVersion !== undefined
      && hostWireVersion > prepared.daemonWireVersion) {
      // Electron's V8 writes newer structured-clone frames than the official
      // Node build inside WSL. The shipped daemon can read the preceding wire
      // version, and this protocol only carries plain objects, arrays, strings,
      // numbers, booleans, buffers and typed arrays, so downgrading the header
      // is sufficient. The reverse direction already works (V8 reads N-1).
      outputTransform = frameVersionTransform(hostWireVersion, prepared.daemonWireVersion)
      outputTransform.on('error', () => { try { handle.terminate() } catch {} })
      handle.stdin.on('error', (error) => { outputTransform.destroy(error) })
      outputTransform.pipe(handle.stdin)
      output = outputTransform
    }
    let closing = false
    const ended = (async () => {
      let endedError
      let endedDetail = ''
      try {
        const outcome = await handle.done
        const stderr = tail(handle.collected.stderr?.readFrom(0).text ?? '')
        endedDetail = stderr
        endedError = new Error(
          `WSL execution host "${config.displayName}" daemon exited with ${outcome.signal ?? `code ${outcome.exitCode}`}${stderr === '' ? '' : `: ${stderr}`}`,
        )
      } catch (error) {
        const stderr = tail(handle.collected.stderr?.readFrom(0).text ?? '')
        endedDetail = stderr || messageOf(error)
        endedError = new Error(`WSL execution host "${config.displayName}" daemon failed: ${messageOf(error)}${stderr === '' ? '' : `: ${stderr}`}`)
      }
      // A normal provider reload closes the channel and lets the daemon exit
      // without a diagnostic; only record an abnormal end that left stderr or
      // a provider failure behind.
      if (!closing && endedDetail !== '') {
        try {
          await appendFile(DIAGNOSTIC_LOG, `[${new Date().toISOString()}] ${endedError.message}\n`)
        } catch {
          // Diagnostics are best effort.
        }
      }
      return endedError
    })()
    return {
      input: handle.stdout,
      output,
      security: { kind: 'authenticated-transport' },
      ended,
      close: () => {
        closing = true
        try { outputTransform?.destroy() } catch {}
        handle.terminate()
      },
    }
  }

  const transport = {
    async open(context) {
      try {
        context.signal?.throwIfAborted()
        const prepared = await ensurePrepared(context.signal)
        context.signal?.throwIfAborted()
        return await connect(prepared)
      } catch (error) {
        if (context.signal?.aborted) throw context.signal.reason ?? error
        ctx.logger?.warn?.('exec-host-wsl: cannot open "%s": %s', config.displayName, messageOf(error))
        try {
          await appendFile(
            DIAGNOSTIC_LOG,
            `[${new Date().toISOString()}] cannot open "${config.displayName}": ${messageOf(error)}\n${error instanceof Error && error.stack ? error.stack : ''}\n\n`,
          )
        } catch {
          // Diagnostics are best effort and never replace the real failure.
        }
        throw error
      }
    },
  }

  return { config, state, transport, ensurePrepared }
}

/**
 * The daemon-side body of the host-bound `bash` tool. It is sent to the
 * execution host as source text, so it must stay self-contained: only its two
 * parameters, the ExecHostContext globals and standard JavaScript built-ins.
 */
async function wslBashRemote(request, host) {
  if (host.platform === 'win32') return { kind: 'platform', platform: host.platform }
  const base = request.cwd ?? host.cwd
  const cwd = request.workdir === undefined ? base : host.path.resolve(base, request.workdir)
  let directory = false
  try {
    directory = (await host.fs.stat(cwd)).isDirectory()
  } catch (_missing) {
    // Reported as an unusable workdir below.
  }
  if (!directory) return { kind: 'workdir', cwd }
  const budget = Math.max(0, Math.min(request.maxBytes, Math.floor((host.limits.maxMessageBytes - 4096 - 2 * cwd.length) / 4)))
  const keepTail = (text, discarded) => {
    const bytes = Buffer.from(text, 'utf8')
    if (bytes.length <= budget) return { text, truncated: discarded }
    let start = bytes.length - budget
    while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++
    return { text: bytes.subarray(start).toString('utf8'), truncated: true }
  }
  const result = await host.exec(['/usr/bin/env', 'bash', '-c', request.command], { cwd })
  const sandbox = result.sandbox
  return {
    kind: 'exited',
    cwd,
    exitCode: result.exitCode,
    signal: result.signal,
    stdout: keepTail(result.stdout, result.stdoutTruncated === true),
    stderr: keepTail(result.stderr, result.stderrTruncated === true),
    ...(sandbox === undefined ? {} : { sandbox }),
  }
}

/** Minimal runtime validation for the outcome of {@link wslBashRemote}. */
const bashOutcomeValidator = {
  safeParse(value) {
    const valid = isRecord(value) && (
      value.kind === 'workdir' || value.kind === 'platform'
      || (value.kind === 'exited' && typeof value.cwd === 'string'
        && isRecord(value.stdout) && typeof value.stdout.text === 'string'
        && isRecord(value.stderr) && typeof value.stderr.text === 'string')
    )
    return valid
      ? { success: true, data: value }
      : { success: false, error: { message: 'unexpected WSL bash outcome' } }
  },
}

/**
 * The shipped Windows composition mounts only the PowerShell tool. `pwsh`
 * does not understand execution hosts, while the shipped exec-aware `bash`
 * tool is disabled on Windows. This small host-bound bash tool fills that gap:
 * it runs only on the Session's selected execution host (here, WSL Ubuntu)
 * and asks for `pwsh` on the local Windows machine instead.
 */
function createWslBashTool(ctx) {
  const run = ctx.execHosts.define(wslBashRemote, { result: bashOutcomeValidator })
  return {
    name: 'bash',
    description:
      'Run a Bash command on the execution host selected for this Session. This tool does not run on the local Windows machine: '
      + 'first select WSL Ubuntu in the New Session host option (and a Linux directory), then use this tool for Linux shell commands. '
      + 'On the local machine use pwsh instead. Each call runs a fresh `bash -c` on the host; the working directory defaults to '
      + 'the Session\'s selected directory there. Output is limited to the tail of each stream; non-zero exits are reported in the result.',
    host: 'bound',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: { type: 'string', description: 'Bash command line to run on the selected execution host.' },
        workdir: {
          type: 'string',
          description: 'Working directory for this call, absolute on the execution host or relative to the Session\'s selected directory there.',
        },
        timeoutMs: {
          type: 'integer',
          description: `Optional command timeout in milliseconds, from 1 to ${BASH_MAX_TIMEOUT_MS}; defaults to ${BASH_DEFAULT_TIMEOUT_MS}.`,
        },
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      if (!isRecord(args) || typeof args.command !== 'string' || args.command.trim() === '') {
        throw new Error('bash: "command" must be a non-empty string.')
      }
      if (args.workdir !== undefined && typeof args.workdir !== 'string') {
        throw new Error('bash: "workdir" must be a string when provided.')
      }
      const timeoutMs = args.timeoutMs ?? BASH_DEFAULT_TIMEOUT_MS
      if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > BASH_MAX_TIMEOUT_MS) {
        throw new Error(`bash: "timeoutMs" must be an integer from 1 to ${BASH_MAX_TIMEOUT_MS}.`)
      }
      if (exec.host === undefined) {
        throw new Error(
          'This bash tool runs only on a selected execution host. Start a New Session, open the host option at the right of the '
          + 'composer, choose WSL Ubuntu and a Linux directory. Use pwsh for commands on the local Windows machine.',
        )
      }
      const handle = ctx.execHosts.handle(exec.host.id)
      const policyService = ctx.get('sandboxPolicy') ?? ctx.sandboxPolicy
      const standing = policyService?.resolve(exec.agent === undefined ? {} : { session: exec.agent.session })
      let sandbox
      if (standing !== undefined) {
        if (exec.host.cwd !== undefined) {
          sandbox = { mode: standing.mode, workspaceRoot: exec.host.cwd }
        } else if (standing.mode !== 'danger-full-access') {
          const capabilities = await ctx.execHosts.capabilities(handle, { signal: exec.signal })
          sandbox = { mode: standing.mode, workspaceRoot: capabilities.cwd }
        }
      }
      if (exec.signal.aborted) throw exec.signal.reason ?? new Error('aborted')
      const controller = new AbortController()
      const abortFromCaller = () => controller.abort(exec.signal.reason ?? new Error('aborted'))
      exec.signal.addEventListener('abort', abortFromCaller, { once: true })
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error(`bash command timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      try {
        let outcome
        try {
          outcome = await run(handle, {
            command: args.command,
            cwd: exec.host.cwd,
            workdir: args.workdir,
            maxBytes: BASH_MAX_BYTES,
          }, {
            signal: controller.signal,
            awaitStop: true,
            ...(sandbox === undefined ? {} : { sandbox }),
          })
        } catch (error) {
          if (timedOut) return `[bash: timed out after ${timeoutMs} ms; the command was stopped on the execution host]`
          throw error
        }
        if (outcome.kind === 'workdir') {
          throw new Error(`bash: workdir "${outcome.cwd}" is not a directory on the selected execution host.`)
        }
        if (outcome.kind === 'platform') {
          throw new Error(`bash runs only on POSIX execution hosts; this host runs on ${outcome.platform}.`)
        }
        const parts = []
        if (outcome.stdout.text !== '') parts.push(outcome.stdout.text.replace(/\s+$/, ''))
        if (outcome.stderr.text !== '') parts.push('[stderr]\n' + outcome.stderr.text.replace(/\s+$/, ''))
        if (outcome.stdout.truncated || outcome.stderr.truncated) {
          parts.push(`[output truncated: kept the last ${BASH_MAX_BYTES} bytes of each stream]`)
        }
        if (outcome.sandbox?.denied === true) {
          parts.push(`[sandbox: file access denied under ${outcome.sandbox.mode} mode]`)
        }
        if (outcome.exitCode !== null && outcome.exitCode !== 0) parts.push(`[exit code: ${outcome.exitCode}]`)
        if (outcome.exitCode === null && outcome.signal !== null) parts.push(`[killed by signal: ${outcome.signal}]`)
        if (timedOut) parts.push(`[bash: timed out after ${timeoutMs} ms]`)
        return parts.join('\n')
      } finally {
        clearTimeout(timer)
        exec.signal.removeEventListener('abort', abortFromCaller)
      }
    },
  }
}

/**
 * The Windows composition ships only the PowerShell tool, which does not
 * understand execution hosts. Add an exec-host-bound bash tool when the
 * Windows profile has no bash definition of its own (POSIX profiles already
 * have the shipped bash definition). In DSH 0.3.0-rc.5 this plugin may apply
 * before tool-registry-native has selected its root; ctx.tools.get() throws
 * TOOL_REGISTRY_UNAVAILABLE until then. Selecting a root emits `tools/change`,
 * so wait for it rather than failing plugin activation.
 */
function installWslBashTool(ctx) {
  if (process.platform === 'win32') {
    // In the 0.4 preset composition `tools` is owned by each Agent preset,
    // not by the Host root. The shipped tool-bash then provides the WSL bash
    // definition; the legacy direct registration is only for the root-tools
    // composition.
    if (ctx.get('tools') === undefined) return
    let settled = false
    let warnedInspect = false
    const considerBashTool = () => {
      if (settled) return
      let existing
      try {
        existing = ctx.tools.get('bash')
      } catch (error) {
        if (error?.code === 'TOOL_REGISTRY_UNAVAILABLE') return
        if (!warnedInspect) {
          warnedInspect = true
          ctx.logger?.warn?.('exec-host-wsl: cannot inspect the bash tool: %s', messageOf(error))
        }
        return
      }
      if (existing !== undefined) {
        settled = true
        ctx.logger?.info?.('exec-host-wsl: a bash tool is already registered; keeping it instead of adding the WSL bash tool')
        return
      }
      settled = true
      try {
        ctx.effect(() => ctx.tools.register(createWslBashTool(ctx)), 'exec-host-wsl.bash-tool')
      } catch (error) {
        ctx.logger?.warn?.('exec-host-wsl: cannot add the host-bound bash tool: %s', messageOf(error))
      }
    }
    ctx.on('tools/change', considerBashTool)
    considerBashTool()
  }
}

/**
 * A WSL workspace is a real DSH Workspace whose Windows bridge path is
 * `\\wsl.localhost\<distro>\...`. Every Session created in that Workspace,
 * including resumed, subagent, and scheduled Sessions, gets its execution
 * host selected here. A selected host is persisted in the Session log. The
 * old single-host selection handle `wsl` is migrated to the current
 * `wsl:<distro>` handle once on resume; current selections are never overwritten.
 */
function installWslWorkspaceHook(ctx) {
  ctx.on('agent/created', async ({ agent }) => {
    const service = ctx.get('toolExecHosts')
    if (service === undefined) return
    const selection = service.selectionOf(agent.session)
    if (selection !== undefined) {
      let handle = selection.host
      if (handle === 'wsl') {
        const candidates = ctx.execHosts.list().filter(entry => String(entry.handle).startsWith('wsl:'))
        if (candidates.length !== 1) {
          ctx.logger?.warn?.('exec-host-wsl: cannot migrate legacy host "wsl" for session %s (%s running WSL hosts)', agent.session.id, String(candidates.length))
          return
        }
        handle = String(candidates[0].handle)
      }
      if (!handle.startsWith('wsl:')) return
      // Legacy session-level WSL sessions recorded a Windows workspace path plus a Linux execution cwd.
      // Move their working directory to the matching UNC bridge first so the sidebar file tree and
      // terminal follow the WSL environment too; `service.set` then records the host with that cwd.
      try {
        const workingDirectory = agent.ctx.get('workingDirectory') ?? ctx.get('workingDirectory')
        const distro = decodeURIComponent(handle.slice('wsl:'.length))
        const linuxPath = typeof selection.cwd === 'string' ? selection.cwd : ''
        if (workingDirectory !== undefined && linuxPath.startsWith('/')) {
          const unc = `\\\\wsl.localhost\\${distro}\\${linuxPath.replace(/^\/+/, '').replaceAll('/', '\\')}`
          const before = workingDirectory.get(agent.session)
          if (before !== unc) await workingDirectory.set(agent, unc)
        }
      } catch (error) {
        ctx.logger?.warn?.('exec-host-wsl: cannot migrate legacy WSL working directory for session %s: %s', agent.session.id, messageOf(error))
      }
      try {
        await service.set(agent.session, { host: handle, cwd: selection.cwd })
      } catch (error) {
        ctx.logger?.warn?.('exec-host-wsl: cannot migrate legacy WSL host for session %s: %s', agent.session.id, messageOf(error))
      }
      return
    }
    const cwd = agent?.session?.header?.cwd
    if (typeof cwd !== 'string') return
    const match = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)\\(.*)$/i.exec(cwd)
    if (match === null) return
    const distro = match[1]
    const linuxPath = '/' + match[2].replaceAll('\\', '/')
    try {
      await service.set(agent.session, {
        host: `wsl:${encodeURIComponent(distro)}`,
        cwd: linuxPath,
      })
    } catch (error) {
      ctx.logger?.warn?.('exec-host-wsl: cannot attach WSL execution host for session %s: %s', agent.session.id, messageOf(error))
    }
  })
}

/** Cordis entry point. */
export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  installWslWorkspaceHook(ctx)
  if (config.discoverRunning) {
    ctx.effect(() => {
      const active = new Map()
      let stopped = false
      let syncing = false
      const sync = () => {
        if (stopped || syncing) return
        syncing = true
        try {
          const names = runningWslDistros()
          const wanted = new Set(names)
          for (const [id, entry] of [...active]) {
            if (wanted.has(entry.distro)) continue
            try { entry.remove() } catch {}
            active.delete(id)
          }
          for (const name of names) {
            const id = `wsl:${encodeURIComponent(name)}`
            if (active.has(id)) continue
            try {
              const childConfig = { ...config, distro: name, handle: id, displayName: `WSL · ${name}` }
              const handle = ctx.execHosts.handle(id)
              const host = createWslHost(ctx, childConfig)
              const remove = ctx.execHosts.register({ handle, displayName: childConfig.displayName }, host.transport)
              active.set(id, { distro: name, remove })
            } catch (error) {
              ctx.logger?.warn?.('exec-host-wsl: cannot register WSL distribution %s: %s', name, messageOf(error))
            }
          }
        } finally {
          syncing = false
        }
      }
      sync()
      const timer = setInterval(sync, 3_000)
      return () => {
        stopped = true
        clearInterval(timer)
        for (const entry of active.values()) {
          try { entry.remove() } catch {}
        }
        active.clear()
      }
    }, 'exec-host-wsl.discovered-hosts')
    installWslBashTool(ctx)
    return
  }
  let handle
  try {
    handle = ctx.execHosts.handle(config.handle)
  } catch (error) {
    throw new Error(`exec-host-wsl: invalid handle "${config.handle}": ${messageOf(error)}`, { cause: error })
  }
  const host = createWslHost(ctx, config)
  ctx.effect(
    () => ctx.execHosts.register({ handle, displayName: config.displayName }, host.transport),
    'exec-host-wsl.exec-host',
  )
  installWslBashTool(ctx)
}

// Exposed for the provider's own smoke tests; not part of the Cordis contract.
export const __test = { normalizeConfig, satisfiesVersion, tarMember, nodeInstallScript, wslBashRemote }
