/**
 * This machine's side of setup: the desktop plugin's config in a DSH
 * profile's patch (one `dsh-remote-companion` row with its host list), and a packed
 * tarball of this package to install on hosts.
 *
 * The patch file is edited as a YAML document, so the user's other rows and
 * comments stay exactly as they were.
 *
 * @module dsh-remote-companion/cli/app
 */

import { existsSync } from 'node:fs'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMap, isSeq, parseDocument, YAMLSeq, type Document, type YAMLMap } from 'yaml'
import { packageContents, tarball } from '../package.ts'
import { YAML_OPTIONS } from './profile.ts'

export const PLUGIN_ROW_ID = 'dsh-remote-companion'
export const PLUGIN_NAME = 'dsh-remote-companion'

export interface AppHost {
  alias: string
  socket: string
  /** The profile whose models the host follows. */
  modelsFrom?: string
}

/** Patch text with `host` added to (or replaced in) the dsh-remote-companion row's host list. */
export function withHost(text: string, host: AppHost): string {
  const doc = parseDocument(text.trim() === '' ? '[]\n' : text, YAML_OPTIONS) as unknown as Document
  if (doc.contents === null || doc.contents === undefined) doc.contents = new YAMLSeq()
  const list = doc.contents as unknown
  if (!isSeq(list)) throw new Error('the profile patch is not a YAML list')
  const items = list.items as unknown[]
  let row = items.find((item) => isMap(item) && item.get('id') === PLUGIN_ROW_ID) as YAMLMap | undefined
  if (row === undefined) {
    row = doc.createNode({ id: PLUGIN_ROW_ID, name: PLUGIN_NAME, config: { hosts: [] } }) as unknown as YAMLMap
    items.push(row)
  }
  const current = (row.getIn(['config', 'hosts']) as YAMLSeq | undefined)?.toJSON() as AppHost[] | undefined
  // Settings the user gave the host (shareBrowser, pluginsExcept, …) stay when setup or upgrade runs again.
  const known = (current ?? []).find((entry) => entry.alias === host.alias)
  const hosts = (current ?? []).filter((entry) => entry.alias !== host.alias)
  hosts.push({ ...known, ...host })
  row.setIn(['config', 'hosts'], doc.createNode(hosts))
  return doc.toString({ lineWidth: 0 })
}

/** A host's on/off settings in the app's config; off is the default and is not written. */
export type HostSwitch = 'shareBrowser' | 'quitWithApp'

/** Patch text with one of the host's settings turned on or off. */
export function withHostSwitch(text: string, alias: string, name: HostSwitch, on: boolean): string {
  const doc = parseDocument(text, YAML_OPTIONS) as unknown as Document
  const list = doc.contents as unknown
  const row = isSeq(list) ? (list.items as unknown[]).find((item) => isMap(item) && item.get('id') === PLUGIN_ROW_ID) as YAMLMap | undefined : undefined
  const hosts = row?.getIn(['config', 'hosts']) as YAMLSeq | undefined
  const entry = hosts?.items.find((item) => isMap(item) && item.get('alias') === alias) as YAMLMap | undefined
  if (entry === undefined) throw new Error(`${alias} is not set up; run \`dsh-remote-companion setup ${alias}\``)
  if (on) entry.set(name, true)
  else entry.delete(name)
  return doc.toString({ lineWidth: 0 })
}

export async function switchInProfile(home: string, profile: string, alias: string, name: HostSwitch, on: boolean): Promise<void> {
  const path = join(home, 'profiles', profile, 'cordis.patch.yml')
  await writeFile(path, withHostSwitch(existsSync(path) ? await readFile(path, 'utf8') : '', alias, name, on))
}

/** Whether the host's DSH runs only with the app, as the profile says. */
export async function quitsWithApp(home: string, profile: string, alias: string): Promise<boolean> {
  const path = join(home, 'profiles', profile, 'cordis.patch.yml')
  if (!existsSync(path)) return false
  const rows = (parseDocument(await readFile(path, 'utf8'), YAML_OPTIONS) as unknown as Document).toJS() as Array<{ id?: string; config?: { hosts?: Array<{ alias: string; quitWithApp?: boolean }> } }> | null
  return rows?.find((row) => row.id === PLUGIN_ROW_ID)?.config?.hosts?.find((host) => host.alias === alias)?.quitWithApp === true
}

/** Patch text without `alias` in the dsh-remote-companion row. */
export function withoutHost(text: string, alias: string): string {
  const doc = parseDocument(text, YAML_OPTIONS) as unknown as Document
  const list = doc.contents as unknown
  if (!isSeq(list)) return text
  const row = (list.items as unknown[]).find((item) => isMap(item) && item.get('id') === PLUGIN_ROW_ID) as YAMLMap | undefined
  if (row === undefined) return text
  const hosts = ((row.getIn(['config', 'hosts']) as YAMLSeq | undefined)?.toJSON() as AppHost[] | undefined ?? []).filter((entry) => entry.alias !== alias)
  row.setIn(['config', 'hosts'], doc.createNode(hosts))
  return doc.toString({ lineWidth: 0 })
}

export async function addHostToProfile(home: string, profile: string, host: AppHost): Promise<string> {
  const path = join(home, 'profiles', profile, 'cordis.patch.yml')
  if (!existsSync(join(home, 'profiles', profile))) throw new Error(`no DSH profile "${profile}" in ${home}`)
  const text = existsSync(path) ? await readFile(path, 'utf8') : ''
  await writeFile(path, withHost(text, host))
  return path
}

export async function removeHostFromProfile(home: string, profile: string, alias: string): Promise<void> {
  const path = join(home, 'profiles', profile, 'cordis.patch.yml')
  if (!existsSync(path)) return
  await writeFile(path, withoutHost(await readFile(path, 'utf8'), alias))
}

/** This package's root folder (where package.json is), from the running CLI. */
export function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  while (!existsSync(join(dir, 'package.json'))) {
    const parent = dirname(dir)
    if (parent === dir) throw new Error('could not find the dsh-remote-companion package folder')
    dir = parent
  }
  return dir
}

/**
 * Pack this package into a tarball for the host, without requiring npm or
 * pnpm on this machine: the same packer that sends this machine's plugins to
 * the host writes the tarball itself.
 */
export async function packSelf(): Promise<string> {
  const dir = packageRoot()
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { name: string; version: string }
  const out = await mkdtemp(join(tmpdir(), 'dsh-remote-companion-pack-'))
  const file = join(out, `${manifest.name.replace(/^@/, '').replace(/\//g, '-')}-${manifest.version}.tgz`)
  await writeFile(file, tarball((await packageContents(dir)).files))
  return file
}
