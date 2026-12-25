/** WSL path translation used by workspace-change git snapshots. */
import { describe, expect, it } from 'vitest'
import { parseWslWorkspacePath, windowsPathToWsl, wslPathToUnc } from '../src/wsl.ts'

describe('workspace-changes WSL paths', () => {
  it('maps the UNC bridge to and from Linux paths', () => {
    expect(parseWslWorkspacePath('\\\\wsl.localhost\\Ubuntu\\home\\fan\\repo')).toEqual({
      distro: 'Ubuntu', linuxPath: '/home/fan/repo',
    })
    expect(wslPathToUnc('Ubuntu', '/home/fan/repo')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\fan\\repo')
  })

  it('accepts the legacy wsl$ spelling and leaves Local paths unchanged', () => {
    expect(parseWslWorkspacePath('\\\\wsl$\\Debian\\home\\fan')).toEqual({ distro: 'Debian', linuxPath: '/home/fan' })
    expect(parseWslWorkspacePath('C:\\Users\\fan\\repo')).toBeUndefined()
    expect(parseWslWorkspacePath('/home/fan/repo')).toBeUndefined()
  })

  it('translates Windows temporary paths to /mnt for WSL git environment values', () => {
    expect(windowsPathToWsl('C:\\Users\\fan\\AppData\\Local\\Temp\\dsh\\index')).toBe('/mnt/c/Users/fan/AppData/Local/Temp/dsh/index')
    expect(windowsPathToWsl('\\\\wsl.localhost\\Ubuntu\\home\\fan\\repo\\.git')).toBe('/home/fan/repo/.git')
    expect(windowsPathToWsl('/tmp/already-linux')).toBe('/tmp/already-linux')
  })
})
