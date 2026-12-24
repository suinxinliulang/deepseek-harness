# WSL execution host for DeepSeek Harness

English | [中文](README.zh.md)

> **Workspace-level update (2026-12-24):** in this profile the provider runs
> with `discoverRunning: true` and registers one execution host per running WSL
> distribution (`wsl:<distro>`). The environment is selected from the global
> Workspace environment dropdown in the sidebar; the old session-level Host
> picker (`wsl-host-ui`) is no longer in the bundle. The rest of this file
> describes the v0.1.1 session-level use and is kept for reference. See the
> [implementation and verification record](../docs/wsl-workspace-environment-implementation.zh.md)
> for the current workspace-level behavior.

Run a DSH Session's tools inside a local WSL Linux distribution. The bundle
registers a **WSL Ubuntu** execution host, an **execution-host-bound `bash`
tool**, the shipped execution-host routing plugin, and the shipped Host picker
(主机 / Host) that appears as the host option in New Session. No SSH server or
manual PATH sharing is required: the provider starts the DSH execution daemon
inside WSL through `wsl.exe`.

This bundle is verified against DSH `0.3.0-rc.4` and `0.3.0-rc.5` and uses the
experimental execution-host mechanism already shipped with DSH (the same
mechanism the SSH Host bundle uses). In rc.5 the Windows tool root is selected
after this plugin applies, so the host-bound `bash` tool is registered when
`tools/change` announces the first available root.

## Use it

1. Start a **New Session**.
2. Open the host option at the right of the composer (it shows **Local
   machine** initially), choose **WSL Ubuntu**, then choose a directory inside
   WSL — for example `/home/you/project`.
3. Send the Session's prompt. `read`, `write`, `edit`, `glob`, `grep` and the
   Session's `bash` tool now act on the WSL files and with the WSL user's Linux
   permissions.

The host and its directory are chosen on the New Session screen before the
Session starts. Under this bundle's defaults (model host switching stays off),
an existing Session has no host control in the shipped UI: the **Environment**
row only reports the choice. To work on Windows again, start a new Session and
leave the host option at **本机** (Local machine); an active WSL Session cannot
be switched back. The Session's Windows workspace, file tree, terminals and
diffs stay on Windows; only tool calls that support execution hosts move to
WSL. Other tools fail with `HOST_UNSUPPORTED` while a WSL host is selected;
tools that do not touch a machine (such as web or planning tools) keep working.
Child agents start on their own local host, and the shipped feature refuses
host changes for a Session that has used the worktree plugin.

The directory dialog is DSH's shared picker: its title (选择工作区目录 /
Select Workspace Directory) is generic and does not name the host. In this
flow it chooses only the WSL directory the Session's tools run in; the Windows
project shown in the sidebar is not replaced. The host chip and Environment
row confirm the committed host and Linux path.

### Why the bundle adds a `bash` tool

DSH's Windows composition mounts only `pwsh`, and `pwsh` does not understand
execution hosts. The shipped `bash` tool does, but the shipped Windows
composition disables it. Therefore this bundle adds a small host-bound `bash`
tool when no `bash` definition exists in the profile. It runs `bash -c` only on
the Session's selected execution host and tells the model to use `pwsh` for the
local Windows machine. On POSIX profiles, where the shipped `bash` tool is
already present, the bundle leaves that definition alone.

The added `bash` tool is registered in every Windows Session in this profile,
including Sessions that keep the default 本机 (Local machine) host. A local call
does not execute anything on Windows; it returns a short error that asks for
WSL Ubuntu to be selected, or for `pwsh` to be used locally.

The added tool supports `command`, optional `workdir` (absolute on the host or
relative to the selected directory) and optional `timeoutMs` (default 120000).
It has no `run_in_background`/job promotion and no `sandbox_permissions`
escalation parameter; choose a wider Session permission preset in DSH when a
confined command must run unconfined. Output is limited to the tail of each
stream (about 50 KiB). Non-zero exit codes are returned as ordinary text, with
`[exit code: N]` at the end.

## Requirements

- Windows with WSL and a Linux distribution. The bundle is configured for the
  distribution named `Ubuntu`; change `distro` in the plugin row for another
  distribution (or empty to follow the default distribution).
- The Windows user running DSH can run `wsl.exe -d Ubuntu --exec ...`.
- For the first-use download inside WSL: `curl`, `tar`, `sha256sum` and network
  access to the configured Node and npm mirrors. No `sudo` and no system-wide
  installation are used.
- For confined `bash` calls (`workspace-write` / `read-only`): a working
  `bwrap` in the distribution. Ubuntu's `bubblewrap` package provides it. Without
  a usable runner the file guard still protects `read`/`write`/`edit`, while
  confined `bash` calls fail with `SANDBOX_UNAVAILABLE` as DSH documents;
  `danger-full-access` runs them unconfined.
- Supported managed targets: `linux-x64` and `linux-arm64`. Other architectures
  can use an existing Node.js via `node`.

## First use and downloaded files

On the first connection the provider, inside WSL as the WSL user:

1. Verifies the distribution answers and detects `$HOME` and the architecture.
2. Installs the pinned managed **Node.js 24.22.3** under
   `~/.cache/dsh/exec-host-wsl/node/v24.22.3-<target>/bin/node`, verifying the
   archive's SHA-256 against the release data shipped with DSH (or
   `SHASUMS256.txt` when `bootstrap.node.version` is overridden).
3. Installs DSH's own execution-host daemon at
   `~/.cache/dsh/exec-host-wsl/daemon-1.js`, verifying its SHA-256.
4. Installs the pinned **ripgrep 1.18.0** (the `@vscode/ripgrep-*` npm tarball)
   at `~/.cache/dsh/exec-host-wsl/rg-1.18.0-<target>`, verifying the npm
   integrity value and the executable's SHA-256.

Nothing is installed before a Session first uses the WSL host. The downloads
are cached under the WSL user's home; removing that directory makes the next
use download again. `read`/`write`/`edit` and directory browsing work without
ripgrep; if its download fails, the daemon still opens and a warning is logged,
but `glob`/`grep` fail until the plugin is reloaded after fixing network access.

The managed Node.js must satisfy the daemon's engine range (currently
`^24.22.3 || >=26.13.1`). If you already have a suitable Linux Node.js in WSL,
set `node` to its absolute path to skip the managed copy. The pinned Node and
ripgrep builds are read from the installed DSH's
`@deepseek-ai/dsh-exec-host/bootstrap-releases` export, with a bundled fallback
for these two Linux targets.

The Node download tries the sources in order with `curl` inside WSL. The
ripgrep tarball is downloaded by the DSH Host process and sent to WSL over a
stdio pipe. Both default to the official source first and the npmmirror mirror
second. A 300 second connection deadline is configured on the execution-host
registry for the first bootstrap.

## Configuration

Override fields on the `wsl-host-provider` row in the profile's
`cordis.patch.yml` (the patch replaces the whole row config, so restate the
fields you keep):

```yaml
- id: wsl-host-provider
  name: '@deepseek-ai/dsh-exec-host-wsl'
  config:
    handle: wsl
    displayName: WSL Ubuntu
    distro: Ubuntu
    node: /usr/bin/node          # optional; omit to use the managed Node.js
    daemonPath: /home/you/.cache/dsh/exec-host-wsl/daemon-1.js   # optional
    ripgrep: /usr/bin/rg         # optional; omit to use the managed ripgrep
    authTimeoutMs: 10000
    killGraceMs: 2000
    maxOutputBytes: 65536
    bootstrap:
      node:
        version: 24.22.3         # optional; the pinned release uses DSH's digest, others use SHASUMS256.txt
        sources:
          - https://nodejs.org/dist
          - https://npmmirror.com/mirrors/node
        downloadTimeoutMs: 90000
      ripgrep:
        sources:
          - https://registry.npmjs.org
          - https://registry.npmmirror.com
        downloadTimeoutMs: 90000
```

| Field | Default | Meaning |
|---|---|---|
| `handle` | `wsl` | Opaque host identifier used for Session selections. |
| `displayName` | `WSL` | Name shown in the host picker. The bundle sets `WSL Ubuntu`. |
| `distro` | `''` (WSL default) | Distribution passed to `wsl.exe --distribution`. The bundle sets `Ubuntu`. |
| `node` | managed | Absolute Linux path of a Node.js executable in WSL; it must satisfy the daemon's engine range. |
| `daemonPath` | `~/.cache/dsh/exec-host-wsl/daemon-1.js` | Absolute Linux path the plugin may replace to keep its daemon digest current. |
| `ripgrep` | managed | Absolute Linux path of an existing ripgrep executable; when set, glob/grep use it on the host. |
| `authTimeoutMs` | `10000` | Handshake authentication timeout passed to the daemon. |
| `killGraceMs` | `2000` | Termination grace for wsl.exe helper processes. |
| `maxOutputBytes` | `65536` | Per-stream byte cap for helper diagnostics. |
| `bootstrap.node.version` | DSH's pinned release | Exact Node.js version; a non-pinned version needs `SHASUMS256.txt` from a configured source. |
| `bootstrap.node.sources` | nodejs.org, npmmirror | HTTPS Node distribution bases, tried in order. |
| `bootstrap.node.downloadTimeoutMs` | `90000` | Per-source `curl` time limit for the Node archive. |
| `bootstrap.ripgrep.sources` | registry.npmjs.org, registry.npmmirror.com | HTTPS npm registry bases for the `@vscode/ripgrep-*` tarball. |
| `bootstrap.ripgrep.downloadTimeoutMs` | `90000` | Download deadline per ripgrep source. |

The bundle also inserts the shipped `@deepseek-ai/dsh-exec-host` registry with
`connectTimeoutMs: 300000`, the shipped `@deepseek-ai/dsh-tool-exec-host`
routing plugin (model host switching stays at its default `false`) and the
shipped `@deepseek-ai/dsh-client-ui-exec-host` picker.

## Security and permissions

Commands run as the WSL user and use the distribution's own filesystem,
executables and permissions. This is not an SSH connection and it needs no
password. File tools on the WSL host are fenced by DSH's execution-host file
guard according to the Session's sandbox policy, and `bash` calls pass that
policy to the daemon (which uses `bwrap` when available). Network access and
process visibility are not confined by that policy. `write`/`edit` under
`workspace-write` may write under the selected WSL directory; `/tmp` and other
runner-specific exceptions follow DSH's documented execution-host behavior.

The plugin trusts the Windows user's WSL distribution and the artifacts verified
by the pinned checksums. It does not verify a remote host key (there is no
network transport) and it does not run `sudo`.

## Limitations

- The experimental execution-host mechanism supports only tools that declare
  host support. DSH's shipped Windows `pwsh` tool does not; use the `bash`
  tool this bundle adds while WSL Ubuntu is selected.
- The host and its directory are chosen on the New Session screen before the
  Session starts. Model host switching is off in this bundle, so an existing
  Session has no host control: start a new Session to change host or directory
  or to choose 本机 (Local machine). If another Host plugin selects a host, or
  a deployment patches `allowHostSwitch: true`, DSH replaces the recorded
  selection; child agents and worktree Sessions stay local as DSH documents.
- The added `bash` tool has no background job, resume, or approval-driven
  sandbox escalation parameter. It does support `workdir` and `timeoutMs`.
- The Web UI's file tree, terminal panel and diffs continue to show the local
  Windows project. They do not become a WSL filesystem browser.
- Managed downloads target `linux-x64` and `linux-arm64` only; other
  architectures need the `node` and/or `ripgrep` configuration fields.
- A failed first bootstrap is reported by the shipped Host picker with its
  generic read/unavailable message. The provider diagnostic is logged by the
  DSH Host (also visible via Developer Tools) and appended to the Windows log
  named under Troubleshooting; it includes the failure message and, where
  available, a bounded stderr/stdout tail.

## Troubleshooting

- Read `C:\Users\<you>\.dsh\wsl-exec-host-last-error.log` on Windows (or
  `$DSH_HOME/wsl-exec-host-last-error.log` when `DSH_HOME` is set). The
  provider appends the failure message and daemon stderr there on each failed
  open or unexpected daemon exit. The shipped picker itself shows only its
  generic localized "couldn't reach …" message.
- The first connection can wait while the provider downloads and verifies
  Node.js and ripgrep inside WSL. The shipped picker shows only its loading
  state; the bundle raises the registry's connection deadline to 300 seconds
  for this. A failed attempt can be retried by choosing WSL Ubuntu again.
- Check the basic bridge from Windows:
  `wsl.exe -d Ubuntu --exec /bin/sh -c "printf '%s\n' \"$HOME\"; uname -m"`.
  It should print the WSL home and an `x86_64` or `aarch64` machine.
- If the first Node.js download fails, confirm `curl`, `tar` and `sha256sum`
  exist in the distribution and that one of `bootstrap.node.sources` is
  reachable. Alternatively install Node.js 24.22.3 (or 26.13.1+) in WSL and set
  `node` to its absolute path.
- If `glob`/`grep` report `SEARCH_FAILED` after a warning that ripgrep is
  unavailable, fix access to `bootstrap.ripgrep.sources`, reload the plugin
  (disable and enable its row), and retry the Session.
- DSH Desktop runs its Host in Electron's Node, whose V8 writes a newer
  structured-clone wire version than the official Linux Node 24 build the
  daemon uses. The provider detects this and transparently adjusts the V8
  frame header on the host-to-daemon side (the daemon's older replies are
  already readable by Electron). This is a compatibility shim for DSH
  `0.3.0-rc.4` Desktop; it is skipped when both sides already agree.

## Files

| File | Role |
|---|---|
| `index.js` | The WSL transport provider, Node/ripgrep/daemon bootstrap, and host-bound `bash` tool. |
| `cordis.patch.yml` | Bundle rows: execution-host registry, provider, routing, picker UI. |
| `locale/en.json`, `locale/zh.json` | Plugin Manager title and description. |
| `icon.svg` | Original 36×36 plugin icon. |
| `package.json` | Bundle manifest (`dsh.bundle.patch`, `engines.dsh`). |

The provider's implementation mirrors the contracts of the shipped
`@deepseek-ai/dsh-exec-host`, `@deepseek-ai/dsh-exec-host-ssh` and
`@deepseek-ai/dsh-tool-bash` packages (MIT), adapted for `wsl.exe`.
