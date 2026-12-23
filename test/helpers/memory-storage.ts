/** Pure in-memory implementation of the DSH storage-domain surface used by kernel tests. */
export class MemoryStorageDomain {
  readonly #opened = new Map<string, { readonly spec: SpecLike; readonly tables: Map<string, MemoryTable>; closed: boolean }>()
  /** Survives close/open so tests can model a host restart without changing the medium. */
  readonly #persisted = new Map<string, { readonly spec: SpecLike; readonly tables: Map<string, Map<string, unknown>> }>()
  #writeHook?: WriteHook

  /**
   * Installs a hook invoked before every `put`/`update`. Throwing rejects the write before any
   * mutation, which lets a test model a transient or permanent storage failure deterministically.
   */
  setWriteHook(hook: WriteHook | undefined): void { this.#writeHook = hook }

  async open(spec: SpecLike) {
    if (this.#opened.has(spec.name)) throw new Error(`domain already open: ${spec.name}`)
    let persisted = this.#persisted.get(spec.name)
    if (persisted === undefined) {
      persisted = { spec, tables: new Map() }
      this.#persisted.set(spec.name, persisted)
    }
    const tables = new Map<string, MemoryTable>()
    for (const [name, tableSpec] of Object.entries(spec.tables)) {
      const data = persisted.tables.get(name) ?? new Map<string, unknown>()
      persisted.tables.set(name, data)
      tables.set(name, new MemoryTable(tableSpec.valueSchema, data, (operation, key) => this.#writeHook?.(spec.name, name, key, operation)))
    }
    const record = { spec, tables, closed: false }
    this.#opened.set(spec.name, record)
    return {
      name: spec.name,
      table: (name: string) => {
        if (record.closed) throw new Error(`domain closed: ${spec.name}`)
        const table = tables.get(name)
        if (table === undefined) throw new Error(`unknown table ${spec.name}.${name}`)
        return table
      },
      close: async () => { record.closed = true; this.#opened.delete(spec.name) },
    }
  }
  get(name: string) { return this.#opened.get(name) }
  isOpen(name: string): boolean { return this.#opened.has(name) }
}

interface SpecLike {
  readonly name: string
  readonly tables: Record<string, { readonly valueSchema: { parse(value: unknown): unknown } }>
}

export type WriteHook = (domain: string, table: string, key: string, operation: 'put' | 'update') => Promise<void> | void

export class MemoryTable {
  readonly #data: Map<string, unknown>
  readonly #schema: { parse(value: unknown): unknown }
  readonly #beforeWrite?: (operation: 'put' | 'update', key: string) => Promise<void> | void
  constructor(schema: { parse(value: unknown): unknown }, data: Map<string, unknown> = new Map(), beforeWrite?: (operation: 'put' | 'update', key: string) => Promise<void> | void) {
    this.#schema = schema
    this.#data = data
    this.#beforeWrite = beforeWrite
  }
  get(key: string) { return this.#data.get(key) as never }
  entries() { return this.#data.entries() as never }
  keys() { return this.#data.keys() }
  get size() { return this.#data.size }
  async put(key: string, value: unknown) {
    await this.#beforeWrite?.('put', key)
    this.#data.set(key, this.#schema.parse(value))
  }
  async delete(key: string) { return this.#data.delete(key) }
  async update(key: string, fn: (value: unknown) => unknown) {
    await this.#beforeWrite?.('update', key)
    const next = this.#schema.parse(fn(this.#data.get(key)))
    this.#data.set(key, next)
    return next as never
  }
}
