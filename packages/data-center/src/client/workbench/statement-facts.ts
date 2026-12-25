/**
 * Pure view-model of what the server reported about each finished statement of a run, shared by
 * the result-area contributions (result tabs, command-tag cards, the statement overview) and
 * covered by unit tests without rendering. Kept free of React on purpose.
 */
import type { CellValue, Diagnostic } from '@dsh-data-center/driver-sdk/wire'
import { displayValue } from '@dsh-data-center/driver-sdk/cells'
import type { ResultSetInfo, RunEvent, StatementSummary } from '../../shared/types.ts'
import { t } from '../i18n.ts'
import { logToArray, type EventLog } from './event-log.ts'

/** What the server reported about one finished statement, whichever source it was read from. */
export interface StatementFact {
  readonly index: number
  readonly sql: string | undefined
  readonly commandTag: string | undefined
  readonly affectedRows: number | undefined
  readonly changedRows: number | undefined
  readonly outParams: Readonly<Record<string, CellValue>> | undefined
  readonly diagnostics: readonly Diagnostic[] | undefined
  readonly durationMs: number | undefined
}

function factOfSummary(statement: StatementSummary): StatementFact {
  return {
    index: statement.index, sql: statement.sql, commandTag: statement.commandTag, affectedRows: statement.affectedRows, changedRows: statement.changedRows,
    outParams: statement.outParams, diagnostics: statement.diagnostics, durationMs: statement.durationMs,
  }
}

export interface StatementFactsSource {
  /** Completed statements once the run settled (terminal summaries); empty while the run is still streaming. */
  readonly statements: readonly StatementSummary[]
  /** The run's event log; its `statement/completed` events are the source while statements are not delivered yet. */
  readonly log: EventLog<RunEvent> | undefined
  /** Whether `statements` are the terminal summaries (authoritative); defaults to `statements.length > 0` for pure callers. */
  readonly settled?: boolean
}

type CompletedEvent = Extract<RunEvent, { type: 'statement/completed' }>

function isCompleted(event: RunEvent): event is CompletedEvent {
  return event.type === 'statement/completed'
}

/**
 * Finished statements of the run: the terminal summaries once the run settled, else the
 * `statement/completed` events already in the log (without SQL text), so a DML card can appear
 * the moment its statement finishes rather than when the whole batch does.
 */
export function statementFacts(source: StatementFactsSource): readonly StatementFact[] {
  const settled = source.settled ?? source.statements.length > 0
  if (settled && source.statements.length > 0) return source.statements.map(factOfSummary)
  // A resync can hand us a snapshot with pending / older statements while the run is still live.
  // Keep those as the base, then overlay every completed event that arrived after the snapshot:
  // the snapshot must not freeze the cards, OUT params or summary until the terminal event.
  const byIndex = new Map<number, StatementFact>()
  for (const statement of source.statements) byIndex.set(statement.index, factOfSummary(statement))
  if (source.log !== undefined) {
    for (const event of logToArray(source.log)) {
      if (!isCompleted(event)) continue
      const known = byIndex.get(event.index)
      byIndex.set(event.index, {
        index: event.index, sql: known?.sql, commandTag: event.commandTag ?? known?.commandTag,
        affectedRows: event.affectedRows ?? known?.affectedRows, changedRows: event.changedRows ?? known?.changedRows,
        outParams: event.outParams ?? known?.outParams, diagnostics: event.diagnostics ?? known?.diagnostics,
        durationMs: known?.durationMs,
      })
    }
  }
  return [...byIndex.values()].sort((left, right) => left.index - right.index)
}

/** A statement that returned no result set but has something to show (a DML / DDL status, OUT parameters). */
export function isStatusFact(fact: StatementFact): boolean {
  return fact.commandTag !== undefined || fact.affectedRows !== undefined || fact.outParams !== undefined
}

/** How many statements the run has (announced or finished): decides whether tabs carry a statement prefix. */
export function statementCountOf(statements: readonly StatementSummary[], results: readonly { readonly info: Pick<ResultSetInfo, 'statementIndex'> }[]): number {
  let count = statements.length
  for (const item of results) count = Math.max(count, item.info.statementIndex + 1)
  return count
}

/** Tab label of one result set: `结果 N` for a single-statement run; `语句 S` / `语句 S · 结果 N` once several statements ran. */
export function resultTabLabel(statements: readonly StatementSummary[], results: readonly { readonly info: Pick<ResultSetInfo, 'statementIndex'> }[], statementIndex: number, resultIndex: number): string {
  const statement = statementIndex + 1
  const index = resultIndex + 1
  if (statementCountOf(statements, results) <= 1) return t('结果 {index}', { index })
  const sets = results.filter((candidate) => candidate.info.statementIndex === statementIndex).length
  return sets > 1 ? t('语句 {statement} · 结果 {index}', { statement, index }) : t('语句 {statement}', { statement })
}

/** Statements that get a command-tag card: no result set of their own, but a status or OUT parameters. */
export function statusFactsOf(source: StatementFactsSource, results: readonly { readonly info: Pick<ResultSetInfo, 'statementIndex'> }[]): readonly StatementFact[] {
  return statementFacts(source).filter((fact) => isStatusFact(fact) && !results.some((item) => item.info.statementIndex === fact.index))
}

/**
 * Whether the statement overview ("消息") is listed: every statement of a multi-statement run
 * gets it (status, rows, messages and errors side by side); a single-statement run only when
 * nothing else can show it (its result tabs and command-tag cards already carry everything).
 */
export function showsStatementOverview(source: StatementFactsSource, results: readonly { readonly info: Pick<ResultSetInfo, 'statementIndex'> }[]): boolean {
  if (source.statements.length === 0) return false
  const hasItems = results.length > 0 || statementFacts(source).some(isStatusFact)
  return source.statements.length >= 2 || !hasItems
}

const OUT_VALUE_LIMIT = 80
/** An OUT parameter value for a compact line; the full text stays available through the title attribute. */
export function outParamText(value: CellValue): string {
  const text = displayValue(value)
  return text.length > OUT_VALUE_LIMIT ? `${text.slice(0, OUT_VALUE_LIMIT)}…` : text
}
