import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { codeWorkspaceWritableRoots, isCodeWorkspacePath, openCodeWorkspace, parseCodeWorkspace, stripJsonc } from '../src/code-workspace.ts'
import { grantCodeWorkspaceRoots } from '../src/workspace-roots.ts'

const roots: string[] = []
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-cw-'))
  roots.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('code-workspace files', () => {
  it('parses JSONC comments and trailing commas, and resolves relative folders', () => {
    const dir = temp()
    const file = join(dir, 'dev.code-workspace')
    writeFileSync(file, `{
      // line comment
      "folders": [
        { "path": "./api", "name": "API" }, /* block */
        { "path": "${join(dir, 'web')}" },
      ],
      "settings": { "x": "// not a comment" },
    }`)
    expect(isCodeWorkspacePath(file)).toBe(true)
    expect(isCodeWorkspacePath(join(dir, 'not-workspace.json'))).toBe(false)
    expect(stripJsonc('{"a": "http://x", // c\n "b": [1,2,],}')).toBe('{"a": "http://x", \n "b": [1,2]}')
    expect(parseCodeWorkspace(file)).toEqual([
      { path: join(dir, 'api'), name: 'API' },
      { path: join(dir, 'web') },
    ])
  })

  it('aggregates folders with links, writes cross-repo AGENTS.md, and keeps edits in the originals', () => {
    const dir = temp()
    const dshHome = join(dir, '.dsh')
    const api = join(dir, 'api')
    const web = join(dir, 'web')
    mkdirSync(join(api, 'packages', 'core'), { recursive: true })
    mkdirSync(join(web, 'src'), { recursive: true })
    writeFileSync(join(api, 'AGENTS.md'), 'API root instructions\n')
    writeFileSync(join(api, 'packages', 'core', 'CLAUDE.md'), 'API core instructions\n')
    writeFileSync(join(web, '.cursorrules'), 'Web rules\n')
    writeFileSync(join(api, 'src.txt'), 'original\n')
    const file = join(dir, 'dev.code-workspace')
    writeFileSync(file, JSON.stringify({ folders: [{ path: './api' }, { path: './web' }, { path: './missing' }] }))

    const info = openCodeWorkspace(file, dshHome)
    expect(info.title).toBe('dev')
    expect(info.path.startsWith(join(dshHome, 'code-workspaces'))).toBe(true)
    expect(info.folders.map((f) => [f.link, f.path])).toEqual([['api', api], ['web', web]])
    expect(info.failed).toEqual([{ name: 'missing', path: join(dir, 'missing'), reason: 'missing or not a directory' }])

    const entries = readdirSync(info.path, { withFileTypes: true })
    expect(entries.filter((e) => e.isSymbolicLink()).map((e) => e.name).sort()).toEqual(['api', 'web'])
    // Editing through the link lands in the original repository.
    writeFileSync(join(info.path, 'api', 'src.txt'), 'edited through link\n')
    expect(readFileSync(join(api, 'src.txt'), 'utf8')).toBe('edited through link\n')

    const agents = readFileSync(join(info.path, 'AGENTS.md'), 'utf8')
    expect(agents).toContain('API root instructions')
    expect(agents).toContain('API core instructions')
    expect(agents).toContain('Web rules')
    expect(agents).toContain('`api` → `' + api + '`')
    expect(agents).toContain('missing')

    // Idempotent, and a removed folder loses its stale link.
    writeFileSync(file, JSON.stringify({ folders: [{ path: './web' }] }))
    const next = openCodeWorkspace(file, dshHome)
    expect(next.path).toBe(info.path)
    expect(readdirSync(info.path, { withFileTypes: true }).filter((e) => e.isSymbolicLink()).map((e) => e.name)).toEqual(['web'])
    expect(readFileSync(join(info.path, 'AGENTS.md'), 'utf8')).not.toContain('API root instructions')
  })

  it('lets the local folder browser pick and open a .code-workspace file', async () => {
    const { Router } = await import('../src/router.ts')
    const dir = temp()
    const dshHome = join(dir, '.dsh')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const file = join(dir, 'dev.code-workspace')
    writeFileSync(file, JSON.stringify({ folders: [{ path: './repo' }] }))

    class Capability {
      readonly kind = 'browse'
      async list(path?: string) {
        const target = path ?? dir
        const entries = readdirSync(target, { withFileTypes: true })
          .filter((e) => e.isDirectory() || (e.isSymbolicLink() && statSync(join(target, e.name)).isDirectory()))
          .map((e) => ({ name: e.name, path: join(target, e.name), hidden: false }))
        return { path: target, home: dir, crumbs: [], entries, truncated: false }
      }
      async createDirectory(_path: string, name: string) { return join(dir, name) }
    }
    class Registry {
      created: { path: string; title?: string } | undefined
      async create(path: string, title?: string) { this.created = { path, title }; return { id: 'w', title, attachSession: async () => undefined } }
      async resolveByPath(path: string) { return path === this.created?.path ? { id: 'w' } : undefined }
    }
    const capabilityInstance = new Capability()
    const picker = { capability: () => capabilityInstance }
    const registry = new Registry()
    const router = new Router(join(dir, '.dsh', 'remote'), [], () => undefined, undefined, dshHome)
    expect(router.routeFolderBrowser(picker, dir)).toBe(true)
    router.routeWorkspaces(registry)
    const capability = capabilityInstance

    const home = await capability.list(dir)
    expect(home.entries.map((e: { name: string }) => e.name)).toEqual(['repo', 'dev.code-workspace'])
    const inside = await capability.list(file)
    expect(inside.path).toBe(openCodeWorkspace(file, dshHome).path)
    expect(inside.entries.map((e: { name: string }) => e.name)).toEqual(['repo'])

    await registry.create(file)
    expect(registry.created?.title).toBe('dev')
    expect(registry.created?.path).toContain(join(dshHome, 'code-workspaces'))
    expect(await registry.resolveByPath(file)).toEqual({ id: 'w' })
    router.dispose()
  })

  it('maps a host .code-workspace file through fs.codeWorkspace and opens the aggregate workspace', async () => {
    const { Router } = await import('../src/router.ts')
    const dir = temp()
    const dshHome = join(dir, '.dsh')
    const hostHome = join(dir, 'host-home')
    mkdirSync(join(hostHome, 'repo'), { recursive: true })
    const hostFile = join(hostHome, 'dev.code-workspace')
    writeFileSync(hostFile, JSON.stringify({ folders: [{ path: './repo' }] }))
    const info = openCodeWorkspace(hostFile, dshHome)
    const request = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'fs.codeWorkspace') return info
      if (method === 'fs.list') return { path: info.path, home: hostHome, entries: [{ name: 'repo', path: join(info.path, 'repo') }] }
      throw new Error(`unexpected ${method} ${JSON.stringify(params)}`)
    })
    const opened: Array<{ path: string; title?: string }> = []
    const mirror = {
      open: async (path: string, title?: string) => { opened.push({ path, title }); return { placeholder: join(dir, 'placeholder'), workspace: { id: 'w' } } },
      placeholder: (path: string) => join(dir, 'placeholder'),
    } as never
    const router = new Router(join(dir, 'remote'), [{ alias: 'box', mirror, connection: { request } as never }], () => undefined, undefined, dshHome)
    class Registry {
      async create(path: string, _title?: string) { return path }
      async resolveByPath(path: string) { return path }
    }
    const registry = new Registry()
    router.routeWorkspaces(registry)
    const virtualFile = join(dir, 'remote', 'box', 'host') + hostFile
    await registry.resolveByPath(virtualFile)
    expect(request).toHaveBeenCalledWith('fs.codeWorkspace', { path: hostFile })
    await registry.create(virtualFile)
    expect(opened).toEqual([{ path: info.path, title: 'dev' }])
    router.dispose()
  })

  it('grants the physical repositories behind a code-workspace aggregate as writable roots', () => {
    const dir = temp()
    const dshHome = join(dir, '.dsh')
    const repo = join(dir, 'repo')
    mkdirSync(repo, { recursive: true })
    const linked = join(dir, 'linked-repo')
    symlinkSync(repo, linked)
    const file = join(dir, 'dev.code-workspace')
    writeFileSync(file, JSON.stringify({ folders: [{ path: './linked-repo' }, { path: './missing' }] }))
    const info = openCodeWorkspace(file, dshHome)
    expect(codeWorkspaceWritableRoots(info.path)).toEqual([realpathSync.native(repo)])
    expect(codeWorkspaceWritableRoots(dir)).toEqual([])

    const registered: Array<[object, string]> = []
    const session = { id: 's', header: { cwd: info.path } }
    const policy = {
      registerWritableRoot(target: object, path: string) {
        registered.push([target, path])
        return () => {}
      },
    }
    const disposers = grantCodeWorkspaceRoots(policy, session)
    expect(registered).toEqual([[session, realpathSync.native(repo)]])
    for (const dispose of disposers) dispose()
  })
})
