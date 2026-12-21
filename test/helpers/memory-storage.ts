/** Pure in-memory implementation of the DSH storage-domain surface used by kernel tests. */
export class MemoryStorageDomain {
  readonly #opened = new Map<string, { readonly spec: SpecLike; readonly tables: Map<string, MemoryTable>; closed: boolean }>()

  async open(spec: SpecLike) {
    if (this.#opened.has(spec.name)) throw new Error(`domain already open: ${spec.name}`)
    const tables = new Map<string, MemoryTable>()
    for (const [name, tableSpec] of Object.entries(spec.tables)) tables.set(name, new MemoryTable(tableSpec.valueSchema))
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

export class MemoryTable {
  readonly #data = new Map<string, unknown>()
  readonly #schema: { parse(value: unknown): unknown }
  constructor(schema: { parse(value: unknown): unknown }) { this.#schema = schema }
  get(key: string) { return this.#data.get(key) as never }
  entries() { return this.#data.entries() as never }
  keys() { return this.#data.keys() }
  get size() { return this.#data.size }
  async put(key: string, value: unknown) { this.#data.set(key, this.#schema.parse(value)) }
  async delete(key: string) { return this.#data.delete(key) }
  async update(key: string, fn: (value: unknown) => unknown) {
    const next = this.#schema.parse(fn(this.#data.get(key)))
    this.#data.set(key, next)
    return next as never
  }
}
