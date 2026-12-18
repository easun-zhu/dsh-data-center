/**
 * Table data editing (design D17, M3) — the browser half's state: one session per open table, holding
 * the rows the Host returned, the user's pending changes (edited cells, marked deletes, inserted rows),
 * the preview the Host built for them and the outcome of the last apply. The store never decides what
 * is editable: it mirrors `describeTable` (row identity, generated columns) and shows what the Host
 * refused. Values are edited as text in the grid and typed like the value they replace (`parseCellInput`).
 */
import type { EditOperation, EditRow, EditValue, ErrorInfo, ResultColumn, TableDescription, TableEditPreview, TableRef } from '../../shared/index.ts'
import { unwrap, type DatabaseApi } from '../remote/index.ts'
import { toErrorInfo } from './connections.ts'
import { tableKey } from './browse.ts'
import { createStore, type Store } from './snapshot.ts'

/** Rows the grid asks for at once; the Host caps it at its own maxRows. */
export const EDIT_ROWS = 200

export type EditStatus = 'loading' | 'ready' | 'previewing' | 'applying'

export interface ColumnMeta {
  readonly name: string
  readonly type: string
  readonly nullable: boolean
  /** Computed by the server (generated / identity): never editable, never sent on insert. */
  readonly generated: boolean
  /** auto_increment / identity: omitted from an INSERT when left NULL. */
  readonly autoIncrement: boolean
}

export interface TableEditSession {
  readonly key: string
  readonly connectionId: string
  readonly ref: TableRef
  readonly status: EditStatus
  readonly columns: readonly ResultColumn[]
  readonly meta: readonly ColumnMeta[]
  /** How rows are located (primary key, the confirmed unique key, or nothing). */
  readonly locator: RowLocator
  /** The rows as the grid shows them now: edited values included. */
  readonly rows: readonly EditRow[]
  /** The rows the Host returned, in order; null for a row the user inserted. */
  readonly originals: readonly (EditRow | null)[]
  /** Rows marked for deletion (an inserted row is removed on the spot instead). */
  readonly deleted: readonly boolean[]
  readonly truncated: boolean
  readonly preview: TableEditPreview | null
  readonly error: ErrorInfo | null
  /** Affected row counts of the last apply, so the status line can say what happened. */
  readonly applied: readonly number[] | null
}

export type TableEditState = Readonly<Record<string, TableEditSession>>

export type RowLocator =
  | { readonly kind: 'primary-key'; readonly columns: readonly string[] }
  | { readonly kind: 'confirmed-unique'; readonly columns: readonly string[] }
  /** Unique keys exist but the owner has not confirmed one; the UI offers them. */
  | { readonly kind: 'unconfirmed'; readonly candidates: readonly (readonly string[])[] }
  | { readonly kind: 'none' }

export interface TableEditStore extends Store<TableEditState> {
  /** Loads the first rows of a table; an open session is reloaded (after an apply or on ⟳). */
  open(connectionId: string, ref: TableRef, description: TableDescription): Promise<void>
  setCell(key: string, rowIndex: number, column: string, value: EditValue): void
  markDeleted(key: string, rowIndex: number, deleted: boolean): void
  insertRow(key: string): void
  /** Drops every pending change and the preview. */
  discard(key: string): void
  confirmKey(key: string, columns: readonly string[]): void
  /** Asks the Host for the statements the pending changes would run. */
  preview(key: string): Promise<void>
  /** Back from the preview to editing; the pending changes stay. */
  clearPreview(key: string): void
  /** Runs exactly the previewed statements; reloads the rows afterwards. */
  apply(key: string): Promise<void>
  close(key: string): void
  /** The connection was dropped / edited / deleted: its edit sessions go with it. */
  forgetConnection(connectionId: string): void
}

/* ---------- pure helpers (tested in Node) ---------- */

export function isGeneratedColumn(extra: string | undefined): boolean {
  const upper = (extra ?? '').toUpperCase()
  return upper.includes('GENERATED') || upper.includes('IDENTITY')
}

export function isAutoIncrementColumn(extra: string | undefined): boolean {
  return (extra ?? '').toUpperCase().includes('AUTO_INCREMENT')
}

export function columnMetaOf(description: TableDescription): readonly ColumnMeta[] {
  return description.columns.map((column) => ({
    name: column.name, type: column.type, nullable: column.nullable,
    generated: isGeneratedColumn(column.extra), autoIncrement: isAutoIncrementColumn(column.extra),
  }))
}

/**
 * The display half of the Domain's rule (host/domain/table-edit.ts decides for real): a primary key,
 * else the unique keys the owner may confirm, else nothing. Prefix / partial indexes and key parts
 * that are not plain NOT NULL columns are no identity.
 */
export function rowLocatorOf(description: TableDescription, confirmedKey: readonly string[] | null): RowLocator {
  if (description.kind !== 'table') return { kind: 'none' }
  const names = new Set(description.columns.map((column) => column.name))
  const nullable = new Map(description.columns.map((column) => [column.name, column.nullable]))
  const usable = (columns: readonly string[]): boolean => columns.length > 0 && columns.every((name) => names.has(name) && nullable.get(name) === false)
  const primary = description.indexes.find((index) => index.kind === 'primary' && index.partial !== true && usable(index.columns))
  if (primary !== undefined) return { kind: 'primary-key', columns: primary.columns }
  const candidates = description.indexes
    .filter((index) => index.kind === 'unique' && index.partial !== true && usable(index.columns))
    .map((index) => index.columns)
  const confirmed = candidates.find((columns) => confirmedKey !== null && columns.length === confirmedKey.length && columns.every((name, index) => confirmedKey[index] === name))
  if (confirmed !== undefined) return { kind: 'confirmed-unique', columns: confirmed }
  return candidates.length === 0 ? { kind: 'none' } : { kind: 'unconfirmed', candidates }
}

export type CellInput = { readonly ok: true; readonly value: EditValue } | { readonly ok: false; readonly reason: 'not-a-number' | 'not-a-boolean' }

/** What the user typed, typed like the value it replaces: `NULL` (or empty for a non-string) is null. */
export function parseCellInput(text: string, current: EditValue): CellInput {
  if (text === 'NULL') return { ok: true, value: null }
  if (current === null || typeof current === 'string') return { ok: true, value: text }
  if (typeof current === 'number') {
    if (text.trim() === '') return { ok: true, value: null }
    const number = Number(text)
    return Number.isFinite(number) ? { ok: true, value: number } : { ok: false, reason: 'not-a-number' }
  }
  const lower = text.trim().toLowerCase()
  if (lower === '' || lower === 'null') return { ok: true, value: null }
  if (['true', '1', 't', 'yes', '是'].includes(lower)) return { ok: true, value: true }
  if (['false', '0', 'f', 'no', '否'].includes(lower)) return { ok: true, value: false }
  return { ok: false, reason: 'not-a-boolean' }
}

/** The text a cell shows (same as the result grid: NULL dimmed, booleans as words). */
export function cellText(value: EditValue | undefined): string {
  if (value === undefined || value === null) return 'NULL'
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

function changesOf(original: EditRow, row: EditRow): EditRow {
  const changes: Record<string, EditValue> = {}
  for (const [name, value] of Object.entries(row)) {
    if (original[name] !== value) changes[name] = value
  }
  return changes
}

/**
 * The pending changes as the Host expects them, in row order (inserted rows last because they sit at
 * the end): an UPDATE carries the original and only the changed columns, a DELETE the original, an
 * INSERT the typed values — auto-increment / generated columns left NULL are omitted so the server
 * computes them.
 */
export function operationsOf(session: TableEditSession): EditOperation[] {
  const operations: EditOperation[] = []
  session.rows.forEach((row, index) => {
    const original = session.originals[index] ?? null
    if (original === null) {
      if (session.deleted[index] === true) return
      const values: Record<string, EditValue> = {}
      for (const column of session.meta) {
        if (!Object.prototype.hasOwnProperty.call(row, column.name)) continue
        const value = row[column.name]
        if (value === null && (column.generated || column.autoIncrement)) continue
        values[column.name] = value
      }
      // A new row nobody typed into yet is not an edit (an all-NULL insert is no meaningful statement either).
      if (Object.values(values).every((value) => value === null)) return
      if (Object.keys(values).length > 0) operations.push({ kind: 'insert', values })
      return
    }
    if (session.deleted[index] === true) {
      operations.push({ kind: 'delete', original })
      return
    }
    const changes = changesOf(original, row)
    if (Object.keys(changes).length > 0) operations.push({ kind: 'update', original, changes })
  })
  return operations
}

/** How many rows carry a change (edited cells, a delete mark or a typed new row); the same number the preview will carry. */
export function changedRowCount(session: TableEditSession): number {
  return operationsOf(session).length
}

export function isCellEditable(session: TableEditSession, rowIndex: number, column: string): boolean {
  if (session.locator.kind !== 'primary-key' && session.locator.kind !== 'confirmed-unique') return false
  if (session.deleted[rowIndex] === true) return false
  const meta = session.meta.find((candidate) => candidate.name === column)
  if (meta === undefined || meta.generated) return false
  if (session.originals[rowIndex] !== null && session.locator.columns.includes(column)) return false
  return true
}

/* ---------- the store ---------- */

function requestOf(session: TableEditSession, withDigest: boolean) {
  const operations = operationsOf(session)
  const confirmedKey = session.locator.kind === 'confirmed-unique' ? session.locator.columns : undefined
  return {
    connectionId: session.connectionId, ref: session.ref, operations,
    ...(confirmedKey === undefined ? {} : { confirmedKey }),
    ...(withDigest && session.preview !== null ? { previewDigest: session.preview.digest } : {}),
  }
}

export function createTableEditStore(api: DatabaseApi): TableEditStore {
  const store = createStore<TableEditState>({})
  const patch = (key: string, fn: (session: TableEditSession) => TableEditSession): void => {
    store.update((s) => (key in s ? { ...s, [key]: fn(s[key]!) } : s))
  }
  const load = async (session: TableEditSession): Promise<void> => {
    patch(session.key, (current) => ({ ...current, status: 'loading', error: null }))
    try {
      const page = await unwrap(api.readTableRows(session.connectionId, session.ref, EDIT_ROWS))
      const originals = page.rows
      patch(session.key, (current) => ({
        ...current, status: 'ready', columns: page.columns, truncated: page.truncated,
        rows: originals, originals, deleted: originals.map(() => false), preview: null, error: null,
      }))
    } catch (error) {
      patch(session.key, (current) => ({ ...current, status: 'ready', error: toErrorInfo(error) }))
    }
  }
  return {
    ...store,
    async open(connectionId, ref, description) {
      const key = tableKey(ref)
      const existing = store.getSnapshot()[key]
      // Switching sections away and back must not cost the user their pending edits: an open session
      // with changes is left alone (⟳ is disabled while there are changes, for the same reason).
      if (existing !== undefined && (changedRowCount(existing) > 0 || existing.status !== 'ready')) return
      const confirmedKey = existing?.locator.kind === 'confirmed-unique' ? existing.locator.columns : null
      const base: TableEditSession = {
        key, connectionId, ref, status: 'loading', columns: existing?.columns ?? [], meta: columnMetaOf(description),
        locator: rowLocatorOf(description, confirmedKey),
        rows: [], originals: [], deleted: [], truncated: false, preview: null, error: null, applied: null,
      }
      store.update((s) => ({ ...s, [key]: base }))
      await load(base)
    },
    setCell(key, rowIndex, column, value) {
      patch(key, (session) => {
        const row = session.rows[rowIndex]
        if (row === undefined || !isCellEditable(session, rowIndex, column) || row[column] === value) return session
        const rows = [...session.rows]
        rows[rowIndex] = Object.freeze({ ...row, [column]: value })
        return { ...session, rows, preview: null, error: null }
      })
    },
    markDeleted(key, rowIndex, deleted) {
      patch(key, (session) => {
        if ((session.locator.kind !== 'primary-key' && session.locator.kind !== 'confirmed-unique') || session.rows[rowIndex] === undefined) return session
        if (session.originals[rowIndex] === null) {
          // A new row withdrawn: it never existed, so it leaves the grid instead of being marked.
          if (!deleted) return session
          const keep = (_: unknown, index: number): boolean => index !== rowIndex
          return {
            ...session,
            rows: session.rows.filter(keep), originals: session.originals.filter(keep), deleted: session.deleted.filter(keep),
            preview: null, error: null,
          }
        }
        const marked = [...session.deleted]
        marked[rowIndex] = deleted
        return { ...session, deleted: marked, preview: null, error: null }
      })
    },
    insertRow(key) {
      patch(key, (session) => {
        if (session.locator.kind !== 'primary-key' && session.locator.kind !== 'confirmed-unique') return session
        const row: Record<string, EditValue> = {}
        for (const column of session.meta) row[column.name] = null
        return {
          ...session,
          rows: [...session.rows, Object.freeze(row)], originals: [...session.originals, null], deleted: [...session.deleted, false],
          preview: null, error: null,
        }
      })
    },
    discard(key) {
      patch(key, (session) => {
        if (session.originals.some((original) => original === null)) {
          // Inserted rows disappear; everything else returns to the original values.
          const rows: EditRow[] = []
          const originals: (EditRow | null)[] = []
          session.originals.forEach((original, index) => {
            if (original === null) return
            rows.push(original); originals.push(original)
          })
          return { ...session, rows, originals, deleted: rows.map(() => false), preview: null, error: null }
        }
        return { ...session, rows: session.originals as readonly EditRow[], deleted: session.originals.map(() => false), preview: null, error: null }
      })
    },
    confirmKey(key, columns) {
      patch(key, (session) => ({ ...session, locator: { kind: 'confirmed-unique', columns: [...columns] }, preview: null, error: null }))
    },
    clearPreview(key) {
      patch(key, (session) => (session.preview === null ? session : { ...session, preview: null, error: null }))
    },
    async preview(key) {
      const session = store.getSnapshot()[key]
      if (session === undefined || session.status !== 'ready') return
      if (operationsOf(session).length === 0) return
      patch(key, (current) => ({ ...current, status: 'previewing', error: null }))
      try {
        const preview = await unwrap(api.previewTableEdit(requestOf(session, false)))
        patch(key, (current) => ({ ...current, status: 'ready', preview }))
      } catch (error) {
        patch(key, (current) => ({ ...current, status: 'ready', error: toErrorInfo(error) }))
      }
    },
    async apply(key) {
      const session = store.getSnapshot()[key]
      if (session === undefined || session.status !== 'ready' || session.preview === null) return
      patch(key, (current) => ({ ...current, status: 'applying', error: null }))
      try {
        const result = await unwrap(api.applyTableEdit(requestOf(session, true)))
        patch(key, (current) => ({ ...current, applied: result.affectedRows, preview: null }))
      } catch (error) {
        patch(key, (current) => ({ ...current, status: 'ready', error: toErrorInfo(error) }))
        return
      }
      await load(store.getSnapshot()[key]!)
    },
    close(key) {
      store.update((s) => {
        if (!(key in s)) return s
        const { [key]: _dropped, ...rest } = s
        return rest
      })
    },
    forgetConnection(connectionId) {
      store.update((s) => {
        const next: Record<string, TableEditSession> = {}
        for (const [key, session] of Object.entries(s)) if (session.connectionId !== connectionId) next[key] = session
        return next
      })
    },
  }
}
