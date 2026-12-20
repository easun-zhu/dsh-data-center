/**
 * An in-memory stand-in for the storage domain behind `DataCenterDomain`, for the repositories in
 * `host/storage/`. It enforces the one rule DSH's per-record unit enforces on every write: a key becomes
 * a file name and must match `/^[a-zA-Z0-9_-]+/` (`@deepseek-ai/dsh-storage-json/src/per-record-unit.ts`),
 * so a repository that derives keys from foreign ids (session ids, connection ids) meets the same rejection
 * here as in a running DSH. The real unit lives inside DSH and is not importable from these tests.
 */
import type { ConnectionRecord } from '../../src/host/domain/index.ts'
import type { DataCenterDomain, DiagnosticRecord, KvTableLike } from '../../src/host/storage/index.ts'
import type { Preferences } from '../../src/host/storage/spec.ts'
import type { AiPolicy, HistoryRecord, SessionBinding } from '../../src/shared/index.ts'

/** Mirrors `SAFE_KEY_RE` in DSH's per-record unit. */
export const DSH_SAFE_KEY_RE = /^[a-zA-Z0-9_-]+$/

/** Throws the way the per-record unit does when a key would not be a safe path segment. */
export function assertPathSafeKey(table: string, key: string): void {
  if (!DSH_SAFE_KEY_RE.test(key)) {
    throw new Error(`unit 'dsh_data_center': per-record key '${key}' is not path-safe (must match ${DSH_SAFE_KEY_RE}) [table ${table}]`)
  }
}

export class FakeKvTable<V> implements KvTableLike<V> {
  readonly rows = new Map<string, V>()
  readonly name: string

  constructor(name: string) {
    this.name = name
  }

  get(key: string): V | undefined {
    return this.rows.get(key)
  }

  entries(): IterableIterator<[string, V]> {
    return [...this.rows.entries()][Symbol.iterator]()
  }

  keys(): IterableIterator<string> {
    return [...this.rows.keys()][Symbol.iterator]()
  }

  get size(): number {
    return this.rows.size
  }

  async put(key: string, value: V): Promise<void> {
    assertPathSafeKey(this.name, key)
    this.rows.set(key, value)
  }

  async delete(key: string): Promise<boolean> {
    assertPathSafeKey(this.name, key)
    return this.rows.delete(key)
  }

  async update(key: string, fn: (current: V) => V): Promise<V> {
    assertPathSafeKey(this.name, key)
    const current = this.rows.get(key)
    if (current === undefined) throw new Error(`missing-key: ${key}`)
    const next = fn(current)
    this.rows.set(key, next)
    return next
  }
}

/** The tables of `dsh_data_center` as the Host opens them; `global` is a plain slot. */
export interface FakeDataCenterDomain extends DataCenterDomain {
  readonly tables: {
    readonly connections: FakeKvTable<ConnectionRecord>
    readonly policy: FakeKvTable<AiPolicy>
    readonly preferences: FakeKvTable<Preferences>
    readonly ai_sessions: FakeKvTable<SessionBinding>
    readonly diagnostics: FakeKvTable<DiagnosticRecord>
    readonly history: FakeKvTable<HistoryRecord>
  }
}

export function fakeDataCenterDomain(): FakeDataCenterDomain {
  const connections = new FakeKvTable<ConnectionRecord>('connections')
  const policy = new FakeKvTable<AiPolicy>('policy')
  const preferences = new FakeKvTable<Preferences>('preferences')
  const ai_sessions = new FakeKvTable<SessionBinding>('ai_sessions')
  const diagnostics = new FakeKvTable<DiagnosticRecord>('diagnostics')
  const history = new FakeKvTable<HistoryRecord>('history')
  const tables = { connections, policy, preferences, ai_sessions, diagnostics, history }
  const lookup: Readonly<Record<string, object>> = tables
  let global: { lastConnectionId: string | null } = { lastConnectionId: null }
  const domain = {
    name: 'dsh_data_center',
    tables,
    table: (name: string): object => {
      const table = lookup[name]
      if (table === undefined) throw new Error(`no fake table ${name}`)
      return table
    },
    global: {
      get: () => global,
      set: async (value: { lastConnectionId: string | null }) => { global = { lastConnectionId: value.lastConnectionId } },
    },
    close: async () => {},
  }
  // The real handle narrows `table(name)` per literal; the fake keeps one lookup and is cast to that shape.
  return domain as unknown as FakeDataCenterDomain
}
