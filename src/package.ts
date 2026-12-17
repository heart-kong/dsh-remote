/**
 * Packing a package folder the way npm would: its `files`, plus package.json,
 * README and LICENSE, as a gzipped tar under `package/`. This is also how the
 * host's plugins are sent, and how `dsh-remote-companion setup` packs this package for
 * the host, so it needs no npm or pnpm on this machine.
 *
 * @module dsh-remote-companion/package
 */

import { createHash } from 'node:crypto'
import { glob, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { gzipSync } from 'node:zlib'

/** The files npm would pack from a package folder: `files` (or everything), plus package.json, README and LICENSE. */
export async function packageFiles(dir: string): Promise<string[]> {
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { files?: string[] }
  const found = new Set<string>(['package.json'])
  const ignored = (path: string): boolean => path.split('/').some((part) => part === 'node_modules' || part === '.git')
  const addTree = async (rel: string): Promise<void> => {
    const full = join(dir, rel)
    const info = await stat(full).catch(() => undefined)
    if (info === undefined || ignored(rel)) return
    if (info.isFile()) { found.add(rel); return }
    if (!info.isDirectory()) return
    for (const name of await readdir(full)) await addTree(rel === '' ? name : `${rel}/${name}`)
  }
  if (manifest.files === undefined) await addTree('')
  else {
    for (const pattern of manifest.files) {
      const clean = pattern.replace(/^\.\//, '').replace(/\/$/, '')
      if (!/[*?[{]/.test(clean)) { await addTree(clean); continue }
      for await (const match of glob(clean, { cwd: dir })) await addTree(match.split(sep).join('/'))
    }
  }
  for (const name of await readdir(dir)) if (/^(?:readme|license|licence)(?:\.|$)/i.test(name)) found.add(name)
  return [...found].filter((path) => !ignored(path)).sort()
}

/** A package folder's files and a hash of their paths and contents. */
export async function packageContents(dir: string): Promise<{ hash: string; files: Array<{ path: string; data: Buffer; mode: number }> }> {
  const real = await realpath(dir)
  const hash = createHash('sha256')
  const files: Array<{ path: string; data: Buffer; mode: number }> = []
  for (const path of await packageFiles(real)) {
    const full = join(real, path)
    const data = await readFile(full)
    const mode = (await stat(full)).mode & 0o111 ? 0o755 : 0o644
    hash.update(path).update('\0').update(data).update('\0')
    files.push({ path, data, mode })
  }
  return { hash: hash.digest('hex'), files }
}

/** A gzipped tar of files under `package/`, the layout npm and pnpm install from. */
export function tarball(files: ReadonlyArray<{ path: string; data: Buffer; mode: number }>): Buffer {
  const blocks: Buffer[] = []
  for (const file of files) {
    const name = `package/${file.path}`
    const header = Buffer.alloc(512)
    let prefix = ''
    let base = name
    if (Buffer.byteLength(name) > 100) {
      const cut = name.lastIndexOf('/', 155)
      prefix = name.slice(0, cut)
      base = name.slice(cut + 1)
      if (Buffer.byteLength(base) > 100 || Buffer.byteLength(prefix) > 155) throw new Error(`path too long to pack: ${file.path}`)
    }
    header.write(base, 0, 100, 'utf8')
    header.write(`${file.mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii')
    header.write('0000000\0', 116, 8, 'ascii')
    header.write(`${file.data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii')
    header.write('        ', 148, 8, 'ascii')
    header.write('0', 156, 1, 'ascii')
    header.write('ustar\0', 257, 6, 'ascii')
    header.write('00', 263, 2, 'ascii')
    header.write(prefix, 345, 155, 'utf8')
    let sum = 0
    for (const byte of header) sum += byte
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
    blocks.push(header, file.data)
    const pad = (512 - (file.data.length % 512)) % 512
    if (pad > 0) blocks.push(Buffer.alloc(pad))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks))
}
