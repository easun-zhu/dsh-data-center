/**
 * Where the user is inside a connection's detail (review P1-2): the selected 库, the list section, the table
 * or routine whose detail replaces the lists, the table detail's section and the table list's quick filter.
 * Only the active editor tab is mounted, so component state was lost on every tab switch — and 「生成 SQL」
 * always jumps to a SQL tab, so "look at a table → generate → come back" re-climbed from the top each time.
 * The position lives here, per connection, for as long as the page lives: it is not persisted (a reload starts
 * at the top, like the browse cache, which is dropped with the connection) and it survives a disconnect,
 * a reconnect and an edit, after which the lists reload around it. The object search (D28) lands on
 * `showObject` directly: the store is always there, whether or not the detail tab is mounted.
 *
 * The invariants live here: a table and a routine never replace the lists at once (`target`), 「←」 lands on
 * the list the object came from (`section` follows the target), and the table list's filter belongs to the
 * selected 库 and goes with it.
 */
import type { ObjectHit, RoutineKind } from '../../shared/index.ts'
import { createStore, type Store } from './snapshot.ts'

/** The lists on the right of the 库 column. */
export type DetailSection = 'tables' | 'routines' | 'sessions'
/** The tabs of a table's detail (page/TableDetail.tsx). */
export type TableSection = 'data' | 'columns' | 'indexes' | 'foreignKeys' | 'ddl'

/** A table or view whose detail (数据 / 列 / 索引 / 外键 / DDL) replaces the lists; `schema` where the engine has one. */
export interface DetailTableTarget { readonly kind: 'table'; readonly name: string; readonly schema?: string }
/** A procedure or function whose source replaces the lists (M3). */
export interface DetailRoutineTarget { readonly kind: 'routine'; readonly name: string; readonly routineKind: RoutineKind; readonly schema?: string }
export type DetailTarget = DetailTableTarget | DetailRoutineTarget

export interface DetailNav {
  /** The selected 库; null until the user picks one. */
  readonly database: string | null
  readonly section: DetailSection
  /** What replaces the lists; null while they show. */
  readonly target: DetailTarget | null
  /** The table detail's section; undefined until the user picks one (the detail then opens on 数据). */
  readonly tableSection: TableSection | undefined
  readonly tableFilter: string
}

/** Per connection; a connection without an entry has never been navigated and reads as `EMPTY_NAV`. */
export type DetailNavState = Readonly<Record<string, DetailNav>>

export const EMPTY_NAV: DetailNav = Object.freeze({ database: null, section: 'tables', target: null, tableSection: undefined, tableFilter: '' })

export interface DetailNavStore extends Store<DetailNavState> {
  /** Picks a 库: its tables show, whatever detail was open closes, and the filter goes with the previous 库. */
  pickDatabase(id: string, database: string): void
  /** Shows another list (表 / 过程 / 会话); the lists must be showing. */
  setSection(id: string, section: DetailSection): void
  /** Opens a table's detail from the list, on its default section; 「←」 lands on the tables list. */
  openTable(id: string, target: DetailTableTarget): void
  /** Opens a routine's source from the list; 「←」 lands on the routines list. */
  openRoutine(id: string, target: DetailRoutineTarget): void
  /** 「←」 from a detail: the lists show again. */
  closeTarget(id: string): void
  setTableSection(id: string, section: TableSection): void
  setTableFilter(id: string, text: string): void
  /**
   * Lands on an object-search hit (D28) wherever its connection's detail is: its 库, its detail in place of
   * the lists, and — for a table — the given section (the structure for a plain click, 数据 for Alt / ⌘).
   */
  showObject(id: string, hit: ObjectHit, section: TableSection | undefined): void
  /** Drops a deleted connection's position. */
  forget(id: string): void
}

export function createDetailNavStore(): DetailNavStore {
  const store = createStore<DetailNavState>({})
  const patch = (id: string, fn: (nav: DetailNav) => DetailNav): void => {
    // A change that changes nothing (the same section again) leaves the snapshot — and the listeners — alone.
    store.update((s) => { const current = s[id] ?? EMPTY_NAV; const next = fn(current); return next === current ? s : { ...s, [id]: next } })
  }
  /** The hit's target without its `database`, which the nav holds on its own. */
  const targetOf = (hit: ObjectHit): DetailTarget => {
    const schema = hit.schema === undefined ? {} : { schema: hit.schema }
    return hit.kind === 'procedure' || hit.kind === 'function'
      ? { kind: 'routine', name: hit.name, routineKind: hit.kind, ...schema }
      : { kind: 'table', name: hit.name, ...schema }
  }
  return {
    ...store,
    pickDatabase(id, database) {
      patch(id, (nav) => ({ ...EMPTY_NAV, database, tableFilter: nav.database === database ? nav.tableFilter : '' }))
    },
    setSection(id, section) { patch(id, (nav) => (nav.section === section ? nav : { ...nav, section })) },
    openTable(id, target) { patch(id, (nav) => ({ ...nav, section: 'tables', target, tableSection: undefined })) },
    openRoutine(id, target) { patch(id, (nav) => ({ ...nav, section: 'routines', target, tableSection: undefined })) },
    closeTarget(id) { patch(id, (nav) => (nav.target === null ? nav : { ...nav, target: null, tableSection: undefined })) },
    setTableSection(id, tableSection) { patch(id, (nav) => (nav.tableSection === tableSection ? nav : { ...nav, tableSection })) },
    setTableFilter(id, tableFilter) { patch(id, (nav) => (nav.tableFilter === tableFilter ? nav : { ...nav, tableFilter })) },
    showObject(id, hit, section) {
      const target = targetOf(hit)
      patch(id, () => ({
        database: hit.database, section: target.kind === 'routine' ? 'routines' : 'tables', target,
        tableSection: target.kind === 'table' ? section : undefined, tableFilter: '',
      }))
    },
    forget(id) {
      store.update((s) => {
        if (!(id in s)) return s
        const { [id]: _dropped, ...rest } = s
        return rest
      })
    },
  }
}
