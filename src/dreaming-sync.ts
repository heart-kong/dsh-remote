/**
 * dsh-dreaming's memory on a host. This machine is the one dreamer: it
 * reads every conversation, a host's through their mirrors, and keeps memory
 * per folder under `<root>/stores/ws-<sha1(cwd)>`. A host conversation's
 * agent loop runs on the host and loads memory for the host's folder, so the
 * host gets this machine's global memory and the memory of each of its
 * folders, filed under the host's folder (a mirror's folder here is a
 * placeholder for it). The host's dsh-dreaming does not dream (plugin sync
 * turns its automatic dreams off) and follows these files as they change.
 *
 * Only what the host lacks is sent, in small pieces, one after the other:
 * everything else dsh-remote-companion does uses the same connection, and one large
 * message on a slow link holds up the chats and SSH's own keepalive, which
 * then ends the connection. Pieces that arrived are kept, so a transfer that
 * was cut off goes on where it stopped.
 *
 * @module dsh-remote-companion/dreaming-sync
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { HostConnection } from './connection.ts'

export interface MemoryStoreCopy {
  key: string
  /** Hash of the files below, to skip unchanged stores. */
  hash: string
  files: Array<{ path: string; data: string }>
}

/** dsh-dreaming's store key for a folder. */
export function storeKey(cwd: string): string {
  return `ws-${createHash('sha1').update(cwd).digest('hex').slice(0, 12)}`
}

async function walk(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = []
  for (const name of (await readdir(join(dir, rel))).sort()) {
    const path = rel === '' ? name : `${rel}/${name}`
    const info = await stat(join(dir, path))
    if (info.isDirectory()) out.push(...await walk(dir, path))
    else if (info.isFile() && !name.endsWith('.tmp')) out.push(path)
  }
  return out
}

/**
 * The stores a host gets: `global`, and each store of a placeholder folder
 * of this host, re-filed under the host's folder.
 * @param folders - placeholder folder here → host folder.
 */
export async function readMemoryCopies(root: string, folders: ReadonlyMap<string, string>): Promise<MemoryStoreCopy[]> {
  const stores = join(root, 'stores')
  if (!existsSync(stores)) return []
  const copies: MemoryStoreCopy[] = []
  for (const name of (await readdir(stores)).sort()) {
    const dir = join(stores, name)
    if (!(await stat(dir)).isDirectory()) continue
    let target: { key: string; cwd?: string } | undefined
    if (name === 'global') target = { key: 'global' }
    else {
      const meta = existsSync(join(dir, 'store.json')) ? JSON.parse(await readFile(join(dir, 'store.json'), 'utf8')) as { cwd?: string } : {}
      const remote = meta.cwd === undefined ? undefined : folders.get(meta.cwd)
      if (remote !== undefined) target = { key: storeKey(remote), cwd: remote }
    }
    if (target === undefined) continue
    const hash = createHash('sha256').update(target.key)
    const files: MemoryStoreCopy['files'] = []
    for (const path of await walk(dir)) {
      let data = await readFile(join(dir, path))
      if (path === 'store.json') data = Buffer.from(`${JSON.stringify({ ...JSON.parse(data.toString('utf8')) as object, key: target.key, ...(target.cwd === undefined ? {} : { cwd: target.cwd }) }, null, 2)}\n`)
      hash.update(path).update('\0').update(data).update('\0')
      files.push({ path, data: data.toString('base64') })
    }
    copies.push({ key: target.key, hash: hash.digest('hex'), files })
  }
  return copies
}

/**
 * Placeholder folder here → host folder, for every host folder known here:
 * those the mirror opened (`foldersFile`, placeholder → host folder) and those
 * named by the host's history read or this machine's SSH chats there
 * (`historyFolders`, `history/folders.json`: host
 * folder → placeholder). The mirror's entries win.
 */
export function hostFolders(foldersFile: string, historyFolders?: string): Map<string, string> {
  const folders = new Map<string, string>()
  const read = (file: string | undefined): Record<string, string> => {
    try {
      if (file !== undefined && existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as Record<string, string>
    } catch { /* none yet, or half written */ }
    return {}
  }
  for (const [hostCwd, placeholder] of Object.entries(read(historyFolders))) {
    if (typeof placeholder === 'string') folders.set(placeholder, hostCwd)
  }
  for (const [placeholder, hostCwd] of Object.entries(read(foldersFile))) {
    if (typeof hostCwd === 'string') folders.set(placeholder, hostCwd)
  }
  return folders
}

const safeKey = (key: string): boolean => key === 'global' || /^ws-[0-9a-f]{12}$/.test(key)
const safePath = (path: string): boolean => path !== '' && !path.startsWith('/') && path.split('/').every((part) => part !== '' && part !== '.' && part !== '..')

/**
 * On the host: make `<root>/stores` hold these copies. Stores synced before
 * and no longer sent are removed; stores the host made itself are left alone.
 */
export async function applyMemory(root: string, stateFile: string, copies: readonly MemoryStoreCopy[]): Promise<{ changed: string[]; removed: string[] }> {
  const state = existsSync(stateFile) ? JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, string> : {}
  const stores = join(root, 'stores')
  await mkdir(stores, { recursive: true, mode: 0o700 })
  const changed: string[] = []
  for (const copy of copies) {
    if (!safeKey(copy.key) || !copy.files.every((file) => safePath(file.path))) throw new Error(`dreaming.sync: bad store ${copy.key}`)
    const target = join(stores, copy.key)
    if (state[copy.key] === copy.hash && existsSync(target)) continue
    // Whole store at once: a reader never sees half a copy.
    const next = `${target}.sync-tmp`
    await rm(next, { recursive: true, force: true })
    for (const file of copy.files) {
      const path = join(next, file.path)
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await writeFile(path, Buffer.from(file.data, 'base64'), { mode: 0o600 })
    }
    const old = `${target}.sync-old`
    await rm(old, { recursive: true, force: true })
    if (existsSync(target)) await rename(target, old)
    await rename(next, target)
    await rm(old, { recursive: true, force: true })
    state[copy.key] = copy.hash
    changed.push(copy.key)
  }
  const sent = new Set(copies.map((copy) => copy.key))
  const removed: string[] = []
  for (const key of Object.keys(state)) {
    if (sent.has(key)) continue
    if (safeKey(key)) await rm(join(stores, key), { recursive: true, force: true })
    delete state[key]
    removed.push(key)
  }
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
  await writeFile(`${stateFile}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(`${stateFile}.tmp`, stateFile)
  return { changed, removed }
}

/** One file of a store, by content. */
export interface MemoryFile { path: string; sha256: string }

export interface MemoryPiece {
  key: string
  /** The finished store's hash, as in {@link MemoryStoreCopy}. */
  hash: string
  /** Every file of the finished store. */
  files: MemoryFile[]
  /** Contents of some of them (path → base64). */
  data: Record<string, string>
}

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

async function readState(stateFile: string): Promise<Record<string, string>> {
  return existsSync(stateFile) ? JSON.parse(await readFile(stateFile, 'utf8')) as Record<string, string> : {}
}

async function writeState(stateFile: string, state: Record<string, string>): Promise<void> {
  await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
  await writeFile(`${stateFile}.tmp`, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  await rename(`${stateFile}.tmp`, stateFile)
}

/** On the host: the synced stores it has, by hash. */
export async function memoryHashes(root: string, stateFile: string): Promise<Record<string, string>> {
  const state = await readState(stateFile)
  return Object.fromEntries(Object.entries(state).filter(([key]) => safeKey(key) && existsSync(join(root, 'stores', key))))
}

/**
 * On the host: take one piece of a store. Returns the files still missing;
 * with none missing, the store is replaced as a whole. Files it already has,
 * from the store as it is or from earlier pieces, are not asked for again.
 */
export async function receiveMemory(root: string, stateFile: string, piece: MemoryPiece): Promise<{ need: string[] }> {
  const { key, hash, files, data } = piece
  if (!safeKey(key) || !files.every((file) => safePath(file.path)) || !Object.keys(data).every(safePath)) throw new Error(`dreaming.put: bad store ${key}`)
  const target = join(root, 'stores', key)
  const incoming = join(dirname(stateFile), 'incoming', key)
  for (const [path, content] of Object.entries(data)) {
    const to = join(incoming, path)
    await mkdir(dirname(to), { recursive: true, mode: 0o700 })
    await writeFile(to, Buffer.from(content, 'base64'), { mode: 0o600 })
  }
  const found = new Map<string, Buffer>()
  const need: string[] = []
  for (const file of files) {
    for (const dir of [incoming, target]) {
      const content = await readFile(join(dir, file.path)).catch(() => undefined)
      if (content === undefined || sha256(content) !== file.sha256) continue
      found.set(file.path, content)
      break
    }
    if (!found.has(file.path)) need.push(file.path)
  }
  if (need.length > 0) return { need }
  // Whole store at once: a reader never sees half a copy. Not built in `stores`, where it would count as one.
  const next = join(dirname(stateFile), 'incoming', `${key}.next`)
  const old = join(dirname(stateFile), 'incoming', `${key}.old`)
  await rm(next, { recursive: true, force: true })
  await rm(old, { recursive: true, force: true })
  await mkdir(next, { recursive: true, mode: 0o700 })
  for (const [path, content] of found) {
    const to = join(next, path)
    await mkdir(dirname(to), { recursive: true, mode: 0o700 })
    await writeFile(to, content, { mode: 0o600 })
  }
  await mkdir(dirname(target), { recursive: true, mode: 0o700 })
  if (existsSync(target)) await rename(target, old)
  await rename(next, target)
  await rm(old, { recursive: true, force: true })
  await rm(incoming, { recursive: true, force: true })
  await writeState(stateFile, { ...await readState(stateFile), [key]: hash })
  return { need: [] }
}

/** On the host: drop the synced stores that are not among `keys`. Stores the host made itself are left alone. */
export async function keepMemory(root: string, stateFile: string, keys: readonly string[]): Promise<{ removed: string[] }> {
  const state = await readState(stateFile)
  const removed = Object.keys(state).filter((key) => !keys.includes(key))
  for (const key of removed) {
    if (safeKey(key)) await rm(join(root, 'stores', key), { recursive: true, force: true })
    delete state[key]
  }
  if (removed.length > 0) await writeState(stateFile, state)
  return { removed }
}

/** Contents sent in one piece: about a second on a slow relayed connection. */
export const PIECE_BYTES = 128 * 1024

/** Here: bring one store on the host up to date. */
export async function sendMemory(connection: Pick<HostConnection, 'request'>, copy: MemoryStoreCopy): Promise<void> {
  const contents = new Map(copy.files.map((file) => [file.path, file.data]))
  const files = copy.files.map((file): MemoryFile => ({ path: file.path, sha256: sha256(Buffer.from(file.data, 'base64')) }))
  let data: Record<string, string> = {}
  let left = Infinity
  for (;;) {
    const { need } = await connection.request('dreaming.put', { key: copy.key, hash: copy.hash, files, data })
    if (need.length === 0) return
    if (need.length >= left) throw new Error(`the host did not keep the files of ${copy.key}`)
    left = need.length
    data = {}
    let size = 0
    for (const path of need) {
      const content = contents.get(path)
      if (content === undefined) throw new Error(`the host asked for ${path}, which is not in ${copy.key}`)
      if (size > 0 && size + content.length > PIECE_BYTES) break
      data[path] = content
      size += content.length
    }
  }
}

/** Here: sends this machine's memory to one host while dsh-dreaming is synced there. */
export class DreamingSync {
  private watcher: FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> = Promise.resolve()
  private root: string | undefined

  constructor(
    private readonly alias: string,
    private readonly connection: HostConnection,
    /** The file mirror keeps placeholder → host folder in. */
    private readonly foldersFile: string,
    private readonly log: (message: string) => void,
    private readonly warn: (message: string) => void,
    /** The file the history run keeps host folder → placeholder in (history.ts). */
    private readonly historyFolders?: string,
  ) {}

  /** Send the memory again now (a host folder became known). */
  refresh(): Promise<void> {
    return this.root === undefined ? Promise.resolve() : this.now()
  }

  /** Follow `root` (dsh-dreaming's memory here), or stop following when undefined; resolves after sending it once. */
  async follow(root: string | undefined): Promise<void> {
    if (root === this.root) { await this.now(); return }
    this.watcher?.close()
    this.watcher = undefined
    this.root = root
    if (root === undefined) return
    try {
      this.watcher = watch(join(root, 'stores'), { recursive: true }, (_event, name) => {
        if (name !== null && /(?:^|[\\/])(?:HEAD|store\.json)$|^[^\\/]+$/.test(name.toString())) this.schedule(5_000)
      })
      this.watcher.on('error', () => undefined)
    } catch (error) {
      this.warn(`${this.alias}: not following memory changes in ${root}: ${error instanceof Error ? error.message : String(error)}`)
    }
    await this.now()
  }

  private now(): Promise<void> {
    this.running = this.running.then(async () => { await this.sync() }).catch(() => undefined)
    return this.running
  }

  stop(): void {
    this.watcher?.close()
    if (this.timer !== undefined) clearTimeout(this.timer)
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.running.then(async () => { await this.sync() }).catch(() => undefined)
    }, delay)
    this.timer.unref?.()
  }

  /** Send what the host lacks. A host not updated yet knows only the whole copy. */
  private async send(copies: readonly MemoryStoreCopy[]): Promise<{ changed: string[]; removed: string[] }> {
    let have: Record<string, string>
    try {
      have = (await this.connection.request('dreaming.have', {})).stores
    } catch (error) {
      if (!/unknown method/.test(error instanceof Error ? error.message : '')) throw error
      return this.connection.request('dreaming.sync', { stores: [...copies] })
    }
    const changed: string[] = []
    for (const copy of copies) {
      if (have[copy.key] === copy.hash) continue
      await sendMemory(this.connection, copy)
      changed.push(copy.key)
    }
    const { removed } = await this.connection.request('dreaming.keep', { keys: copies.map((copy) => copy.key) })
    return { changed, removed }
  }

  async sync(): Promise<void> {
    const root = this.root
    if (root === undefined || this.connection.state !== 'connected') return
    const folders = hostFolders(this.foldersFile, this.historyFolders)
    try {
      const copies = await readMemoryCopies(root, folders)
      const result = await this.send(copies)
      if (result.changed.length > 0 || result.removed.length > 0) this.log(`${this.alias}: memory updated (${[...result.changed, ...result.removed.map((key) => `-${key}`)].join(', ')})`)
    } catch (error) {
      this.warn(`${this.alias}: could not update its memory: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}
