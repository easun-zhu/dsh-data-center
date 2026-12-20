/**
 * Execution history (design §11 `history`, D29): the owner's manual runs as a ring of the last
 * HISTORY_KEEP rows of the storage domain. The key, clip, trim and page rules are pure functions so
 * they can be pinned without storage; `ExecutionHistory` writes the `running` row when a run starts and
 * settles it with the final state, duration and error code.
 *
 * Only `service.runManual` lands here. Agent runs are already in the conversation log; a table edit's
 * apply and the grid's own SELECT are the plugin's statements, not the user's. History is best effort:
 * a storage failure costs the row, never the run.
 */
import { HISTORY_KEEP, HISTORY_SQL_MAX, type HistoryEntry, type HistoryRecord, type HistoryState } from '../../shared/index.ts'

/** What the Domain needs of the storage domain; `storage/repositories.ts` implements it. */
export interface HistoryStore {
  /** Inserts or replaces the record under `key` (a key becomes a file name there, so it stays path-safe). */
  put(key: string, record: HistoryRecord): Promise<void>
  delete(key: string): Promise<void>
  /** Every key, in no particular order. */
  keys(): Promise<readonly string[]>
}

/**
 * `<startedAt, 13 digits>-<seq, 4 digits>`: only digits and `-`, which is the per-record unit's key
 * alphabet, and — both parts being fixed width — key order is time order. `seq` keeps two runs that
 * start in the same millisecond apart.
 */
export function historyKey(at: number, seq: number): string {
  const sequence = ((Math.trunc(seq) % 10_000) + 10_000) % 10_000
  return `${String(Math.max(0, Math.trunc(at))).padStart(13, '0')}-${String(sequence).padStart(4, '0')}`
}

/**
 * The script as it may be stored: at most HISTORY_SQL_MAX bytes of UTF-8, cut at a code point
 * boundary (never between the two halves of a surrogate pair). `truncated` says whether anything
 * was cut — the UI shows it so a clipped statement is not mistaken for the whole script.
 */
export function clipHistorySql(sql: string): { readonly sql: string; readonly truncated: boolean } {
  if (Buffer.byteLength(sql, 'utf8') <= HISTORY_SQL_MAX) return { sql, truncated: false }
  // Byte length grows with every code unit, so the longest prefix that fits is found by bisection.
  let fits = 0
  let tooLong = sql.length
  while (fits < tooLong) {
    const middle = Math.ceil((fits + tooLong) / 2)
    if (Buffer.byteLength(sql.slice(0, middle), 'utf8') <= HISTORY_SQL_MAX) fits = middle
    else tooLong = middle - 1
  }
  const end = fits > 0 && sql.charCodeAt(fits - 1) >= 0xD800 && sql.charCodeAt(fits - 1) <= 0xDBFF ? fits - 1 : fits
  return { sql: sql.slice(0, end), truncated: true }
}

/** The `running` row of a run that is about to start — the only state written at the start. */
export function historyEntryOf(start: Omit<HistoryRecord, 'state' | 'truncated'>): HistoryRecord {
  const clipped = clipHistorySql(start.sql)
  return Object.freeze({
    at: start.at, connectionId: start.connectionId, database: start.database, sql: clipped.sql, state: 'running' as const, truncated: clipped.truncated,
  })
}

/** The keys beyond the newest HISTORY_KEEP, oldest first: what gets deleted after a write. */
export function trimHistoryKeys(keys: readonly string[]): readonly string[] {
  const sorted = [...keys].sort()
  return sorted.slice(0, Math.max(0, sorted.length - HISTORY_KEEP))
}

export interface HistoryOutcome {
  readonly state: Exclude<HistoryState, 'running'>
  /** The Domain error code of a failed run (`database/…`); absent for the other outcomes. */
  readonly errorCode?: string
}

/** The row a run started; `finish` settles it. */
export interface HistoryRun {
  readonly key: string
  readonly record: HistoryRecord
  /** Replaces the row with the outcome and the run's duration (now − at); never throws. */
  finish(outcome: HistoryOutcome): Promise<void>
}

export interface ExecutionHistoryDeps {
  readonly now?: () => number
  /** The switch `preferences.history.enabled` (D29); absent, or a read that fails, means on. */
  readonly enabled?: () => boolean | Promise<boolean>
}

export class ExecutionHistory {
  readonly #store: HistoryStore
  readonly #now: () => number
  readonly #enabled: (() => boolean | Promise<boolean>) | undefined
  /** Keeps keys unique within one millisecond; it wraps at 10 000 — runs in other milliseconds differ by `at` anyway. */
  #seq = 0

  constructor(store: HistoryStore, deps: ExecutionHistoryDeps = {}) {
    this.#store = store
    this.#now = deps.now ?? Date.now
    this.#enabled = deps.enabled
  }

  /**
   * Writes the `running` row, then trims the ring (only this write adds a row). Undefined when history
   * is off or the write failed: the run goes on without a row.
   */
  async begin(input: { readonly connectionId: string; readonly database: string; readonly sql: string }): Promise<HistoryRun | undefined> {
    if (this.#enabled !== undefined && !(await Promise.resolve(this.#enabled()).catch(() => true))) return undefined
    const at = this.#now()
    this.#seq = (this.#seq + 1) % 10_000
    const key = historyKey(at, this.#seq)
    const record = historyEntryOf({ at, connectionId: input.connectionId, database: input.database, sql: input.sql })
    try {
      await this.#store.put(key, record)
    } catch {
      return undefined
    }
    try {
      for (const stale of trimHistoryKeys(await this.#store.keys())) await this.#store.delete(stale)
    } catch {
      /* the ring is trimmed on the next write */
    }
    const store = this.#store
    const now = this.#now
    const run: HistoryRun = Object.freeze({
      key,
      record,
      finish: async (outcome: HistoryOutcome) => {
        const settled: HistoryRecord = Object.freeze({
          ...record,
          state: outcome.state,
          durationMs: Math.max(0, now() - at),
          ...(outcome.errorCode === undefined ? {} : { error: Object.freeze({ code: outcome.errorCode }) }),
        })
        await store.put(key, settled).catch(() => undefined)
      },
    })
    return run
  }
}

export interface HistoryPageRequest {
  /** Only this connection's runs; null / undefined = every connection. */
  readonly connectionId?: string | null
  /** At most this many rows. */
  readonly limit: number
  /** The key of the oldest row the client holds; the page continues strictly below it. */
  readonly before?: string | null
}

function newestFirst(left: readonly [string, HistoryRecord], right: readonly [string, HistoryRecord]): number {
  return left[0] < right[0] ? 1 : left[0] > right[0] ? -1 : 0
}

/**
 * A page of history, newest first: the connection's rows (or all), cut strictly below the `before`
 * cursor, at most `limit` of them. Pure: the repository hands over its rows and returns the result.
 */
export function pageHistory(rows: Iterable<readonly [string, HistoryRecord]>, request: HistoryPageRequest): readonly HistoryEntry[] {
  const before = request.before ?? null
  const entries = [...rows]
    .filter(([, record]) => request.connectionId === undefined || request.connectionId === null || record.connectionId === request.connectionId)
    .filter(([key]) => before === null || key < before)
    .sort(newestFirst)
    .slice(0, Math.max(0, Math.trunc(request.limit)))
  return Object.freeze(entries.map(([key, record]) => Object.freeze({ key, ...record }) satisfies HistoryEntry))
}
