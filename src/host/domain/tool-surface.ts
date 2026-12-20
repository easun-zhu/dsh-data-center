import { rejectCallerAndTargetFields } from './authorization.ts'
import { DomainError, type InspectAction, type TableRef } from '../../shared/index.ts'
import {
  analyzeSql,
  assertNoRawTransactionControl,
  type AnalyzeOptions,
  type AnalyzedStatement,
  type SqlDialect,
} from './sql-risk.ts'

/**
 * The closed tool surface (design §10, D16). `params` is deliberately absent from db_read: statements
 * run as their exact text (M0: no parameter road), so a model that inlines values is told so up front.
 * `target` (D21) names one of the conversation's bound connections by its saved name — absent means the
 * primary; the Domain refuses any name the user did not bind, so it is not a way to pick a server.
 */
export const TOOL_SURFACES = Object.freeze({
  db_inspect: Object.freeze({
    intent: 'metadata',
    allowedArguments: Object.freeze(['action', 'ref', 'scope', 'target']),
  }),
  db_read: Object.freeze({
    intent: 'read',
    allowedArguments: Object.freeze(['sql', 'maxRows', 'target']),
  }),
  db_explain: Object.freeze({
    intent: 'explain',
    allowedArguments: Object.freeze(['sql', 'analyze', 'target']),
  }),
  db_execute: Object.freeze({
    intent: 'write',
    allowedArguments: Object.freeze(['statements', 'script', 'stopOnError', 'target']),
  }),
} as const)

export const INSPECT_ACTIONS: readonly InspectAction[] = Object.freeze(['serverInfo', 'objects', 'describe', 'ddl', 'routines', 'sessions'])

export type AgentToolName = keyof typeof TOOL_SURFACES
export type SqlAgentToolName = 'db_read' | 'db_explain' | 'db_execute'

export function isAgentToolName(name: string): name is AgentToolName {
  return Object.prototype.hasOwnProperty.call(TOOL_SURFACES, name)
}

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new DomainError('database/invalid-request', message, details)
}

/** A plain read: conservatively classified read-only and taking no locks. */
function isPlainRead(statement: AnalyzedStatement): boolean {
  return statement.categories.length === 1 && statement.categories[0] === 'read' && !statement.locks
}

/**
 * Strict allowlist, not a silently-normalizing parser: Host-owned identity and
 * target fields fail loudly, and legacy names such as db_query do not exist.
 */
export function validateToolArguments(name: string, input: unknown): Readonly<Record<string, unknown>> {
  if (!isAgentToolName(name)) invalid(`Unknown database tool "${name}".`, { field: 'name' })
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    invalid('Tool arguments must be an object.', { field: 'arguments' })
  }
  const args = input as Record<string, unknown>
  rejectCallerAndTargetFields(args)
  const allowed = new Set<string>(TOOL_SURFACES[name].allowedArguments)
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) invalid(`Unknown or Host-owned tool argument "${key}".`, { field: key })
  }
  return args
}

function requireSqlString(args: Readonly<Record<string, unknown>>): string {
  if (typeof args.sql !== 'string' || args.sql.trim().length === 0) invalid('sql must be a non-empty string.', { field: 'sql' })
  return args.sql
}

function assertPlainRead(statement: AnalyzedStatement): void {
  if (!isPlainRead(statement)) {
    const hints = statement.locks
      ? ' Locking reads (FOR UPDATE) block other sessions; pass them to db_execute so they can be confirmed.'
      : ' Use db_execute for any write.'
    throw new DomainError(
      'database/write-not-allowed',
      `This statement may modify data, take locks, or has an unknown risk.${hints}`,
      { categories: statement.categories, locks: statement.locks },
    )
  }
}

function executeScriptInputs(args: Readonly<Record<string, unknown>>): readonly string[] {
  const hasScript = Object.prototype.hasOwnProperty.call(args, 'script')
  const hasStatements = Object.prototype.hasOwnProperty.call(args, 'statements')
  if (hasScript === hasStatements) invalid('Provide exactly one of script or statements.', { field: 'script' })
  if (hasScript) {
    if (typeof args.script !== 'string' || args.script.trim().length === 0) {
      invalid('script must be a non-empty string.', { field: 'script' })
    }
    return [args.script]
  }
  if (!Array.isArray(args.statements) || args.statements.length === 0) {
    invalid('statements must be a non-empty string array.', { field: 'statements' })
  }
  return args.statements.map((statement, index) => {
    if (typeof statement !== 'string' || statement.trim().length === 0) {
      invalid('Every statements[] entry must be a non-empty string.', { field: 'statements', index })
    }
    return statement
  })
}

/**
 * Classify a tool's SQL input and enforce the two tool intents:
 * - db_read: one or more statements, every one conservatively read-only and lock-free;
 * - db_explain(analyze=true): may execute only a plain read query;
 * - db_execute: at least one non-plain-read statement (a write or a locking
 *   read), and no raw transaction-control statements.
 */
export function analyzeToolSql(
  name: SqlAgentToolName,
  rawArgs: unknown,
  dialect: SqlDialect,
  options: AnalyzeOptions = {},
): { readonly statements: readonly AnalyzedStatement[]; readonly executesSql: boolean } {
  const args = validateToolShape(name, rawArgs)

  if (name === 'db_read') {
    const statements = analyzeSql(requireSqlString(args), dialect, options)
    if (statements.length === 0) invalid('db_read needs at least one read statement.', { field: 'sql' })
    for (const statement of statements) assertPlainRead(statement)
    return Object.freeze({ statements: Object.freeze(statements), executesSql: true })
  }

  if (name === 'db_explain') {
    const analyze = args.analyze === true
    const statements = analyzeSql(requireSqlString(args), dialect, options)
    if (statements.length !== 1) invalid('db_explain accepts exactly one statement.', { field: 'sql' })
    if (!analyze && statements[0].explainAnalyzes) {
      invalid('Pass the inner statement to db_explain; an embedded EXPLAIN ANALYZE is an execution request.', { field: 'sql' })
    }
    if (analyze) assertPlainRead(statements[0])
    return Object.freeze({ statements: Object.freeze(statements), executesSql: analyze })
  }

  const statements = executeScriptInputs(args).flatMap((sql) => analyzeSql(sql, dialect, options))
  if (statements.length === 0) invalid('There is no statement to execute.', { field: 'script' })
  assertNoRawTransactionControl(statements)
  if (statements.every(isPlainRead)) {
    invalid('db_execute accepts only a write script, a locking read, or a batch containing one; use db_read for plain reads.', {
      field: 'script',
    })
  }
  return Object.freeze({ statements: Object.freeze(statements), executesSql: true })
}

export interface InspectRequest {
  readonly action: InspectAction
  /** Required by describe / ddl. */
  readonly ref?: TableRef
  /** Accepted by objects (which database's tables; absent lists databases) and required by routines (which database's procedures and functions). */
  readonly scope?: { readonly database?: string }
}

function requireObject(value: unknown, field: string, shape: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid(`${field} must be ${shape}.`, { field })
  return value as Record<string, unknown>
}

function requireName(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') invalid(`${field} must be a non-empty string.`, { field })
  return value.trim()
}

/** db_inspect arguments: a closed action list, `ref` only where a table is needed, `scope` for objects and routines. */
export function inspectRequest(rawArgs: unknown): InspectRequest {
  const args = validateToolArguments('db_inspect', rawArgs)
  const action = args.action
  if (typeof action !== 'string' || !INSPECT_ACTIONS.includes(action as InspectAction)) {
    invalid(`action must be one of ${INSPECT_ACTIONS.join(', ')}.`, { field: 'action' })
  }
  const needsRef = action === 'describe' || action === 'ddl'
  let ref: TableRef | undefined
  if (needsRef) {
    const raw = requireObject(args.ref, 'ref', '{ database, table, schema? }')
    const database = requireName(raw.database, 'ref.database')
    const table = requireName(raw.table, 'ref.table')
    if (raw.schema !== undefined) requireName(raw.schema, 'ref.schema')
    for (const key of Object.keys(raw)) {
      if (key !== 'database' && key !== 'table' && key !== 'schema') invalid(`Unknown ref field "${key}".`, { field: 'ref' })
    }
    ref = Object.freeze({ database, table, ...(raw.schema === undefined ? {} : { schema: String(raw.schema).trim() }) })
  } else if (args.ref !== undefined) {
    invalid(`ref is not accepted by action "${action}".`, { field: 'ref' })
  }
  let scope: { database?: string } | undefined
  if (action === 'objects' || action === 'routines') {
    if (args.scope !== undefined) {
      const raw = requireObject(args.scope, 'scope', '{ database? }')
      for (const key of Object.keys(raw)) {
        if (key !== 'database') invalid(`Unknown scope field "${key}".`, { field: 'scope' })
      }
      scope = Object.freeze(raw.database === undefined ? {} : { database: requireName(raw.database, 'scope.database') })
    }
    if (action === 'routines' && scope?.database === undefined) invalid('routines needs scope.database.', { field: 'scope.database' })
  } else if (args.scope !== undefined) {
    invalid(`scope is not accepted by action "${action}".`, { field: 'scope' })
  }
  return Object.freeze({ action: action as InspectAction, ...(ref === undefined ? {} : { ref }), ...(scope === undefined ? {} : { scope }) })
}

/** db_read's row cap: 1..500, 200 by default. */
export function readMaxRows(args: Readonly<Record<string, unknown>>): number {
  return args.maxRows === undefined ? 200 : args.maxRows as number
}

/** db_execute's stopOnError: true by default. */
export function executeStopOnError(args: Readonly<Record<string, unknown>>): boolean {
  if (args.stopOnError !== undefined && typeof args.stopOnError !== 'boolean') invalid('stopOnError must be a boolean.', { field: 'stopOnError' })
  return args.stopOnError !== false
}

function validateMaxRows(args: Readonly<Record<string, unknown>>): void {
  if (!Object.prototype.hasOwnProperty.call(args, 'maxRows')) return
  const maxRows = args.maxRows
  if (typeof maxRows !== 'number' || !Number.isInteger(maxRows) || maxRows < 1 || maxRows > 500) {
    invalid('maxRows must be an integer from 1 to 500.', { field: 'maxRows' })
  }
}

/** The `target` argument: absent (the primary) or the saved name of a connection bound to the conversation (D21). */
export function toolTarget(args: Readonly<Record<string, unknown>>): string | undefined {
  const value = args.target
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '' || value.length > 200) {
    invalid('target must be the name of a connection bound to this conversation (1–200 characters).', { field: 'target' })
  }
  return value.trim()
}

/**
 * Everything about a tool's arguments that needs no database: the strict allowlist, the per-tool value
 * ranges and the script / statement container shapes. Runs before any connection is opened, so a
 * malformed call never dials the server.
 */
export function validateToolShape(name: SqlAgentToolName, rawArgs: unknown): Readonly<Record<string, unknown>> {
  const args = validateToolArguments(name, rawArgs)
  if (name === 'db_read') validateMaxRows(args)
  if (name === 'db_explain' && args.analyze !== undefined && typeof args.analyze !== 'boolean') {
    invalid('analyze must be a boolean.', { field: 'analyze' })
  }
  if (name === 'db_execute') {
    executeStopOnError(args)
    executeScriptInputs(args)
  }
  return args
}
