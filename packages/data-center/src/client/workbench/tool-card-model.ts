/**
 * Pure view model for the AI tool cards. It only reads the bounded presentation metadata the Host
 * attached to a result, never the canonical tool output or a database connection.
 */
import {
  isDbExplainMeta, isDbRunMeta, type DbExplainMeta, type DbRunMeta, type ToolCardResult, type ToolCardStatement,
} from '../../shared/tool-presentation.ts'
import { t } from '../i18n.ts'

export interface ToolViewBlockLike {
  readonly phase: 'preparing' | 'start' | 'result'
  readonly block: {
    readonly argsRaw?: string
    readonly args?: unknown
    readonly content?: readonly { readonly type: string; readonly text?: string }[]
    readonly isError?: boolean
    readonly error?: { readonly name?: string; readonly code?: string; readonly reason?: string; readonly message?: string }
    readonly meta?: unknown
  }
}

export interface DbCardModel {
  readonly state: 'pending' | 'ok' | 'error'
  readonly summary: string
  readonly statements: readonly ToolCardStatement[]
  readonly results: readonly ToolCardResult[]
  readonly error?: string
  readonly decision?: 'allow' | 'ask'
  readonly environment?: string
  readonly environmentColor?: string
}

export function sqlOfArgs(args: unknown): string {
  if (typeof args !== 'object' || args === null) return ''
  const value = (args as { sql?: unknown }).sql
  return typeof value === 'string' ? value : ''
}

export function parseArgsRaw(argsRaw: string | undefined, args: unknown): string {
  if (typeof args === 'object' && args !== null) {
    const sql = sqlOfArgs(args)
    if (sql !== '') return sql
  }
  if (typeof argsRaw !== 'string' || argsRaw === '') return ''
  try { return sqlOfArgs(JSON.parse(argsRaw) as unknown) } catch { return '' }
}

/** The row facts of one statement line ("影响 N 行", "变更 M 行") in display order; empty when the server reported neither. */
export function statementRowFacts(statement: ToolCardStatement): readonly string[] {
  return [
    ...(statement.affectedRows === undefined ? [] : [t('影响 {count} 行', { count: statement.affectedRows })]),
    ...(statement.changedRows === undefined ? [] : [t('变更 {count} 行', { count: statement.changedRows })]),
  ]
}

/** `name = value` pairs of a statement's OUT parameters in the Host's order; empty without any. */
export function statementOutParams(statement: ToolCardStatement): readonly string[] {
  return Object.entries(statement.outParams ?? {}).map(([name, value]) => `${name} = ${value}`)
}

function blockError(block: ToolViewBlockLike['block']): string | undefined {
  return block.error?.reason ?? block.error?.message ?? block.content?.find((item) => item.type === 'text')?.text ?? block.error?.code
}

function clipped(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value
}

export function dbRunCardModel(tool: 'db_read' | 'db_execute', view: ToolViewBlockLike | undefined): DbCardModel {
  const phase = view?.phase ?? 'preparing'
  const block = view?.block ?? {}
  const pendingSql = parseArgsRaw(block.argsRaw, block.args)
  const pending: ToolCardStatement[] = pendingSql === '' ? [] : [{ index: 0, sql: pendingSql, categories: [], status: 'pending' }]
  if (phase !== 'result') return { state: 'pending', summary: tool === 'db_execute' ? t('等待执行') : t('正在读取'), statements: pending, results: [] }
  const meta: DbRunMeta | undefined = isDbRunMeta(block.meta) ? block.meta : undefined
  const failed = block.isError === true
  const failure = failed ? blockError(block) : undefined
  if (meta === undefined) {
    return failed
      ? { state: 'error', summary: t('执行失败'), statements: pending, results: [], error: failure ?? t('工具返回了错误。') }
      : { state: 'ok', summary: t('已完成'), statements: pending, results: [] }
  }
  const statements = meta.statements
  const results = meta.results
  const rows = results.reduce((sum, result) => sum + result.rowCount, 0)
  const affected = statements.reduce((sum, statement) => sum + (statement.affectedRows ?? 0), 0)
  const failedStatement = statements.find((statement) => statement.status === 'failed')
  const state = failed || meta.state === 'failed' || failedStatement !== undefined ? 'error' : 'ok'
  const summary = failedStatement !== undefined ? t('第 {index} 条语句失败', { index: failedStatement.index + 1 })
    : failed ? t('执行失败')
      : meta.state === 'cancelled' ? t('已取消')
        : tool === 'db_execute' && affected > 0 ? t('影响 {count} 行', { count: affected })
          : results.length > 0 ? t('{count} 行', { count: rows }) : t('已完成')
  return {
    state, summary: clipped(summary, 80), statements, results,
    ...(failure === undefined && meta.error === undefined ? {} : { error: failure ?? meta.error }),
    ...(meta.decision === undefined ? {} : { decision: meta.decision }),
    ...(meta.connection?.environment === undefined ? {} : { environment: meta.connection.environment }),
    ...(meta.connection?.color === undefined ? {} : { environmentColor: meta.connection.color }),
  }
}

export interface DbExplainCardModel {
  readonly state: 'pending' | 'ok' | 'error'
  readonly summary: string
  readonly sql: string
  readonly meta?: DbExplainMeta
  readonly error?: string
  readonly environment?: string
  readonly environmentColor?: string
}

export function dbExplainCardModel(view: ToolViewBlockLike | undefined): DbExplainCardModel {
  const phase = view?.phase ?? 'preparing'
  const block = view?.block ?? {}
  const sql = parseArgsRaw(block.argsRaw, block.args)
  if (phase !== 'result') return { state: 'pending', summary: t('正在生成计划'), sql }
  const meta = isDbExplainMeta(block.meta) ? block.meta : undefined
  const environment = meta?.connection?.environment === undefined ? {} : {
    environment: meta.connection.environment, ...(meta.connection.color === undefined ? {} : { environmentColor: meta.connection.color }),
  }
  if (block.isError === true) {
    return { state: 'error', summary: t('生成计划失败'), sql, error: blockError(block) ?? t('工具返回了错误。'), ...environment }
  }
  return { state: 'ok', summary: meta?.analyze === true ? t('实际执行计划') : t('估计执行计划'), sql, ...(meta === undefined ? {} : { meta }), ...environment }
}
