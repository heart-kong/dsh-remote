/**
 * Keeps a host's models in step with this machine's: this machine is the
 * source of truth. The host conversation's model picker lists this
 * machine's models, so the host's DSH must have the same ones.
 *
 * - Here, {@link ModelSync} sends the model rows of the source profile
 *   (`desktop` unless the host entry names another) on every connect and
 *   whenever that profile's patch changes. When its default model uses a
 *   DeepSeek account sign-in, the sign-in's credential records travel with
 *   them, and follow changes to the local credentials file.
 * - On the host, {@link applyModels} rewrites its `web` profile's patch only
 *   when the result differs; DSH hot-reloads a profile patch, so no restart.
 *   It stores the account credentials through DSH's credentials service.
 * - API keys never move here: the host reports which key names its models
 *   need but it does not hold, and the user copies them with consent
 *   (`dsh-remote-companion upgrade <alias> --copy-keys --keys …`).
 *
 * @module dsh-remote-companion/model-sync
 */

import { existsSync, watch, type FSWatcher } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { HostConnection } from './connection.ts'
import { readModelSetup, type AccountCredentials, type AccountRecord } from './cli/models.ts'
import { modelsSection, writeHostPatch } from './plugin-sync.ts'

/** The host's `web` profile patch: the model rows, then the companion's own row. */
export function composeHostPatch(modelPatch: string, socket: string, version: string, pluginRows = ''): string {
  const companion = [
    '- insert:',
    '    - id: dsh-remote-companion-host',
    "      name: 'dsh-remote-companion/host'",
    '      config:',
    `        socket: ${JSON.stringify(socket)}`,
    `        dshVersion: ${JSON.stringify(version)}`,
  ].join('\n')
  const models = modelPatch.replace(/^\[\]\n?$/m, '').trimEnd()
  const plugins = pluginRows.replace(/^\[\]\n?$/m, '').trimEnd()
  return `${models}\n${plugins === '' ? '' : `# Plugin settings kept in step with your DSH by dsh-remote-companion.\n${plugins}\n`}${companion}\n`
}

/** Key names set in a `.env` file's text (values are never read out). */
export function envKeyNames(text: string): string[] {
  return text.split('\n').map((line) => /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line)?.[1]).filter((name): name is string => name !== undefined)
}

export interface ModelsApplied {
  /** Whether the host's profile patch was rewritten. */
  changed: boolean
  /** Key names the models need that the host does not hold. */
  missingKeys: string[]
}

/** The host's DSH credentials service, as far as account sync needs it. */
export interface AccountCredentialStore {
  modifyRecord(key: string, mutate: (current: unknown) => Promise<unknown>): Promise<unknown>
}

function sameRecord(current: unknown, wanted: AccountRecord): boolean {
  if (current === undefined) return false
  try {
    return JSON.stringify(current) === JSON.stringify(wanted)
  } catch {
    return false
  }
}

/**
 * On the host: make the `web` profile's patch carry these model rows, and
 * store the DeepSeek account sign-in when the default model uses one.
 * @param home - the host DSH's home (`DSH_HOME`).
 */
export async function applyModels(
  home: string,
  companion: { socket: string; version: string },
  patch: string,
  keys: readonly string[],
  account?: { credentials: AccountCredentials; store: AccountCredentialStore },
): Promise<ModelsApplied> {
  // The model rows are one part of the host's patch; plugin sync keeps the other.
  const section = modelsSection(home)
  await mkdir(dirname(section), { recursive: true, mode: 0o700 })
  await writeFile(`${section}.tmp`, patch, { mode: 0o600 })
  await rename(`${section}.tmp`, section)
  const changed = await writeHostPatch(home, companion)
  if (account !== undefined) {
    for (const [key, record] of Object.entries(account.credentials)) {
      await account.store.modifyRecord(key, async (current) => sameRecord(current, record) ? undefined : record)
    }
  }
  const env = join(home, '.env')
  const held = new Set(existsSync(env) ? envKeyNames(await readFile(env, 'utf8')) : [])
  return { changed, missingKeys: keys.filter((name) => !held.has(name)) }
}

/** Here: sends this machine's models to one host on connect and on every change. */
export class ModelSync {
  private watcher: FSWatcher | undefined
  private accountWatcher: FSWatcher | undefined
  private timer: NodeJS.Timeout | undefined
  private running: Promise<void> = Promise.resolve()
  private reported = ''
  private reportedMissingAccount = false

  constructor(
    private readonly alias: string,
    private readonly connection: HostConnection,
    /** This machine's DSH home. */
    private readonly home: string,
    /** The profile whose models the host follows. */
    private readonly profile: string,
    private readonly log: (message: string) => void,
    private readonly warn: (message: string) => void,
  ) {}

  /** Follow the source profile; returns the disposer. */
  start(): () => void {
    const off = this.connection.onState((state) => { if (state === 'connected') this.schedule(0) })
    const dir = join(this.home, 'profiles', this.profile)
    try {
      // The directory, not the file: editors and DSH replace the file.
      this.watcher = watch(dir, (_event, name) => { if (name === 'cordis.patch.yml') this.schedule(1_000) })
      this.watcher.on('error', () => undefined)
    } catch (error) {
      this.warn(`${this.alias}: not following model changes in ${dir}: ${error instanceof Error ? error.message : String(error)}`)
    }
    try {
      // A sign-in or its refresh rewrites the credentials file; the host follows it too.
      this.accountWatcher = watch(this.home, (_event, name) => { if (name === '.credentials.yaml') this.schedule(1_000) })
      this.accountWatcher.on('error', () => undefined)
    } catch {
      // The profile watcher above is enough for model changes; account updates wait for the next connect.
    }
    return () => {
      off()
      this.watcher?.close()
      this.accountWatcher?.close()
      if (this.timer !== undefined) clearTimeout(this.timer)
    }
  }

  private schedule(delay: number): void {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.running = this.running.then(async () => { await this.sync() }).catch(() => undefined)
    }, delay)
    this.timer.unref?.()
  }

  /** Send the models once. */
  async sync(): Promise<ModelsApplied | undefined> {
    const setup = await readModelSetup(this.home, this.profile)
    // No models found is a missing or unreadable profile here, never a reason to empty the host's.
    if (setup.rows.length === 0) {
      this.warn(`${this.alias}: no model settings in the ${this.profile} profile here; its models are left as they are`)
      return undefined
    }
    const credentials = setup.account?.credentials
    let applied: ModelsApplied
    try {
      applied = await this.connection.request('models.sync', credentials === undefined
        ? { patch: setup.patch, keys: setup.keyNames }
        : { patch: setup.patch, keys: setup.keyNames, account: credentials })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.warn(`${this.alias}: could not update its models (${message}); \`dsh-remote-companion upgrade ${this.alias}\` updates the companion`)
      return undefined
    }
    if (applied.changed) this.log(`${this.alias}: models updated to match the ${this.profile} profile`)
    if (setup.account !== undefined && credentials === undefined) {
      if (!this.reportedMissingAccount) {
        this.reportedMissingAccount = true
        this.warn(`${this.alias}: the ${this.profile} profile's default model (${setup.account.provider} / ${setup.account.model}) uses a DeepSeek account sign-in, but this machine has none stored; sign in to DeepSeek here or choose an API-key model.`)
      }
    } else {
      this.reportedMissingAccount = false
    }
    const report = applied.missingKeys.join(',')
    if (report !== this.reported) {
      this.reported = report
      if (applied.missingKeys.length > 0) {
        this.warn(`${this.alias} has no ${applied.missingKeys.join(', ')}: its models that use ${applied.missingKeys.length === 1 ? 'it' : 'them'} fail there. \`dsh-remote-companion upgrade ${this.alias} --copy-keys --keys ${applied.missingKeys.join(',')}\` copies ${applied.missingKeys.length === 1 ? 'it' : 'them'}.`)
      }
    }
    return applied
  }
}
