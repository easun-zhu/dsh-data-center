/** Append-only local audit sink. User history, diagnostics and this log are distinct stores. */
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { JsonValue } from '@dsh-data-center/driver-sdk/wire'
import type { OwnerRef, TargetScope } from '../../shared/types.ts'

export interface AuditRecord {
  readonly at: number
  /** Originating invocation trace; absent only for untraced background/system work. */
  readonly traceId?: string
  readonly actor: OwnerRef | { readonly kind: 'system'; readonly id: string }
  readonly action: string
  readonly scope?: TargetScope
  readonly approvalDigest?: string
  readonly outcome: 'ok' | 'failed' | 'denied' | 'cancelled' | 'observed'
  readonly durationMs?: number
  readonly rows?: number
  readonly bytes?: number
  readonly errorKind?: string
  readonly detail?: JsonValue
}

export class FileAuditSink {
  readonly #path: string
  readonly #maxBytes: number
  readonly #onError: (message: string) => void
  #chain: Promise<void> = Promise.resolve()
  constructor(path: string, maxBytes = 64 * 1024 * 1024, onError: (message: string) => void = () => undefined) { this.#path = path; this.#maxBytes = maxBytes; this.#onError = onError }

  /**
   * Records ordered writes; failures reject the returned promise so callers can log them. At the size
   * cap the file is rotated to `<path>.1` (one generation kept); a failed rotation is reported, never
   * swallowed, and the record is still appended.
   */
  append(record: AuditRecord): Promise<void> {
    const next = this.#chain.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.#path), { recursive: true })
      try {
        const info = await stat(this.#path)
        if (info.size >= this.#maxBytes) {
          await rename(this.#path, `${this.#path}.1`).catch((error: unknown) => { this.#onError(`db.audit.rotate-failed: ${error instanceof Error ? error.message : String(error)}`) })
        }
      } catch { /* first write */ }
      await appendFile(this.#path, `${JSON.stringify(record)}\n`, 'utf8')
    })
    this.#chain = next.catch(() => undefined)
    return next
  }
  flush(): Promise<void> { return this.#chain }
}

export class MemoryAuditSink {
  readonly records: AuditRecord[] = []
  async append(record: AuditRecord): Promise<void> { this.records.push(record) }
  async flush(): Promise<void> { /* synchronous */ }
}
