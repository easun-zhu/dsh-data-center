/**
 * SQL script files: lists, reads and writes `.sql` files under the one folder the user picked and
 * saved in the workspace preferences. Every wire path is folder-rooted with `/` separators and is
 * resolved inside that folder; an absolute path, a `..` segment, a backslash / drive / alternate
 * stream colon or a non-SQL file is refused before any filesystem call, and the resolved path is
 * checked once more to lie inside the folder. The Remote therefore can never reach outside the
 * chosen folder through these routes.
 */
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { ScriptFile, ScriptNode, ScriptTree } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'

const EXTENSION = '.sql'
const MAX_DEPTH = 16
const MAX_NODES = 5000
const MAX_FILE_CHARS = 2_000_000
/** Segment characters that are separators or streams on some platform; the wire uses `/` only. */
const FORBIDDEN_SEGMENT = /[\\:\0]/

const isSql = (name: string): boolean => name.toLowerCase().endsWith(EXTENSION)

/** Maps a filesystem failure to the vocabulary the Client already shows; unknown causes stay internal. */
function fsError(error: unknown, path: string): DomainError {
  const code = (error as { code?: unknown } | null)?.code
  const detail = error instanceof Error ? error.message : String(error)
  if (code === 'ENOENT') return new DomainError('database/not-found', `"${path}" was not found.`, { path })
  if (code === 'EISDIR' || code === 'ENOTDIR' || code === 'EINVAL') return new DomainError('database/bad-request', `"${path}" is not a script file path.`, { path })
  if (code === 'EACCES' || code === 'EPERM') return new DomainError('database/permission-denied', `Permission denied for "${path}".`, { path })
  return new DomainError('database/internal', `Accessing "${path}" failed: ${detail}`, { path })
}

export class ScriptsService {
  readonly #folderOf: () => string | undefined
  constructor(folderOf: () => string | undefined) { this.#folderOf = folderOf }

  /** The configured folder resolved to an absolute path; `undefined` until the user picks one. */
  folder(): string | undefined {
    const configured = this.#folderOf()
    return configured === undefined || configured.trim() === '' ? undefined : resolve(configured)
  }

  /** Resolves a folder-rooted wire path inside the configured folder, refusing every escape. */
  resolve(path: string): string {
    const folder = this.folder()
    if (folder === undefined) throw new DomainError('database/bad-request', 'No scripts folder is configured.', { path })
    const segments = path.split('/')
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || FORBIDDEN_SEGMENT.test(segment))) {
      throw new DomainError('database/bad-request', `Script path "${path}" must be a relative path inside the scripts folder.`, { path })
    }
    if (!isSql(path)) throw new DomainError('database/bad-request', `Script path "${path}" must end with ${EXTENSION}.`, { path })
    const full = resolve(folder, ...segments)
    const inside = relative(folder, full)
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) throw new DomainError('database/bad-request', `Script path "${path}" resolves outside the scripts folder.`, { path })
    return full
  }

  /** Folders first, then files, each alphabetically; hidden entries, `node_modules` and symlinks are skipped. */
  async list(): Promise<ScriptTree> {
    const folder = this.folder()
    if (folder === undefined) return { entries: [] }
    let entries: readonly ScriptNode[]
    try { entries = await this.#readDir(folder, '', 0, { count: 0 }) }
    catch (error) { throw error instanceof DomainError ? error : fsError(error, folder) }
    return { folder, entries }
  }

  async #readDir(dir: string, prefix: string, depth: number, budget: { count: number }): Promise<ScriptNode[]> {
    if (depth >= MAX_DEPTH) return []
    const names = (await readdir(dir)).sort((left, right) => left.localeCompare(right))
    const folders: ScriptNode[] = []
    const files: ScriptNode[] = []
    for (const name of names) {
      if (budget.count >= MAX_NODES) break
      if (name.startsWith('.') || name === 'node_modules') continue
      const full = join(dir, name)
      // An entry that disappeared between readdir and stat is simply skipped.
      const info = await stat(full).catch(() => undefined)
      if (info === undefined || info.isSymbolicLink()) continue
      const path = prefix === '' ? name : `${prefix}/${name}`
      if (info.isDirectory()) {
        budget.count += 1
        folders.push({ name, path, kind: 'folder', children: await this.#readDir(full, path, depth + 1, budget) })
      } else if (info.isFile() && isSql(name)) {
        budget.count += 1
        files.push({ name, path, kind: 'file' })
      }
    }
    return [...folders, ...files]
  }

  async read(path: string): Promise<ScriptFile> {
    const full = this.resolve(path)
    let content: string
    try { content = await readFile(full, 'utf8') }
    catch (error) { throw fsError(error, path) }
    if (content.length > MAX_FILE_CHARS) throw new DomainError('database/bad-request', `Script "${path}" is too large to open (${content.length} chars; the limit is ${MAX_FILE_CHARS}).`, { path })
    return { path, name: path.split('/').pop()!, content }
  }

  async write(path: string, content: string): Promise<ScriptFile> {
    const full = this.resolve(path)
    try {
      await mkdir(dirname(full), { recursive: true })
      await writeFile(full, content, 'utf8')
    } catch (error) { throw fsError(error, path) }
    return { path, name: path.split('/').pop()!, content }
  }
}
