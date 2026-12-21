/** Append-only local audit sink. User history, diagnostics and this log are distinct stores. */
import { appendFile, mkdir, rename, stat } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { JsonValue } from '@dsh-data-center/driver-sdk/wire'
import type { OwnerRef, TargetScope } from '../../shared/types.ts'

export interface AuditRecord {
  readonly at: number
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
  #chain: Promise<void> = Promise.resolve()
  constructor(path: string, maxBytes = 64 * 1024 * 1024) { this.#path = path; this.#maxBytes = maxBytes }

  /** Records ordered writes; failures reject the returned promise so callers can log them. */
  append(record: AuditRecord): Promise<void> {
    const next = this.#chain.catch(() => undefined).then(async () => {
      await mkdir(dirname(this.#path), { recursive: true })
      try { const info = await stat(this.#path); if (info.size >= this.#maxBytes) await rename(this.#path, `${this.#path}.1`).catch(() => undefined) } catch { /* first write */ }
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
