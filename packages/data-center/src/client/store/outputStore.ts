/**
 * Workbench-wide "输出" log: every server message (PostgreSQL NOTICE, MySQL warnings, PL/SQL
 * compiler warnings, driver info) the Host attached to a statement completion or a result page,
 * from every SQL tab, newest last. Entries are kept in memory only (they are a view on past
 * events, not a record), capped so a chatty session cannot grow without bound, and go away
 * together on "清空". A statement is recorded once: the Host replays `statement/completed`
 * after a stream resync and the same message must not appear twice.
 */
import type { Diagnostic, DiagnosticLevel } from '@dsh-data-center/driver-sdk/wire'
import { createStateStore, type StateStore } from './store.ts'

export interface OutputEntry {
  readonly id: number
  readonly at: number
  readonly level: DiagnosticLevel
  readonly code?: string
  readonly sqlState?: string
  readonly message: string
  /** Human context of the statement that raised the message (resolved by the composer). */
  readonly source?: string
}

/** Where a batch of diagnostics came from; the composer turns it into the entry's `source` label. */
export interface OutputSource {
  readonly runId: string
  readonly statementIndex: number
  /** Position of the result set whose page raised the message (continuation fetches only). */
  readonly resultIndex?: number
}

export interface OutputStoreState { readonly entries: readonly OutputEntry[] }

export interface OutputStore {
  readonly store: StateStore<OutputStoreState>
  /** Appends every diagnostic with its source label; returns how many entries were added. */
  record(source: OutputSource, diagnostics: readonly Diagnostic[] | undefined): number
  clear(): void
}

export const OUTPUT_CAP = 1000

export function createOutputStore(deps: { readonly describe: (source: OutputSource) => string | undefined; readonly now?: () => number }): OutputStore {
  const state = createStateStore<OutputStoreState>({ entries: [] })
  const seen = new Set<string>()
  let nextId = 1
  return {
    store: state,
    record: (source, diagnostics) => {
      if (diagnostics === undefined || diagnostics.length === 0) return 0
      const key = `${source.runId}:${String(source.statementIndex)}:${source.resultIndex === undefined ? '' : String(source.resultIndex)}`
      // Only statement completions are replayed; page diagnostics arrive once per fetch and are never keyed.
      if (source.resultIndex === undefined) {
        if (seen.has(key)) return 0
        seen.add(key)
      }
      const label = deps.describe(source)
      const now = deps.now?.() ?? Date.now()
      const added = diagnostics.map((diagnostic): OutputEntry => ({
        id: nextId++, at: now, level: diagnostic.level,
        ...(diagnostic.code === undefined ? {} : { code: diagnostic.code }), ...(diagnostic.sqlState === undefined ? {} : { sqlState: diagnostic.sqlState }),
        message: diagnostic.message, ...(label === undefined ? {} : { source: label }),
      }))
      state.update((current) => {
        const entries = [...current.entries, ...added]
        return { entries: entries.length > OUTPUT_CAP ? entries.slice(entries.length - OUTPUT_CAP) : entries }
      })
      return added.length
    },
    clear: () => {
      seen.clear()
      state.update((current) => (current.entries.length === 0 ? current : { entries: [] }))
    },
  }
}
