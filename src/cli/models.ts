/**
 * The user's model setup on this machine, carried to the host: the provider
 * rows of a DSH profile's patch (which models, which endpoints, which key
 * names) and the keys those rows name. Keys leave this machine only after
 * the user agrees, and go to the host's DSH home only.
 *
 * @module dsh-remote-companion/cli/models
 */

import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isMap, parse, parseDocument, stringify } from 'yaml'
import { parseEntries, providerRows, YAML_OPTIONS, type Entry } from './profile.ts'

/** Key names the provider rows read (`apiKeyEnv`), in order, without duplicates. */
export function keyNames(rows: readonly Entry[]): string[] {
  const names: string[] = []
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return }
    if (typeof value !== 'object' || value === null) return
    for (const [key, inner] of Object.entries(value)) {
      if (key === 'apiKeyEnv' && typeof inner === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(inner) && !names.includes(inner)) names.push(inner)
      else visit(inner)
    }
  }
  visit(rows)
  return names
}

/** Providers whose models come from a DeepSeek account sign-in. */
const SIGN_IN_PROVIDER = 'deepseek-account'

/** The provider/model of an `agent-default-model` row, if it names one. */
function defaultModel(row: Entry): { provider: string; model: string } | undefined {
  const config = row.config as { provider?: unknown; model?: unknown } | undefined
  if (typeof config?.provider !== 'string' || typeof config.model !== 'string') return undefined
  return { provider: config.provider, model: config.model }
}

/** The credential record keys DSH's DeepSeek account provider reads. */
export const ACCOUNT_RECORD_KEYS = ['deepseek-account-platform/default', 'deepseek-account-platform/device'] as const
const ACCOUNT_DEFAULT_KEY = ACCOUNT_RECORD_KEYS[0]

export interface AccountRecord {
  kind: 'grant'
  payload: Record<string, unknown>
}

/** The DeepSeek account credential records to carry to a host, by record key. */
export type AccountCredentials = Record<string, AccountRecord>

export interface AccountDefault {
  provider: string
  model: string
  /** Absent when this machine has no DeepSeek account sign-in. */
  credentials?: AccountCredentials
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Keep only the DeepSeek account grant and device records from a credentials
 * file's `records`; every other record stays on this machine.
 */
export function accountCredentials(records: unknown): AccountCredentials | undefined {
  if (!isRecord(records)) return undefined
  const found: AccountCredentials = {}
  for (const key of ACCOUNT_RECORD_KEYS) {
    const record = records[key]
    if (!isRecord(record) || record.kind !== 'grant' || !isRecord(record.payload)) continue
    found[key] = JSON.parse(JSON.stringify({ kind: 'grant', payload: record.payload })) as AccountRecord
  }
  // A device record alone is not a sign-in: the account provider needs the default grant.
  if (found[ACCOUNT_DEFAULT_KEY] === undefined) return undefined
  return found
}

/** The DeepSeek account records in `<DSH home>/.credentials.yaml`, if this machine is signed in. */
export async function readAccountCredentials(home: string): Promise<AccountCredentials | undefined> {
  const path = join(home, '.credentials.yaml')
  if (!existsSync(path)) return undefined
  try {
    const parsed = parse(await readFile(path, 'utf8')) as unknown
    return isRecord(parsed) ? accountCredentials(parsed.records) : undefined
  } catch {
    return undefined
  }
}

/**
 * Merge DeepSeek account records into the host's credentials file text,
 * leaving its other records, refs and comments alone.
 */
export function mergeAccountCredentials(text: string, records: AccountCredentials): string {
  const doc = parseDocument(text)
  if (doc.errors.length > 0) throw new Error(`unexpected credentials file: ${doc.errors[0]?.message ?? 'invalid YAML'}`)
  if (doc.contents === null) (doc as unknown as { contents: unknown }).contents = doc.createNode({ version: 1, records: {} })
  if (!isMap(doc.contents)) throw new Error('unexpected credentials file: it is not a mapping')
  if (doc.get('version') === undefined) doc.set('version', 1)
  if (doc.get('records') === undefined) doc.set('records', doc.createNode({}))
  for (const [key, record] of Object.entries(records)) doc.setIn(['records', key], record)
  return doc.toString()
}

/**
 * Whether the rows rely on the built-in DeepSeek API-key provider without
 * naming its key. DSH's base profile makes `deepseek-official` the default
 * when no default model row is sent, and that provider reads `DEEPSEEK_API_KEY`.
 */
function needsDeepSeekKey(rows: readonly Entry[]): boolean {
  const defaultRow = rows.find((row) => row.id === 'agent-default-model')
  const provider = defaultRow === undefined ? 'deepseek-official' : defaultModel(defaultRow)?.provider
  if (provider !== 'deepseek-official') return false
  const deepSeek = rows.find((row) => row.id === 'llm-deepseek')
  const config = deepSeek?.config as { apiKeyEnv?: unknown } | undefined
  return typeof config?.apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(config.apiKeyEnv)
}

export interface ModelSetup {
  /** The source profile's model rows, as written to the host. */
  rows: Entry[]
  patch: string
  keyNames: string[]
  /** The default model, when it signs in with a DeepSeek account, and that sign-in's records. */
  account?: AccountDefault
}

/** The model rows of `<DSH home>/profiles/<profile>/cordis.patch.yml`. */
export async function readModelSetup(home: string, profile: string): Promise<ModelSetup> {
  const path = join(home, 'profiles', profile, 'cordis.patch.yml')
  const rows = existsSync(path) ? providerRows(parseEntries(await readFile(path, 'utf8'))) : []
  const patch = `# Model settings kept in step with your DSH by dsh-remote-companion; change them there, not here.\n${rows.length === 0 ? '[]\n' : stringify(rows, { ...YAML_OPTIONS, lineWidth: 0 })}`
  const names = keyNames(rows)
  // The base provider's `apiKeyEnv` is not written in the profile patch, so
  // only offer DEEPSEEK_API_KEY when this machine actually stores it.
  if (needsDeepSeekKey(rows) && !names.includes('DEEPSEEK_API_KEY')) {
    const stored = await readKeys(home, ['DEEPSEEK_API_KEY'])
    if ('DEEPSEEK_API_KEY' in stored) names.push('DEEPSEEK_API_KEY')
  }
  const selected = rows.find((row) => row.id === 'agent-default-model')
  const model = selected === undefined ? undefined : defaultModel(selected)
  if (model?.provider !== SIGN_IN_PROVIDER) return { rows, patch, keyNames: names }
  const credentials = await readAccountCredentials(home)
  return credentials === undefined
    ? { rows, patch, keyNames: names, account: { provider: model.provider, model: model.model } }
    : { rows, patch, keyNames: names, account: { provider: model.provider, model: model.model, credentials } }
}

/** The stored values of the named keys in `<DSH home>/.credentials.yaml` (and the environment). */
export async function readKeys(home: string, names: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<Record<string, string>> {
  const path = join(home, '.credentials.yaml')
  let refs: Record<string, unknown> = {}
  if (existsSync(path)) {
    const parsed = parse(await readFile(path, 'utf8')) as { refs?: Record<string, unknown> } | null
    refs = parsed?.refs ?? {}
  }
  const found: Record<string, string> = {}
  for (const name of names) {
    const stored = refs[name]
    const value = typeof stored === 'string' && stored !== '' ? stored : env[name]
    if (typeof value === 'string' && value !== '') found[name] = value
  }
  return found
}
