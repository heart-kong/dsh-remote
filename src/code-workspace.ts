/**
 * VS Code `.code-workspace` support: read the folder list, aggregate the
 * folders into one real directory with symlinks / Windows junctions, and
 * write a root `AGENTS.md` that carries every repository's instructions into
 * the DSH agent's project context.
 *
 * The aggregate directory is the DSH workspace; the links point at the
 * original repositories, so edits and new files land in the originals. No
 * repository file is ever copied.
 *
 * @module dsh-remote-companion/code-workspace
 */

import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export interface CodeWorkspaceFolder {
  /** Name in the workspace file (or the folder's basename). */
  name: string
  /** Link name inside the aggregate directory. */
  link: string
  /** Absolute original folder path. */
  path: string
}

export interface CodeWorkspaceFailure {
  name: string
  path: string
  reason: string
}

export interface CodeWorkspaceInfo {
  /** The `.code-workspace` file. */
  file: string
  /** Workspace title (file name without `.code-workspace`). */
  title: string
  /** The aggregate directory registered as the DSH workspace. */
  path: string
  folders: CodeWorkspaceFolder[]
  failed: CodeWorkspaceFailure[]
}

const META = '.dsh-code-workspace.json'
const AGENTS = 'AGENTS.md'
const MAX_INSTRUCTION_FILES = 32
const MAX_INSTRUCTION_BYTES_PER_FILE = 16 * 1024
const MAX_INSTRUCTIONS_BYTES = 96 * 1024
const MAX_INSTRUCTION_DEPTH = 4

const ROOT_INSTRUCTIONS = ['AGENTS.md', 'AGENTS.override.md', 'CLAUDE.md', '.cursorrules', 'GEMINI.md', '.github/copilot-instructions.md']
const INSTRUCTION_NAMES = new Set(['agents.md', 'agents.override.md', 'claude.md', '.cursorrules', 'gemini.md'])
const SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'coverage',
  '.next', '.nuxt', '.turbo', '.cache', '.venv', 'venv', '__pycache__', '.idea', '.vscode', 'tmp',
])

/** Whether a path names a VS Code workspace file (by extension). */
export function isCodeWorkspacePath(path: string): boolean {
  return basename(path).toLowerCase().endsWith('.code-workspace')
}

/** Strip JSONC comments and trailing commas (string-aware). */
export function stripJsonc(text: string): string {
  const source = text.replace(/^\uFEFF/, '')
  let out = ''
  let inString = false
  let escaped = false
  let lineComment = false
  let blockComment = false
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!
    const next = source[i + 1]
    if (lineComment) {
      if (ch === '\n') { lineComment = false; out += ch }
      continue
    }
    if (blockComment) {
      if (ch === '*' && next === '/') { blockComment = false; i++ }
      continue
    }
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; out += ch; continue }
    if (ch === '/' && next === '/') { lineComment = true; i++; continue }
    if (ch === '/' && next === '*') { blockComment = true; i++; continue }
    out += ch
  }
  let clean = ''
  inString = false
  escaped = false
  for (let i = 0; i < out.length; i++) {
    const ch = out[i]!
    if (inString) {
      clean += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') { inString = true; clean += ch; continue }
    if (ch === ',') {
      let j = i + 1
      while (j < out.length && /\s/.test(out[j]!)) j++
      if (out[j] === ']' || out[j] === '}') continue
    }
    clean += ch
  }
  return clean
}

interface ParsedFolder { name?: string; path: string }

/** Read the folder list of a `.code-workspace` file, resolving relative paths. */
export function parseCodeWorkspace(filePath: string): ParsedFolder[] {
  const parsed = JSON.parse(stripJsonc(readFileSync(filePath, 'utf8'))) as { folders?: unknown }
  if (!Array.isArray(parsed.folders)) throw new Error(`${filePath} has no folders list`)
  const base = dirname(filePath)
  const folders: ParsedFolder[] = []
  for (const item of parsed.folders) {
    const rawPath = typeof item === 'string' ? item : item !== null && typeof item === 'object' ? (item as { path?: unknown }).path : undefined
    if (typeof rawPath !== 'string' || rawPath.trim() === '') continue
    const expanded = rawPath.startsWith('~/') ? join(homedir(), rawPath.slice(2)) : rawPath
    const path = isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded)
    const explicit = item !== null && typeof item === 'object' ? (item as { name?: unknown }).name : undefined
    folders.push({ path, ...(typeof explicit === 'string' && explicit.trim() !== '' ? { name: explicit.trim() } : {}) })
  }
  return folders
}

function sanitizeSegment(name: string): string {
  const cleaned = name.trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '')
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'workspace' : cleaned
}

function uniqueLinkName(wanted: string, used: Set<string>, blocked: Set<string>): string {
  const base = sanitizeSegment(wanted)
  for (let n = 0; ; n++) {
    const candidate = n === 0 ? base : `${base}-${String(n + 1)}`
    const key = candidate.toLowerCase()
    if (used.has(key) || blocked.has(key)) continue
    used.add(key)
    return candidate
  }
}

function instructionFile(rel: string): boolean {
  const lower = rel.replace(/\\/g, '/').toLowerCase()
  return lower === '.github/copilot-instructions.md' || INSTRUCTION_NAMES.has(basename(lower))
}

function discoverInstructions(root: string): string[] {
  const found: string[] = []
  const seen = new Set<string>()
  const add = (abs: string): void => {
    if (seen.has(abs) || found.length >= MAX_INSTRUCTION_FILES) return
    try {
      if (!statSync(abs).isFile()) return
    } catch { return }
    seen.add(abs)
    found.push(abs)
  }
  for (const rel of ROOT_INSTRUCTIONS) add(join(root, rel))
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_INSTRUCTION_DEPTH || found.length >= MAX_INSTRUCTION_FILES) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (found.length >= MAX_INSTRUCTION_FILES) return
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue
        walk(abs, depth + 1)
      } else if (entry.isFile()) {
        const rel = relative(root, abs).replace(/\\/g, '/')
        if (instructionFile(rel)) add(abs)
      }
    }
  }
  try {
    for (const entry of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || SKIP_DIRS.has(entry.name)) continue
      walk(join(root, entry.name), 1)
    }
  } catch { /* an unreadable repository only loses its extra instructions */ }
  return found
}

function readCapped(path: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = readFileSync(path)
  if (buffer.length <= maxBytes) return { text: buffer.toString('utf8'), truncated: false }
  return { text: buffer.subarray(0, maxBytes).toString('utf8'), truncated: true }
}

function buildAgentsFile(info: CodeWorkspaceInfo): string {
  const lines: string[] = []
  lines.push(`# Workspace: ${info.title}`)
  lines.push('')
  lines.push(`This DSH workspace aggregates the folders of \`${info.file}\` with symbolic links / junctions.`)
  lines.push('Each link points at its original repository, so edits land in the original; no repository file is copied.')
  lines.push('')
  lines.push('## Repositories')
  for (const folder of info.folders) {
    lines.push(`- \`${folder.link}\` → \`${folder.path}\`${folder.name !== folder.link ? ` (${folder.name})` : ''}`)
  }
  if (info.failed.length > 0) {
    lines.push('')
    lines.push('## Folders not linked')
    for (const folder of info.failed) lines.push(`- \`${folder.name}\` (\`${folder.path}\`): ${folder.reason}`)
  }
  lines.push('')
  lines.push('## Repository instructions')
  lines.push('The root and nested instruction files of every repository follow, so the agent has each repository\'s context even though the session works at the aggregate root. Repository files and nested instructions remain reachable through the links.')
  lines.push('')
  let total = 0
  let any = false
  for (const folder of info.folders) {
    const files = discoverInstructions(folder.path)
    if (files.length === 0) continue
    lines.push(`### \`${folder.link}\` — \`${folder.path}\``)
    for (const file of files) {
      const rel = relative(folder.path, file).replace(/\\/g, '/')
      const budget = Math.min(MAX_INSTRUCTION_BYTES_PER_FILE, MAX_INSTRUCTIONS_BYTES - total)
      if (budget <= 0) { lines.push('', `_Instruction context budget reached; more files in \`${folder.link}\` were omitted._`); break }
      let text: string
      let truncated: boolean
      try {
        ({ text, truncated } = readCapped(file, budget))
      } catch {
        lines.push('', `_Could not read \`${folder.link}/${rel}\`._`)
        continue
      }
      total += Buffer.byteLength(text)
      any = true
      lines.push('', `#### \`${folder.link}/${rel}\``, '~~~~', text.replace(/\s+$/, ''), '~~~~')
      if (truncated) lines.push('_Truncated._')
      if (total >= MAX_INSTRUCTIONS_BYTES) break
    }
    lines.push('')
    if (total >= MAX_INSTRUCTIONS_BYTES) break
  }
  if (!any) {
    lines.push('No repository instruction files (AGENTS.md, CLAUDE.md, .cursorrules, …) were found; their files are reachable through the links above.')
  }
  return lines.join('\n') + '\n'
}

function readMeta(dir: string): CodeWorkspaceInfo | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(dir, META), 'utf8')) as Partial<CodeWorkspaceInfo>
    if (typeof raw.file !== 'string' || typeof raw.title !== 'string' || !Array.isArray(raw.folders)) return undefined
    return {
      file: raw.file,
      title: raw.title,
      path: dir,
      folders: raw.folders.filter((f): f is CodeWorkspaceFolder => f !== null && typeof f === 'object' && typeof f.link === 'string' && typeof f.path === 'string' && typeof f.name === 'string'),
      failed: Array.isArray(raw.failed) ? raw.failed as CodeWorkspaceFailure[] : [],
    }
  } catch { return undefined }
}

/** The workspace metadata stored in an aggregate directory, when it is one. */
export function readCodeWorkspaceInfo(dir: string): CodeWorkspaceInfo | undefined {
  return readMeta(resolve(dir))
}

/**
 * The physical repositories a `.code-workspace` aggregate links to.
 * A DSH sandbox resolves symlinks, so a write through an aggregate link lands
 * in the original repository, outside the aggregate workspace; registering
 * these physical directories as extra writable roots keeps that write inside
 * the session's policy. Missing or non-directory folders grant nothing.
 */
export function codeWorkspaceWritableRoots(dir: string): string[] {
  const info = readCodeWorkspaceInfo(dir)
  if (info === undefined) return []
  const roots = new Set<string>()
  for (const folder of info.folders) {
    try {
      const physical = realpathSync.native(folder.path)
      if (statSync(physical).isDirectory()) roots.add(physical)
    } catch { /* the folder disappeared since the aggregate was written */ }
  }
  return [...roots]
}

/** List `.code-workspace` files directly in a folder (for the folder browser). */
export function listCodeWorkspaceFiles(dir: string): Array<{ name: string; path: string }> {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  const files: Array<{ name: string; path: string }> = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !isCodeWorkspacePath(entry.name)) continue
    const abs = join(dir, entry.name)
    try {
      if (!statSync(abs).isFile()) continue
    } catch { continue }
    files.push({ name: entry.name, path: abs })
  }
  return files.sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Aggregate a `.code-workspace` file's folders into `<dshHome>/code-workspaces/<title>-<hash>/`.
 * Idempotent: links are reconciled to the file's current folder list, and
 * `AGENTS.md` is regenerated from the repositories' current instructions.
 */
export function openCodeWorkspace(filePath: string, dshHome: string): CodeWorkspaceInfo {
  const file = resolve(filePath)
  if (!statSync(file).isFile()) throw new Error(`${file} is not a file`)
  const parsed = parseCodeWorkspace(file)
  const rawTitle = basename(file).replace(/\.code-workspace$/i, '') || 'workspace'
  const title = rawTitle
  const hash = createHash('sha1').update(file).digest('hex').slice(0, 8)
  const aggregateRoot = join(dshHome, 'code-workspaces')
  mkdirSync(aggregateRoot, { recursive: true, mode: 0o700 })
  const dir = join(aggregateRoot, `${sanitizeSegment(title)}-${hash}`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })

  // Existing non-symlink entries are never touched; reserve their names.
  const blocked = new Set<string>([META.toLowerCase(), AGENTS.toLowerCase()])
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isSymbolicLink()) blocked.add(entry.name.toLowerCase())
  }
  const used = new Set<string>()
  const folders: CodeWorkspaceFolder[] = []
  const failed: CodeWorkspaceFailure[] = []
  const desired = new Map<string, string>()
  for (const item of parsed) {
    const name = item.name ?? (basename(item.path) || item.path)
    let ok = false
    try { ok = statSync(item.path).isDirectory() } catch { ok = false }
    if (!ok) {
      failed.push({ name, path: item.path, reason: 'missing or not a directory' })
      continue
    }
    const link = uniqueLinkName(name, used, blocked)
    const linkPath = join(dir, link)
    try {
      let existing
      try { existing = lstatSync(linkPath) } catch { existing = undefined }
      if (existing !== undefined) {
        if (!existing.isSymbolicLink()) throw new Error('a non-link entry already exists at this name')
        let same = false
        try { same = realpathSync(linkPath) === realpathSync(item.path) } catch { same = false }
        if (!same) unlinkSync(linkPath)
        if (!same) symlinkSync(item.path, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      } else {
        symlinkSync(item.path, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
      }
      folders.push({ name, link, path: item.path })
      desired.set(link, item.path)
    } catch (error) {
      failed.push({ name, path: item.path, reason: `link failed: ${error instanceof Error ? error.message : String(error)}` })
    }
  }
  // Remove stale links that are no longer in the workspace file.
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isSymbolicLink() || desired.has(entry.name)) continue
    try { unlinkSync(join(dir, entry.name)) } catch { /* another process may hold it */ }
  }
  const info: CodeWorkspaceInfo = { file, title, path: dir, folders, failed }
  writeFileSync(join(dir, META), JSON.stringify(info, null, 2) + '\n')
  writeFileSync(join(dir, AGENTS), buildAgentsFile(info))
  return info
}
