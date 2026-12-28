/**
 * SQL script files: lists, reads and writes `.sql` files under the one folder the user picked and
 * saved in the workspace preferences. Every wire path is folder-rooted with `/` separators and is
 * resolved inside that folder; an absolute path, a `..` segment, a backslash / drive / alternate
 * stream colon or a non-SQL file is refused before any filesystem call, and the resolved path is
 * checked once more to lie inside the folder. The Remote therefore can never reach outside the
 * chosen folder through these routes.
 */
import { constants as fsConstants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { ScriptFile, ScriptNode, ScriptTree } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'

const EXTENSION = '.sql'
const MAX_DEPTH = 16
const MAX_NODES = 5000
const MAX_FILE_CHARS = 2_000_000
/** Segment characters that are separators or streams on some platform; the wire uses `/` only. */
const FORBIDDEN_SEGMENT = /[\\:\0]/
const NO_FOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0

const isSql = (name: string): boolean => name.toLowerCase().endsWith(EXTENSION)
function inside(root: string, target: string, allowRoot = false): boolean {
  const rel = relative(root, target)
  if (rel === '') return allowRoot
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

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
    if (!inside(folder, full)) throw new DomainError('database/bad-request', `Script path "${path}" resolves outside the scripts folder.`, { path })
    return full
  }

  /** Refuse links in every component below the selected root before canonical containment checks. */
  async #assertNoLinks(full: string, path: string): Promise<void> {
    const folder = this.folder()
    if (folder === undefined) throw new DomainError('database/bad-request', 'No scripts folder is configured.', { path })
    let current = folder
    for (const segment of relative(folder, full).split(sep)) {
      current = join(current, segment)
      try {
        if ((await lstat(current)).isSymbolicLink()) {
          throw new DomainError('database/bad-request', `Script path "${path}" crosses a symbolic link.`, { path })
        }
      } catch (error) {
        if (error instanceof DomainError) throw error
        if ((error as { code?: unknown } | null)?.code === 'ENOENT') return
        throw error
      }
    }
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
    const entries = (await readdir(dir, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))
    const folders: ScriptNode[] = []
    const files: ScriptNode[] = []
    for (const entry of entries) {
      if (budget.count >= MAX_NODES) break
      const name = entry.name
      if (name.startsWith('.') || name === 'node_modules') continue
      if (entry.isSymbolicLink()) continue
      const full = join(dir, name)
      // An entry that disappeared between readdir and lstat is simply skipped.
      const info = await lstat(full).catch(() => undefined)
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
    let handle: Awaited<ReturnType<typeof open>> | undefined
    let content: string
    try {
      await this.#assertNoLinks(full, path)
      const folder = await realpath(this.folder()!)
      const target = await realpath(full)
      if (!inside(folder, target)) throw new DomainError('database/bad-request', `Script path "${path}" resolves outside the scripts folder.`, { path })
      handle = await open(target, fsConstants.O_RDONLY | NO_FOLLOW)
      const info = await handle.stat()
      if (!info.isFile()) throw new DomainError('database/bad-request', `"${path}" is not a script file path.`, { path })
      if (info.size > MAX_FILE_CHARS * 4) {
        throw new DomainError('database/bad-request', `Script "${path}" is too large to open (${info.size} bytes; the limit is ${MAX_FILE_CHARS} characters).`, { path })
      }
      content = await handle.readFile({ encoding: 'utf8' })
    } catch (error) { throw error instanceof DomainError ? error : fsError(error, path) }
    finally { await handle?.close().catch(() => undefined) }
    if (content.length > MAX_FILE_CHARS) throw new DomainError('database/bad-request', `Script "${path}" is too large to open (${content.length} chars; the limit is ${MAX_FILE_CHARS}).`, { path })
    return { path, name: path.split('/').pop()!, content }
  }

  async write(path: string, content: string): Promise<ScriptFile> {
    const full = this.resolve(path)
    let handle: Awaited<ReturnType<typeof open>> | undefined
    try {
      await this.#assertNoLinks(full, path)
      await mkdir(dirname(full), { recursive: true })
      await this.#assertNoLinks(full, path)
      const folder = await realpath(this.folder()!)
      const parent = await realpath(dirname(full))
      if (!inside(folder, parent, true)) throw new DomainError('database/bad-request', `Script path "${path}" resolves outside the scripts folder.`, { path })
      const target = join(parent, basename(full))
      handle = await open(target, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | NO_FOLLOW, 0o600)
      await handle.writeFile(content, 'utf8')
    } catch (error) { throw error instanceof DomainError ? error : fsError(error, path) }
    finally { await handle?.close().catch(() => undefined) }
    return { path, name: path.split('/').pop()!, content }
  }
}
