/** WSL terminal target parsing and shell profile resolution. */
import { describe, expect, it } from 'vitest'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { parseWslWorkspacePath, resolveWslShell } from '../src/wsl.ts'

describe('WSL terminal target', () => {
  it('parses the wsl.localhost UNC bridge into a distribution and Linux path', () => {
    expect(parseWslWorkspacePath('\\\\wsl.localhost\\Ubuntu\\home\\fan\\project')).toEqual({
      distro: 'Ubuntu', linuxPath: '/home/fan/project',
    })
  })

  it('accepts the legacy wsl$ spelling and a root directory', () => {
    expect(parseWslWorkspacePath('\\\\wsl$\\Debian\\')).toEqual({ distro: 'Debian', linuxPath: '/' })
  })

  it('leaves ordinary Windows and POSIX paths alone', () => {
    expect(parseWslWorkspacePath('C:\\Users\\fan\\project')).toBeUndefined()
    expect(parseWslWorkspacePath('/home/fan/project')).toBeUndefined()
  })

  it('resolves wsl.exe and passes the distribution and Linux cwd as argv', async () => {
    const subprocess = {
      resolveExecutable: async () => 'C:\\Windows\\System32\\wsl.exe',
    } as unknown as SubprocessRuntime
    const shell = await resolveWslShell(subprocess, { distro: 'Ubuntu', linuxPath: '/home/fan/project' }, new AbortController().signal)
    expect(shell).toEqual({
      path: 'C:\\Windows\\System32\\wsl.exe',
      name: 'WSL · Ubuntu',
      args: ['-d', 'Ubuntu', '--cd', '/home/fan/project'],
    })
  })
})
