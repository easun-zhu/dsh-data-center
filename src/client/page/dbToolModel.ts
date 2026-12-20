/**
 * The tool card of `db_read` / `db_explain` (design §10 "toolview 表格"): a pure model of what the card
 * shows at each stage, built from the call's arguments (pending) and from the durable presentation
 * payload the Host attached to the result (`presentationMeta`). Pure so it can be tested in Node.
 */

export interface ToolViewBlockLike {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly block: {
    readonly argsRaw?: string
    readonly args?: unknown
    readonly content?: readonly { readonly type: string; readonly text?: string }[]
    readonly isError?: boolean
    readonly error?: { readonly name: string; readonly code: string; readonly reason?: string }
    readonly meta?: unknown
  }
}

export interface DbRunMetaLike {
  readonly kind: 'dsh-data-center/run'
  readonly decision?: 'allow' | 'ask'
  readonly state?: string
  /** The target as the Host names it (D27): name plus the environment label / tint when there is one. */
  readonly connection?: { readonly name?: string; readonly environment?: string; readonly color?: string }
  readonly statements?: readonly { readonly index: number; readonly sql: string; readonly categories: readonly string[]; readonly status: string; readonly affectedRows?: number; readonly durationMs?: number }[]
  readonly results?: readonly { readonly columns: readonly { readonly name: string; readonly type: string }[]; readonly rows: readonly (readonly unknown[])[]; readonly rowCount: number; readonly truncated: boolean }[]
}

export interface DbExplainMetaLike {
  readonly kind: 'dsh-data-center/explain'
  readonly analyze?: boolean
  readonly format?: 'json' | 'text'
  readonly plan?: string
  readonly summary?: { readonly nodes: readonly { readonly depth: number; readonly operation: string; readonly table?: string; readonly index?: string; readonly rows?: number; readonly cost?: number }[]; readonly tables: readonly { readonly name: string; readonly rows?: number; readonly index?: string }[] }
  readonly connection?: { readonly name?: string; readonly environment?: string; readonly color?: string }
}

export interface CardStatement {
  readonly index: number
  readonly sql: string
  readonly categories: readonly string[]
  readonly status?: string
  readonly affectedRows?: number
  readonly durationMs?: number
}

export interface CardResult {
  readonly columns: readonly { readonly name: string; readonly type?: string }[]
  readonly rows: readonly (readonly unknown[])[]
  readonly rowCount: number
  readonly truncated: boolean
}

export interface DbCardModel {
  readonly state: 'pending' | 'ok' | 'error'
  /** One line: rows / affected / error. */
  readonly summary: string
  readonly statements: readonly CardStatement[]
  readonly results: readonly CardResult[]
  readonly error?: string
  readonly decision?: 'allow' | 'ask'
  /** The target connection's environment label and tint (D27); absent when the connection has none or the record predates it. */
  readonly environment?: string
  readonly environmentColor?: string
}

/** The statements of a call from its arguments, before any result exists. */
export function statementsOfArgs(args: unknown): readonly string[] {
  if (typeof args !== 'object' || args === null) return []
  const record = args as Record<string, unknown>
  if (typeof record.script === 'string') return [record.script]
  if (Array.isArray(record.statements)) return record.statements.map((statement) => String(statement))
  return typeof record.sql === 'string' ? [record.sql] : []
}

export function parseArgsRaw(argsRaw: string | undefined, args: unknown): readonly string[] {
  if (typeof args === 'object' && args !== null) return statementsOfArgs(args)
  if (typeof argsRaw !== 'string' || argsRaw === '') return []
  try {
    return statementsOfArgs(JSON.parse(argsRaw))
  } catch {
    return []
  }
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

function runMeta(meta: unknown): DbRunMetaLike | undefined {
  return typeof meta === 'object' && meta !== null && (meta as { kind?: unknown }).kind === 'dsh-data-center/run' ? meta as DbRunMetaLike : undefined
}

export function dbRunCardModel(tool: 'db_read' | 'db_execute', view: ToolViewBlockLike | undefined): DbCardModel {
  const phase = view?.phase ?? 'preparing'
  const block = view?.block ?? {}
  const pending: CardStatement[] = parseArgsRaw(block.argsRaw, block.args).map((sql, index) => ({ index, sql, categories: [] }))
  if (phase !== 'result') {
    return { state: 'pending', summary: `${pending.length} statement(s)`, statements: pending, results: [] }
  }
  const meta = runMeta(block.meta)
  const failed = block.isError === true
  const errorText = failed ? (block.error?.reason ?? block.content?.find((item) => item.type === 'text')?.text ?? block.error?.code ?? 'failed') : undefined
  if (meta === undefined) {
    // No presentation payload (older record, or a failure before the run): fall back to the arguments.
    return failed
      ? { state: 'error', summary: 'failed', statements: pending, results: [], error: errorText }
      : { state: 'ok', summary: 'done', statements: pending, results: [] }
  }
  const statements: CardStatement[] = (meta.statements ?? []).map((statement) => ({
    index: statement.index, sql: statement.sql, categories: statement.categories, status: statement.status,
    ...(statement.affectedRows === undefined ? {} : { affectedRows: statement.affectedRows }),
    ...(statement.durationMs === undefined ? {} : { durationMs: statement.durationMs }),
  }))
  const results: CardResult[] = (meta.results ?? []).map((result) => ({
    columns: result.columns.map((column) => ({ name: column.name, type: column.type })),
    rows: result.rows, rowCount: result.rowCount, truncated: result.truncated,
  }))
  const rows = results.reduce((sum, result) => sum + result.rowCount, 0)
  const affected = statements.reduce((sum, statement) => sum + (statement.affectedRows ?? 0), 0)
  const errored = statements.find((statement) => statement.status === 'error')
  const state = failed || meta.state === 'failed' || errored !== undefined ? 'error' : 'ok'
  // db_execute speaks in affected rows (its row sets are RETURNING / locking reads); db_read in rows.
  const summary = errored !== undefined
    ? `statement ${errored.index + 1} failed`
    : failed ? 'failed'
      : meta.state === 'cancelled' ? 'cancelled'
        : tool === 'db_execute' && affected > 0 ? `${affected} row(s) affected`
          : results.length > 0 ? `${rows} row(s)` : 'done'
  return {
    state, summary: clip(summary, 80), statements, results,
    ...(errorText === undefined ? {} : { error: errorText }),
    ...(meta.decision === undefined ? {} : { decision: meta.decision }),
    ...(meta.connection?.environment === undefined ? {} : { environment: meta.connection.environment, ...(meta.connection.color === undefined ? {} : { environmentColor: meta.connection.color }) }),
  }
}

export interface DbExplainCardModel {
  readonly state: 'pending' | 'ok' | 'error'
  readonly summary: string
  readonly meta?: DbExplainMetaLike
  readonly sql: string
  readonly error?: string
  /** D27: the target's environment label and tint, when it has one. */
  readonly environment?: string
  readonly environmentColor?: string
}

export function dbExplainCardModel(view: ToolViewBlockLike | undefined): DbExplainCardModel {
  const phase = view?.phase ?? 'preparing'
  const block = view?.block ?? {}
  const sql = parseArgsRaw(block.argsRaw, block.args)[0] ?? ''
  if (phase !== 'result') return { state: 'pending', summary: 'explaining', sql }
  const meta = typeof block.meta === 'object' && block.meta !== null && (block.meta as { kind?: unknown }).kind === 'dsh-data-center/explain' ? block.meta as DbExplainMetaLike : undefined
  const environment = meta?.connection?.environment === undefined ? {} : { environment: meta.connection.environment, ...(meta.connection.color === undefined ? {} : { environmentColor: meta.connection.color }) }
  if (block.isError === true) {
    return { state: 'error', summary: 'failed', sql, error: block.error?.reason ?? block.content?.find((item) => item.type === 'text')?.text ?? block.error?.code, ...environment }
  }
  return { state: 'ok', summary: meta?.analyze ? 'actual plan' : 'estimated plan', sql, ...(meta === undefined ? {} : { meta }), ...environment }
}
