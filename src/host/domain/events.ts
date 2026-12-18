/**
 * Host-side observers of run events (audit log, AI context, status mirrors). The Remote stream is fed
 * from the same events; nothing here can influence execution.
 */
import type { RunEvent } from '../../shared/index.ts'

export type RunEventListener = (event: RunEvent) => void

export class RunEvents {
  readonly #listeners = new Set<RunEventListener>()

  onEvent(listener: RunEventListener): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }

  emit(event: RunEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event)
      } catch {
        /* observers never break the run */
      }
    }
  }
}
