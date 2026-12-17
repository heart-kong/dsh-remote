import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const launcher = fileURLToPath(new URL('../bin/dsh-remote-companion', import.meta.url))

interface Results { node: string; electron: string | null; args: string[] }

function install(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-remote-companion-launcher-'))
  mkdirSync(join(root, 'bin'))
  mkdirSync(join(root, 'lib'))
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true })
  copyFileSync(launcher, join(root, 'bin', 'dsh-remote-companion'))
  chmodSync(join(root, 'bin', 'dsh-remote-companion'), 0o755)
  writeFileSync(join(root, 'lib', 'cli.js'), 'process.stdout.write(JSON.stringify({ node: process.execPath, electron: process.env.ELECTRON_RUN_AS_NODE ?? null, args: process.argv.slice(2) }))\n')
  symlinkSync(join('..', '..', 'bin', 'dsh-remote-companion'), join(root, 'node_modules', '.bin', 'dsh-remote-companion'))
  return join(root, 'node_modules', '.bin', 'dsh-remote-companion')
}

function run(command: string, env: NodeJS.ProcessEnv): Results {
  return JSON.parse(execFileSync(command, ['--version', 'two words'], { encoding: 'utf8', env })) as Results
}

describe('the dsh-remote-companion launcher', () => {
  it('resolves its symlink and runs the CLI with the Node named by DSH_NODE_EXECUTABLE', () => {
    const result = run(install(), { ...process.env, DSH_NODE_EXECUTABLE: process.execPath, PATH: '/usr/bin:/bin' })
    expect(result.node).toBe(process.execPath)
    expect(result.electron).toBe('1')
    expect(result.args).toEqual(['--version', 'two words'])
  })

  it('falls back to node on PATH outside the app', () => {
    const env = { ...process.env }
    delete env.DSH_NODE_EXECUTABLE
    env.PATH = `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ''}`
    expect(run(install(), env).args).toEqual(['--version', 'two words'])
  })

  it('finds the Node bundled with a macOS desktop app under HOME', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-remote-companion-home-'))
    mkdirSync(join(home, 'fakebin'))
    writeFileSync(join(home, 'fakebin', 'uname'), '#!/bin/sh\necho Darwin\n')
    chmodSync(join(home, 'fakebin', 'uname'), 0o755)
    const node = join(home, 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
    mkdirSync(dirname(node), { recursive: true })
    symlinkSync(process.execPath, node)
    const env = { ...process.env, HOME: home, PATH: `${join(home, 'fakebin')}:/usr/bin:/bin` }
    delete env.DSH_NODE_EXECUTABLE
    const result = run(install(), env)
    expect(result.electron).toBeNull()
    expect(result.args).toEqual(['--version', 'two words'])
  })
})
