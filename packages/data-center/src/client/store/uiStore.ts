/**
 * Workbench-level UI state: the transient notice line, the result-area overlay (history / tasks),
 * the fixed history / tasks tabs the user closed (the editor header's buttons list them again),
 * the connection sidebar's filter, the shared confirm dialog host and the settings dialog the
 * header opens. A notice fades on its own after a few seconds so success
 * confirmations do not pile up; failures opt out with `sticky` and stay until dismissed. Every
 * destructive action asks through `confirm()` so the UI shows one consistent `ConfirmDialog`
 * instead of blocking `window.confirm` prompts.
 */
import type { ResultOverlay } from '../workbench/view-model.ts'
import type { ErrorSource } from '../workbench/error-facts.ts'
import { createStateStore, type StateStore } from './store.ts'

/** The two fixed tabs of the result area (the non-undefined overlays). */
export type FixedView = Exclude<ResultOverlay, undefined>

/**
 * The settings dialogs the workbench header opens, one at a time. The ids are stable (data
 * attributes in tests, deep links later); labels live in `workbench/settings-sections.ts`.
 */
export type SettingsSection = 'general' | 'ai' | 'drivers' | 'advanced' | 'diagnostics'

/** How long a non-sticky notice stays up before it fades. */
export const NOTICE_TTL_MS = 6000

export interface NotifyOptions {
  /** Keeps the notice up until the user dismisses it; for failures and blockers that must be read. */
  readonly sticky?: boolean
}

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
  /** Structured facts for a notice that is a failure (Workbench renders it with ErrorCard). */
  readonly noticeError?: ErrorSource
  readonly overlay: ResultOverlay
  /** Fixed result-area tabs the user closed with their ×; `toggleOverlay` lists the tab again when it opens it. */
  readonly closedViews: readonly FixedView[]
  readonly confirm: ConfirmDialogState | undefined
  /** The connection sidebar's filter; kept here so a panel switch (which unmounts the views) does not clear it. */
  readonly sidebarQuery: string
  /** The settings dialog that is open; undefined when none is. */
  readonly settings: SettingsSection | undefined
}

export interface UiStore {
  readonly store: StateStore<UiState>
  /** Shows `message` in the notice line; it fades after `NOTICE_TTL_MS` unless `options.sticky`. */
  notify(message: string, options?: NotifyOptions): void
  /** Shows a failure notice with its structured error facts (ErrorCard compact on the notice line). */
  notifyError(error: ErrorSource, options?: NotifyOptions): void
  dismissNotice(): void
  setSidebarQuery(query: string): void
  setOverlay(overlay: ResultOverlay): void
  /** Opens the view (listing its tab again) or, when it is already selected, collapses it. */
  toggleOverlay(overlay: Exclude<ResultOverlay, undefined>): void
  /** The tab's ×: hides the fixed tab until the header button opens it again. */
  closeView(view: FixedView): void
  /** Resolves true when the user confirms; a superseded request resolves false. */
  confirm(request: ConfirmRequest): Promise<boolean>
  settle(id: number, accepted: boolean): void
  /** Opens one settings dialog (replacing an open one); the dialog host mounts the section. */
  openSettings(section: SettingsSection): void
  closeSettings(): void
}

const INITIAL: UiState = { notice: '', overlay: undefined, closedViews: [], confirm: undefined, sidebarQuery: '', settings: undefined }

export function createUiStore(): UiStore {
  const state = createStateStore<UiState>(INITIAL)
  let nextId = 1
  let pending: { readonly id: number; readonly resolve: (accepted: boolean) => void } | undefined
  let fadeTimer: ReturnType<typeof setTimeout> | undefined
  const clearFade = (): void => {
    if (fadeTimer === undefined) return
    clearTimeout(fadeTimer)
    fadeTimer = undefined
  }
  const settle = (id: number, accepted: boolean): void => {
    if (pending === undefined || pending.id !== id) return
    const resolve = pending.resolve
    pending = undefined
    state.update((current) => (current.confirm?.id === id ? { ...current, confirm: undefined } : current))
    resolve(accepted)
  }
  const show = (text: string, noticeError: ErrorSource | undefined, options?: NotifyOptions): void => {
    clearFade()
    state.update((current) => ({ ...current, notice: text, noticeError }))
    if (options?.sticky === true) return
    fadeTimer = setTimeout(() => {
      fadeTimer = undefined
      // A newer notice re-armed its own timer; only the notice this one was armed for fades.
      state.update((current) => (current.notice === text && current.noticeError === noticeError ? { ...current, notice: '', noticeError: undefined } : current))
    }, NOTICE_TTL_MS)
  }
  return {
    store: state,
    notify: (message, options) => { show(message, undefined, options) },
    notifyError: (error, options) => { show(error.message !== '' ? error.message : error.code, error, options) },
    dismissNotice: () => {
      clearFade()
      state.update((current) => (current.notice === '' && current.noticeError === undefined ? current : { ...current, notice: '', noticeError: undefined }))
    },
    setSidebarQuery: (query) => { state.update((current) => (current.sidebarQuery === query ? current : { ...current, sidebarQuery: query })) },
    // Selecting a view always lists its tab again, so "selected" never points at a closed tab.
    setOverlay: (overlay) => { state.update((current) => (current.overlay === overlay ? current
      : { ...current, overlay, closedViews: overlay === undefined ? current.closedViews : current.closedViews.filter((view) => view !== overlay) })) },
    toggleOverlay: (overlay) => { state.update((current) => (current.overlay === overlay ? { ...current, overlay: undefined } : { ...current, overlay, closedViews: current.closedViews.filter((view) => view !== overlay) })) },
    closeView: (view) => { state.update((current) => (current.closedViews.includes(view) ? current : { ...current, closedViews: [...current.closedViews, view] })) },
    confirm: (request) => {
      if (pending !== undefined) settle(pending.id, false)
      const id = nextId++
      return new Promise<boolean>((resolve) => {
        pending = { id, resolve }
        state.update((current) => ({ ...current, confirm: { ...request, id } }))
      })
    },
    settle,
    openSettings: (section) => { state.update((current) => (current.settings === section ? current : { ...current, settings: section })) },
    closeSettings: () => { state.update((current) => (current.settings === undefined ? current : { ...current, settings: undefined })) },
  }
}
