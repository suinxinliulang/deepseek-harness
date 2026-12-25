/** WSL path translation and execution-host matching for worktree operations. */
import { describe, expect, it } from 'vitest'
import {
  isWslHostForDirectory, parseWslWorkspacePath, windowsPathToWsl, wslOutputField, wslPathToUnc, wslStdout,
} from '../src/wsl.ts'

describe('worktree WSL helpers', () => {
  it('maps UNC bridge paths to and from Linux paths', () => {
    expect(parseWslWorkspacePath('\\\\wsl.localhost\\Ubuntu\\home\\fan\\repo')).toEqual({
      distro: 'Ubuntu', linuxPath: '/home/fan/repo',
    })
    expect(wslPathToUnc('Ubuntu', '/home/fan/repo')).toBe('\\\\wsl.localhost\\Ubuntu\\home\\fan\\repo')
    expect(windowsPathToWsl('C:\\Users\\fan\\AppData\\Local\\Temp\\worktree')).toBe('/mnt/c/Users/fan/AppData/Local/Temp/worktree')
  })

  it('matches only the same distribution host for a WSL directory', () => {
    const cwd = '\\\\wsl.localhost\\Ubuntu\\home\\fan\\repo'
    expect(isWslHostForDirectory('wsl:Ubuntu', cwd)).toBe(true)
    expect(isWslHostForDirectory('wsl:Debian', cwd)).toBe(false)
    expect(isWslHostForDirectory('wsl:Ubuntu', 'C:\\Users\\fan\\repo')).toBe(false)
  })

  it('translates absolute path output and worktree porcelain fields', () => {
    expect(wslStdout('/home/fan/repo\nabc123\n/tmp/worktree\n', 'Ubuntu')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\fan\\repo\nabc123\n\\\\wsl.localhost\\Ubuntu\\tmp\\worktree\n',
    )
    expect(wslOutputField('worktree /home/fan/repo/.agents/worktrees/demo', 'Ubuntu')).toBe(
      'worktree \\\\wsl.localhost\\Ubuntu\\home\\fan\\repo\\.agents\\worktrees\\demo',
    )
    expect(wslOutputField('branch refs/heads/demo', 'Ubuntu')).toBe('branch refs/heads/demo')
  })
})
