/**
 * Workbench-level UI state: the transient notice line, the result-area overlay (history / tasks)
 * and the shared confirm dialog host. Every destructive action asks through `confirm()` so the UI
 * shows one consistent `ConfirmDialog` instead of blocking `window.confirm` prompts.
 */
import type { ResultOverlay } from '../workbench/view-model.ts'
import { createStateStore, type StateStore } from './store.ts'

export interface ConfirmRequest {
  readonly title: string
  readonly confirmLabel: string
  readonly cancelLabel?: string
  readonly danger?: boolean
  /** First line is the question; further lines are muted explanations. */
  readonly lines: readonly string[]
}

export interface ConfirmDialogState extends ConfirmRequest {
  readonly id: number
}

export interface UiState {
  readonly notice: string
  readonly overlay: ResultOverlay
  readonly confirm: ConfirmDialogState | undefined
}

export interface UiStore {
  readonly store: StateStore<UiState>
  notify(message: string): void
  dismissNotice(): void
  setOverlay(overlay: ResultOverlay): void
  toggleOverlay(overlay: Exclude<ResultOverlay, undefined>): void
  /** Resolves true when the user confirms; a superseded request resolves false. */
  confirm(request: ConfirmRequest): Promise<boolean>
  settle(id: number, accepted: boolean): void
}

const INITIAL: UiState = { notice: '', overlay: undefined, confirm: undefined }

export function createUiStore(): UiStore {
  const state = createStateStore<UiState>(INITIAL)
  let nextId = 1
  let pending: { readonly id: number; readonly resolve: (accepted: boolean) => void } | undefined
  const settle = (id: number, accepted: boolean): void => {
    if (pending === undefined || pending.id !== id) return
    const resolve = pending.resolve
    pending = undefined
    state.update((current) => (current.confirm?.id === id ? { ...current, confirm: undefined } : current))
    resolve(accepted)
  }
  return {
    store: state,
    notify: (message) => { state.update((current) => ({ ...current, notice: message })) },
    dismissNotice: () => { state.update((current) => (current.notice === '' ? current : { ...current, notice: '' })) },
    setOverlay: (overlay) => { state.update((current) => (current.overlay === overlay ? current : { ...current, overlay })) },
    toggleOverlay: (overlay) => { state.update((current) => ({ ...current, overlay: current.overlay === overlay ? undefined : overlay })) },
    confirm: (request) => {
      if (pending !== undefined) settle(pending.id, false)
      const id = nextId++
      return new Promise<boolean>((resolve) => {
        pending = { id, resolve }
        state.update((current) => ({ ...current, confirm: { ...request, id } }))
      })
    },
    settle,
  }
}
