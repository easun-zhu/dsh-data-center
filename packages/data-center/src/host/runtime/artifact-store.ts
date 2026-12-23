/**
 * ArtifactStore — owns the artifact directory independently of task execution.
 *
 * Responsibilities:
 * - tmp → final publishing: an export writes `*.artifact.tmp` and only a committed file becomes
 *   visible as an artifact.
 * - Atomic quota reservation: every write reserves its bytes synchronously before touching the
 *   disk, so two concurrent exports can never both claim the same headroom (committed + reserved
 *   never exceeds the configured total). Aborted/failed writes release their reservation.
 * - TTL: expired artifacts are removed (deferred while a download handle holds them).
 * - Reference-counted deletion: `remove()` drops the artifact from the registry immediately (new
 *   downloads are refused) but unlinks the file only after the last active download handle closes.
 * - Startup recovery: leftover `*.artifact.tmp` files from a crash are deleted and final files
 *   that no live task record claims are removed.
 *
 * TaskCenter decides *which* artifacts exist and who may read them; this store only owns bytes.
 */
import { mkdirSync, promises as fs } from 'node:fs'
import { join, resolve } from 'node:path'
import type { ArtifactChunk, TaskArtifact, TaskId } from '../../shared/types.ts'
import type { RuntimeConfig } from '../config.ts'
import { DomainError, errorMessage } from '../errors.ts'
import type { RuntimeEnvironment } from './environment.ts'

const MB = 1024 * 1024
const CHUNK = 64 * 1024

interface Entry {
  readonly taskId: TaskId
  readonly artifact: TaskArtifact
  readonly path: string
  refs: number
  pendingDelete: boolean
}

export interface ArtifactReference {
  readonly taskId: TaskId
  readonly artifact: TaskArtifact
}

export interface ArtifactWriteOptions {
  readonly taskId: TaskId
  readonly filename: string
  readonly mime: string
}

/** One in-flight artifact write. `commit()` publishes it; `abort()` deletes the temp file. */
export interface ArtifactWrite {
  readonly artifactId: string
  readonly bytes: number
  write(chunk: string | Uint8Array): Promise<void>
  commit(): Promise<TaskArtifact>
  abort(): Promise<void>
}

export interface ArtifactRestoreResult {
  /** Artifact ids whose files were missing, expired, corrupt or duplicated and are not available. */
  readonly removed: readonly string[]
  readonly present: readonly ArtifactReference[]
}

export interface ArtifactStats {
  readonly committedBytes: number
  readonly reservedBytes: number
  readonly totalLimitBytes: number
  readonly count: number
}

type ArtifactEnvironment = Pick<RuntimeEnvironment, 'clock' | 'ids' | 'logger'>

async function writeAll(handle: fs.FileHandle, buffer: Buffer): Promise<void> {
  let written = 0
  while (written < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, written, buffer.length - written)
    if (bytesWritten <= 0) throw new Error('The artifact file accepted no bytes.')
    written += bytesWritten
  }
}

export class ArtifactStore {
  readonly #dir: string
  readonly #config: () => RuntimeConfig
  readonly #environment: ArtifactEnvironment
  readonly #entries = new Map<string, Entry>()
  #reservedBytes = 0
  #committedBytes = 0

  constructor(dir: string, config: () => RuntimeConfig, environment: ArtifactEnvironment) {
    this.#dir = resolve(dir)
    this.#config = config
    this.#environment = environment
    mkdirSync(this.#dir, { recursive: true })
  }

  #now(): number { return this.#environment.clock.now() }
  #finalPath(artifactId: string): string { return join(this.#dir, `${artifactId}.artifact`) }
  #tempPath(artifactId: string): string { return `${this.#finalPath(artifactId)}.tmp` }

  get(artifactId: string): ArtifactReference | undefined {
    const entry = this.#entries.get(artifactId)
    return entry === undefined ? undefined : { taskId: entry.taskId, artifact: entry.artifact }
  }

  list(): readonly ArtifactReference[] {
    return [...this.#entries.values()].map((entry) => ({ taskId: entry.taskId, artifact: entry.artifact }))
  }

  stats(): ArtifactStats {
    return {
      committedBytes: this.#committedBytes, reservedBytes: this.#reservedBytes,
      totalLimitBytes: this.#config().tasks.artifactTotalMb * MB, count: this.#entries.size,
    }
  }

  /** Begins a write to a fresh temp file; nothing is visible until `commit()` publishes it. */
  async beginWrite(options: ArtifactWriteOptions): Promise<ArtifactWrite> {
    const artifactId = this.#environment.ids.next('art')
    const tempPath = this.#tempPath(artifactId)
    const finalPath = this.#finalPath(artifactId)
    const handle = await fs.open(tempPath, 'w')
    let bytes = 0
    let reserved = 0
    let state: 'open' | 'committed' | 'aborted' = 'open'
    let committed: TaskArtifact | undefined
    const store = this

    const releaseReservation = (amount: number): void => {
      reserved -= amount
      store.#reservedBytes = Math.max(0, store.#reservedBytes - amount)
    }
    const discard = async (): Promise<void> => {
      await handle.close().catch(() => undefined)
      releaseReservation(reserved)
      await fs.rm(tempPath, { force: true }).catch(() => undefined)
    }

    return {
      artifactId,
      get bytes(): number { return bytes },
      async write(chunk: string | Uint8Array): Promise<void> {
        if (state !== 'open') throw new DomainError('database/internal', `Artifact write "${artifactId}" is no longer open.`)
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk)
        if (buffer.length === 0) return
        const cfg = store.#config()
        const maxBytes = cfg.tasks.artifactMaxMb * MB
        const totalBytes = cfg.tasks.artifactTotalMb * MB
        if (bytes + buffer.length > maxBytes) {
          throw new DomainError('database/artifact-quota', 'The export exceeded the per-artifact size limit.', { artifactId, maxBytes })
        }
        // Synchronous reservation before the first await: concurrent writers serialize here, so
        // committed + reserved can never exceed the quota no matter how the disk writes interleave.
        if (store.#committedBytes + store.#reservedBytes + buffer.length > totalBytes) {
          throw new DomainError('database/artifact-quota', 'The artifact storage quota is full.', { artifactId, totalBytes })
        }
        store.#reservedBytes += buffer.length
        reserved += buffer.length
        try {
          await writeAll(handle, buffer)
        } catch (error) {
          releaseReservation(buffer.length)
          throw error
        }
        bytes += buffer.length
      },
      async commit(): Promise<TaskArtifact> {
        if (state === 'committed' && committed !== undefined) return committed
        if (state !== 'open') throw new DomainError('database/internal', `Artifact write "${artifactId}" was aborted.`)
        const now = store.#now()
        const artifact: TaskArtifact = {
          id: artifactId as TaskArtifact['id'], taskId: options.taskId, kind: 'export', filename: options.filename, mime: options.mime,
          bytes, createdAt: now, expiresAt: now + store.#config().tasks.artifactTtlMs, state: 'ready',
        }
        try {
          await handle.close()
          await fs.rename(tempPath, finalPath)
        } catch (error) {
          state = 'aborted'
          await discard()
          throw error
        }
        state = 'committed'
        committed = artifact
        releaseReservation(reserved)
        store.#committedBytes += bytes
        store.#entries.set(artifactId, { taskId: options.taskId, artifact, path: finalPath, refs: 0, pendingDelete: false })
        return artifact
      },
      async abort(): Promise<void> {
        if (state !== 'open') return
        state = 'aborted'
        await discard()
      },
    }
  }

  /**
   * Startup recovery. Registers only artifacts whose final file exists with the recorded byte
   * count and has not expired; every `*.tmp` leftover and every unclaimed final file is deleted.
   */
  async restore(references: readonly ArtifactReference[]): Promise<ArtifactRestoreResult> {
    const now = this.#now()
    const known = new Set<string>()
    const present: ArtifactReference[] = []
    const removed: string[] = []
    for (const reference of references) {
      const id = reference.artifact.id
      if (known.has(id) || this.#entries.has(id)) { if (!this.#entries.has(id)) removed.push(id); continue }
      known.add(id)
      const path = this.#finalPath(id)
      let keep = reference.artifact.expiresAt > now
      if (keep) {
        try {
          const stat = await fs.stat(path)
          keep = stat.isFile() && stat.size === reference.artifact.bytes
        } catch { keep = false }
      }
      if (!keep) {
        await fs.rm(path, { force: true }).catch(() => undefined)
        removed.push(id)
        continue
      }
      this.#entries.set(id, { taskId: reference.taskId, artifact: reference.artifact, path, refs: 0, pendingDelete: false })
      this.#committedBytes += reference.artifact.bytes
      present.push({ taskId: reference.taskId, artifact: reference.artifact })
    }
    let names: string[] = []
    try { names = await fs.readdir(this.#dir) } catch { names = [] }
    for (const name of names) {
      const full = join(this.#dir, name)
      if (name.endsWith('.tmp')) { await fs.rm(full, { force: true }).catch(() => undefined); continue }
      if (!name.endsWith('.artifact')) continue
      const id = name.slice(0, -'.artifact'.length)
      if (!this.#entries.has(id) && !known.has(id)) await fs.rm(full, { force: true }).catch(() => undefined)
    }
    return { removed, present }
  }

  /**
   * Removes an artifact from the registry immediately. When a download still holds the file the
   * unlink waits for the last handle to close; otherwise the file is deleted now.
   */
  async remove(artifactId: string): Promise<TaskArtifact | undefined> {
    const entry = this.#entries.get(artifactId)
    if (entry === undefined) return undefined
    this.#entries.delete(artifactId)
    this.#committedBytes = Math.max(0, this.#committedBytes - entry.artifact.bytes)
    entry.pendingDelete = true
    if (entry.refs === 0) await this.#unlink(entry)
    return entry.artifact
  }

  async #unlink(entry: Entry): Promise<void> {
    const path = entry.path
    try { await fs.rm(path, { force: true }) } catch (error) { this.#environment.logger.warn?.(`db.artifact.unlink-failed: ${errorMessage(error)}`) }
  }

  async removeExpired(now = this.#now()): Promise<readonly TaskArtifact[]> {
    const removed: TaskArtifact[] = []
    for (const [id, entry] of [...this.#entries]) {
      if (entry.artifact.expiresAt > now) continue
      const artifact = await this.remove(id)
      if (artifact !== undefined) removed.push(artifact)
    }
    return removed
  }

  /** Streams one artifact in bounded chunks; the read handle is released on completion, error or abort. */
  async *download(artifactId: string, options: { readonly offset?: number; readonly signal?: AbortSignal; readonly chunkSize?: number } = {}): AsyncIterable<ArtifactChunk> {
    const entry = this.#entries.get(artifactId)
    if (entry === undefined) throw new DomainError('database/artifact-not-found', `Artifact "${artifactId}" was not found or has expired.`, { artifactId })
    if (entry.artifact.expiresAt <= this.#now()) {
      await this.remove(artifactId)
      throw new DomainError('database/artifact-expired', 'The artifact has expired.', { artifactId })
    }
    const leased = entry
    leased.refs += 1
    let handle: fs.FileHandle | undefined
    try {
      try {
        handle = await fs.open(leased.path, 'r')
      } catch {
        await this.remove(artifactId)
        throw new DomainError('database/artifact-not-found', `Artifact "${artifactId}" is no longer available.`, { artifactId })
      }
      const size = leased.artifact.bytes
      let offset = Math.max(0, Math.min(options.offset ?? 0, size))
      const chunkSize = Math.max(1, Math.trunc(options.chunkSize ?? CHUNK))
      const signal = options.signal
      if (size === 0) {
        if (signal?.aborted !== true) yield { artifact: leased.artifact, offset: 0, nextOffset: 0, done: true, base64: '' }
        return
      }
      while (offset < size) {
        if (signal?.aborted) return
        const length = Math.min(chunkSize, size - offset)
        const buffer = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buffer, 0, length, offset)
        if (bytesRead <= 0) break
        offset += bytesRead
        yield { artifact: leased.artifact, offset: offset - bytesRead, nextOffset: offset, done: offset >= size, base64: buffer.subarray(0, bytesRead).toString('base64') }
      }
    } finally {
      await handle?.close().catch(() => undefined)
      leased.refs = Math.max(0, leased.refs - 1)
      if (leased.refs === 0 && leased.pendingDelete) await this.#unlink(leased)
    }
  }
}
