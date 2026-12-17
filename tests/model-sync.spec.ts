import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { parse } from 'yaml'
import { hostLayout, hostPatch } from '../src/cli/host.ts'
import { mergeAccountCredentials, readModelSetup, type AccountCredentials } from '../src/cli/models.ts'
import { applyModels, composeHostPatch, envKeyNames, ModelSync } from '../src/model-sync.ts'

const PROFILE = `- id: llm-pi-ai
  config:
    providers:
      - id: near
        apiKeyEnv: NEARAI_API_KEY
        models: [glm]
      - id: inkling
        apiKeyEnv: INKLING_LOCAL_API_KEY
        models: [qwen]
- id: dsh-remote-companion
  name: 'dsh-remote-companion'
  config:
    hosts: [{ alias: box, socket: /s }]
`

function home(profile = PROFILE): string {
  const dir = mkdtempSync(join(tmpdir(), 'models-'))
  mkdirSync(join(dir, 'profiles', 'desktop'), { recursive: true })
  writeFileSync(join(dir, 'profiles', 'desktop', 'cordis.patch.yml'), profile)
  return dir
}

describe('host model patch', () => {
  it('is the same text the CLI writes, so a sync after setup changes nothing', () => {
    const layout = hostLayout('/home/u')
    expect(composeHostPatch('# m\n- id: x\n', `${layout.base}/run/companion.sock`, '1')).toBe(hostPatch('# m\n- id: x\n', layout, '1'))
  })

  it('reads key names from a .env without their values', () => {
    expect(envKeyNames('A="1"\nB=2\n# C=3\nbad line\n')).toEqual(['A', 'B'])
  })
})

describe('applying models on the host', () => {
  const companion = { socket: '/s', version: '1' }

  it('rewrites the web profile only when the models differ, and names the keys it lacks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'host-'))
    mkdirSync(join(dir, 'profiles', 'web'), { recursive: true })
    writeFileSync(join(dir, '.env'), 'INKLING_LOCAL_API_KEY="x"\n')
    const file = join(dir, 'profiles', 'web', 'cordis.patch.yml')
    const first = await applyModels(dir, companion, '- id: a\n', ['NEARAI_API_KEY', 'INKLING_LOCAL_API_KEY'])
    expect(first).toEqual({ changed: true, missingKeys: ['NEARAI_API_KEY'] })
    expect(readFileSync(file, 'utf8')).toBe(composeHostPatch('- id: a\n', '/s', '1'))
    const written = statSync(file).mtimeMs
    expect(await applyModels(dir, companion, '- id: a\n', [])).toEqual({ changed: false, missingKeys: [] })
    expect(statSync(file).mtimeMs).toBe(written)
    expect((await applyModels(dir, companion, '- id: b\n', [])).changed).toBe(true)
  })
})

describe('following this machine\'s models', () => {
  function connection(reply: { changed: boolean; missingKeys: string[] }) {
    const listeners = new Set<(state: string) => void>()
    return {
      request: vi.fn(async () => reply),
      onState: (listener: (state: string) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
      emit: (state: string) => { for (const l of listeners) l(state) },
    }
  }

  it('sends the source profile\'s model rows and key names', async () => {
    const dir = home()
    const conn = connection({ changed: true, missingKeys: [] })
    const logs: string[] = []
    const sync = new ModelSync('box', conn as never, dir, 'desktop', (m) => { logs.push(m) }, (m) => { logs.push(m) })
    await sync.sync()
    const setup = await readModelSetup(dir, 'desktop')
    expect(conn.request).toHaveBeenCalledWith('models.sync', { patch: setup.patch, keys: ['NEARAI_API_KEY', 'INKLING_LOCAL_API_KEY'] })
    expect(setup.patch).not.toContain('dsh-remote-companion-host')
    expect(logs).toEqual(['box: models updated to match the desktop profile'])
  })

  it('warns once about missing keys, with the command that copies them', async () => {
    const conn = connection({ changed: false, missingKeys: ['NEARAI_API_KEY'] })
    const warnings: string[] = []
    const sync = new ModelSync('box', conn as never, home(), 'desktop', () => undefined, (m) => { warnings.push(m) })
    await sync.sync()
    await sync.sync()
    expect(warnings).toHaveLength(1)
    expect(warnings[0]).toContain('dsh-remote-companion upgrade box --copy-keys --keys NEARAI_API_KEY')
  })

  it('never empties the host\'s models when the source profile has none', async () => {
    const conn = connection({ changed: true, missingKeys: [] })
    const warnings: string[] = []
    const sync = new ModelSync('box', conn as never, mkdtempSync(join(tmpdir(), 'none-')), 'desktop', () => undefined, (m) => { warnings.push(m) })
    expect(await sync.sync()).toBeUndefined()
    expect(conn.request).not.toHaveBeenCalled()
    expect(warnings[0]).toContain('left as they are')
  })

  it('syncs on connect and when the profile changes', async () => {
    const dir = home()
    const conn = connection({ changed: false, missingKeys: [] })
    const stop = new ModelSync('box', conn as never, dir, 'desktop', () => undefined, () => undefined).start()
    try {
      conn.emit('connected')
      await vi.waitFor(() => { expect(conn.request).toHaveBeenCalledTimes(1) })
      writeFileSync(join(dir, 'profiles', 'desktop', 'cordis.patch.yml'), PROFILE.replace('[qwen]', '[qwen, mini]'))
      await vi.waitFor(() => { expect(conn.request).toHaveBeenCalledTimes(2) }, { timeout: 4_000 })
      expect(JSON.stringify(conn.request.mock.calls[1])).toContain('mini')
    } finally {
      stop()
    }
  })
})

describe('sign-in default models', () => {
  const SIGNED = `- id: agent-default-model
  config:
    provider: deepseek-account
    model: deepseek-flash
    reasoningEffort: low
`
  const GRANT = { kind: 'grant', payload: { version: 1, token: 'dsh_test', issuer: 'https://platform.deepseek.com' } }
  const DEVICE = { kind: 'grant', payload: { id: 'device-1' } }
  const ACCOUNT: AccountCredentials = {
    'deepseek-account-platform/default': GRANT,
    'deepseek-account-platform/device': DEVICE,
  }
  const CREDENTIALS = `version: 1
refs:
  DEEPSEEK_API_KEY: sk-test
records:
  deepseek-account-platform/default:
    kind: grant
    payload:
      version: 1
      token: dsh_test
      issuer: https://platform.deepseek.com
  deepseek-account-platform/device:
    kind: grant
    payload:
      id: device-1
  client-connection/browser-session:
    kind: grant
    payload:
      secret: keep-this-on-this-machine
`

  it('keeps a sign-in default in the model patch and carries only its DeepSeek account records', async () => {
    const dir = home(SIGNED)
    writeFileSync(join(dir, '.credentials.yaml'), CREDENTIALS)
    const setup = await readModelSetup(dir, 'desktop')
    expect(setup.account).toEqual({ provider: 'deepseek-account', model: 'deepseek-flash', credentials: ACCOUNT })
    expect(setup.patch).toContain('deepseek-account')
    expect(setup.keyNames).toEqual([])
    expect(JSON.stringify(setup)).not.toContain('browser-session')
  })

  it('keeps the sign-in default but names no credentials when this machine is not signed in', async () => {
    const setup = await readModelSetup(home(SIGNED), 'desktop')
    expect(setup.account).toEqual({ provider: 'deepseek-account', model: 'deepseek-flash' })
    expect(setup.patch).toContain('deepseek-account')
  })

  it('adds the built-in DeepSeek API key to a profile that relies on the base default model', async () => {
    const dir = home()
    writeFileSync(join(dir, '.credentials.yaml'), 'refs:\n  DEEPSEEK_API_KEY: sk-test\n')
    const setup = await readModelSetup(dir, 'desktop')
    expect(setup.keyNames).toEqual(['NEARAI_API_KEY', 'INKLING_LOCAL_API_KEY', 'DEEPSEEK_API_KEY'])
    expect(setup.account).toBeUndefined()
  })

  it('merges account records into a host credentials file without disturbing its other content', () => {
    const original = '# host side\nversion: 1\nrefs:\n  OTHER: keep\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      secret: keep\n'
    const merged = mergeAccountCredentials(original, ACCOUNT)
    expect(merged).toContain('# host side')
    expect(merged).toContain('OTHER: keep')
    expect(merged).toContain('client-connection/browser-session')
    expect(merged).not.toContain('keep-this-on-this-machine')
    const parsed = parse(merged) as { records?: Record<string, unknown> }
    expect(parsed.records?.['deepseek-account-platform/default']).toEqual(GRANT)
    expect(parsed.records?.['deepseek-account-platform/device']).toEqual(DEVICE)
    expect(parse(mergeAccountCredentials(merged, ACCOUNT))).toEqual(parsed)
    expect(mergeAccountCredentials('', ACCOUNT)).toContain('deepseek-account-platform/default')
  })

  it('stores account credentials on the host once, leaving an identical record untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'host-account-'))
    const stored = new Map<string, unknown>()
    const modifyRecord = vi.fn(async (key: string, mutate: (current: unknown) => Promise<unknown>) => {
      const next = await mutate(stored.get(key))
      if (next !== undefined) stored.set(key, next)
      return stored.get(key)
    })
    const companion = { socket: '/s', version: '1' }
    await applyModels(dir, companion, '- id: a\n', [], { credentials: ACCOUNT, store: { modifyRecord } })
    expect(stored.get('deepseek-account-platform/default')).toEqual(GRANT)
    expect(stored.get('deepseek-account-platform/device')).toEqual(DEVICE)
    expect(modifyRecord).toHaveBeenCalledTimes(2)
    await applyModels(dir, companion, '- id: a\n', [], { credentials: ACCOUNT, store: { modifyRecord } })
    expect(modifyRecord).toHaveBeenCalledTimes(4)
    expect(stored.get('deepseek-account-platform/default')).toEqual(GRANT)
  })

  it('sends sign-in records with the models, and warns once when this machine has none stored', async () => {
    const dir = home(SIGNED)
    const warnings: string[] = []
    const conn = { request: vi.fn(async () => ({ changed: true, missingKeys: [] })), onState: () => () => undefined }
    const sync = new ModelSync('box', conn as never, dir, 'desktop', () => undefined, (m) => { warnings.push(m) })
    await sync.sync()
    await sync.sync()
    expect(conn.request).toHaveBeenCalledWith('models.sync', { patch: (await readModelSetup(dir, 'desktop')).patch, keys: [] })
    expect(warnings.filter((m) => m.includes('sign-in'))).toHaveLength(1)
    expect(warnings[0]).toContain('none stored')
    writeFileSync(join(dir, '.credentials.yaml'), CREDENTIALS)
    await sync.sync()
    expect(conn.request).toHaveBeenLastCalledWith('models.sync', { patch: (await readModelSetup(dir, 'desktop')).patch, keys: [], account: ACCOUNT })
  })

  it('syncs when the credentials file changes', async () => {
    const dir = home(SIGNED)
    const listeners = new Set<(state: string) => void>()
    const conn = { request: vi.fn(async () => ({ changed: false, missingKeys: [] })), onState: (listener: (state: string) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } } }
    const stop = new ModelSync('box', conn as never, dir, 'desktop', () => undefined, () => undefined).start()
    try {
      for (const listener of listeners) listener('connected')
      await vi.waitFor(() => { expect(conn.request).toHaveBeenCalledTimes(1) })
      writeFileSync(join(dir, '.credentials.yaml'), CREDENTIALS)
      await vi.waitFor(() => { expect(conn.request).toHaveBeenCalledTimes(2) }, { timeout: 4_000 })
      expect(JSON.stringify(conn.request.mock.calls[1])).toContain('deepseek-account-platform/default')
    } finally {
      stop()
    }
  })
})
