/**
 * Control-plane watch loop: one long-lived `watchControl` subscription per mounted workbench.
 *
 * The loop owns sequence resumption, resync recovery and reconnect backoff; feature stores decide
 * what each invalidation kind refreshes. This replaces the per-feature polling timers (session
 * list every 10 s, task list every 1 s while the overlay is open).
 */
import type { ControlInvalidationEvent } from '../../shared/types.ts'
import type { DatabaseApi } from '../generated-api.ts'

export interface ControlWatchDependencies {
  readonly api: Pick<DatabaseApi, 'watchControl'>
  readonly onInvalidation: (event: ControlInvalidationEvent) => void
  /** Refresh feature snapshots after an event gap or a stream reconnect. */
  readonly onResync: () => void | Promise<void>
  /** Reconnect delay after the stream ends or fails; defaults to one second. */
  readonly reconnectDelayMs?: number
  /** Abortable sleep injection for tests. */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>
}

export interface ControlWatch {
  start(): void
  stop(): void
  running(): boolean
}

function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) { resolve(); return }
    let timer: ReturnType<typeof setTimeout>
    const finish = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

function resyncDetails(cause: unknown): { readonly resync: boolean; readonly minSeq?: number } {
  if (cause === null || typeof cause !== 'object') return { resync: false }
  const record = cause as { code?: unknown; details?: unknown }
  const resync = typeof record.code === 'string' && record.code.endsWith('events-resync-required')
  const details = record.details !== null && typeof record.details === 'object' ? record.details as { minSeq?: unknown } : undefined
  return { resync, ...(typeof details?.minSeq === 'number' && details.minSeq > 0 ? { minSeq: details.minSeq } : {}) }
}

export function createControlWatch(deps: ControlWatchDependencies): ControlWatch {
  const delayMs = Math.max(0, deps.reconnectDelayMs ?? 1_000)
  const wait = deps.wait ?? abortableDelay
  let controller: AbortController | undefined

  const resync = async (): Promise<void> => {
    try { await deps.onResync() } catch { /* feature refresh failures surface through their stores */ }
  }

  const run = async (signal: AbortSignal): Promise<void> => {
    let cursor = 0
    while (!signal.aborted) {
      try {
        for await (const event of deps.api.watchControl(cursor, signal)) {
          cursor = event.seq
          deps.onInvalidation(event)
          if (signal.aborted) return
        }
        if (signal.aborted) return
        // The stream ended normally (Host shutdown/restart): the next process starts a fresh journal.
        cursor = 0
        await resync()
        await wait(delayMs, signal)
      } catch (cause) {
        if (signal.aborted) return
        const { resync: gap, minSeq } = resyncDetails(cause)
        await resync()
        if (gap) {
          if (minSeq !== undefined) { cursor = minSeq - 1; continue }
          cursor = 0
          await wait(delayMs, signal)
          continue
        }
        // Transient stream failure: keep the cursor (same journal) and retry after the backoff.
        await wait(delayMs, signal)
      }
    }
  }

  return {
    start: () => {
      if (controller !== undefined) return
      controller = new AbortController()
      void run(controller.signal).catch(() => undefined)
    },
    stop: () => {
      if (controller === undefined) return
      controller.abort()
      controller = undefined
    },
    running: () => controller !== undefined,
  }
}
