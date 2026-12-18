import { rejectCallerAndTargetFields } from './authorization.ts'
import { DomainError } from './errors.ts'
import {
  analyzeSql,
  assertNoRawTransactionControl,
  type AnalyzeOptions,
  type AnalyzedStatement,
  type SqlDialect,
} from './sql-risk.ts'

export const TOOL_SURFACES = Object.freeze({
  db_inspect: Object.freeze({
    intent: 'metadata',
    allowedArguments: Object.freeze(['action', 'ref', 'scope']),
  }),
  db_read: Object.freeze({
    intent: 'read',
    allowedArguments: Object.freeze(['sql', 'maxRows', 'params']),
  }),
  db_explain: Object.freeze({
    intent: 'explain',
    allowedArguments: Object.freeze(['sql', 'analyze']),
  }),
  db_execute: Object.freeze({
    intent: 'write',
    allowedArguments: Object.freeze(['statements', 'script', 'stopOnError']),
  }),
} as const)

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
  const args = validateToolArguments(name, rawArgs)

  if (name === 'db_read') {
    if (Object.prototype.hasOwnProperty.call(args, 'maxRows')) {
      const maxRows = args.maxRows
      if (typeof maxRows !== 'number' || !Number.isInteger(maxRows) || maxRows < 1 || maxRows > 500) {
        invalid('maxRows must be an integer from 1 to 500.', { field: 'maxRows' })
      }
    }
    const statements = analyzeSql(requireSqlString(args), dialect, options)
    if (statements.length === 0) invalid('db_read needs at least one read statement.', { field: 'sql' })
    for (const statement of statements) assertPlainRead(statement)
    return Object.freeze({ statements: Object.freeze(statements), executesSql: true })
  }

  if (name === 'db_explain') {
    if (args.analyze !== undefined && typeof args.analyze !== 'boolean') invalid('analyze must be a boolean.', { field: 'analyze' })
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
