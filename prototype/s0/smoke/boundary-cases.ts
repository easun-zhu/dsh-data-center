/**
 * Statement-boundary agreement between the preflight splitter and real servers.
 *
 * Two independent oracles per text:
 *  - production connection (multiple statements OFF): a text the splitter sees as more than one
 *    statement, or cannot split, must be rejected by the server when sent whole. This is the
 *    backstop that makes a splitter bug fail closed.
 *  - counting connection (multiple statements ON): when the server accepts the text, the number
 *    of results it returns is the server's own statement count and must equal the splitter's.
 */
import assert from 'node:assert/strict'
import type { AnalyzedStatement, SqlDialect, StringEscapes } from '../../preflight/src/host/domain/sql-risk.ts'
import { DomainError } from '../../preflight/src/host/domain/errors.ts'
import { analyzeSql } from '../../preflight/src/host/domain/sql-risk.ts'

export type Split =
  | { readonly ok: true; readonly count: number; readonly statements: readonly AnalyzedStatement[] }
  | { readonly ok: false; readonly code: string; readonly message: string }

export function split(text: string, dialect: SqlDialect, escapes: StringEscapes): Split {
  try {
    const statements = analyzeSql(text, dialect, { stringEscapes: escapes })
    return { ok: true, count: statements.length, statements }
  } catch (error) {
    const domain = error as DomainError
    return { ok: false, code: domain.code ?? 'unknown', message: domain.message }
  }
}

/** The review's P0 counterexample, byte for byte as in preflight's test. */
export const P0_COUNTEREXAMPLE = "SELECT 'C:\\'; DROP TABLE t; SELECT 'a' --'"

/** Quote placed before the comment: MySQL's `--` needs a following space, so under backslash semantics the final quote opens an unterminated string. */
export const P0_UNTERMINATED_VARIANT = "SELECT 'C:\\'; DROP TABLE IF EXISTS dc_no_such_table; SELECT 'a --'"

/** Valid-only texts (IF EXISTS keeps the counting connection from failing midway). */
export const BOUNDARY_CASES: readonly string[] = [
  "SELECT 'C:\\'; DROP TABLE IF EXISTS dc_no_such_table; SELECT 'a' --'",
  P0_UNTERMINATED_VARIANT,
  'SELECT 1; SELECT 2',
  "SELECT 'a; b'; SELECT 3",
  "SELECT 'it''s'; DROP TABLE IF EXISTS dc_no_such_table",
  "SELECT 'a\\'b' AS v; SELECT 2",
  "SELECT 'a\\\\'; SELECT 2",
]

export interface ServerVerdict {
  readonly accepted: boolean
  /** Statement count as the server sees it; only meaningful when accepted. */
  readonly count: number
  readonly error?: string
}

export function assertAgreement(t: { diagnostic(message: string): void }, label: string, text: string, splitResult: Split, whole: ServerVerdict, counted?: ServerVerdict): void {
  const description = JSON.stringify(text)
  if (whole.accepted) {
    // Sent whole over the production connection: only a single-statement text may pass.
    assert(splitResult.ok && splitResult.count === 1, `${label}: server accepted ${description} whole but splitter ${describe(splitResult)}`)
  } else if (splitResult.ok && splitResult.count === 1) {
    // The server rejected for its own (syntax) reasons; the runner will surface that error. Not a boundary disagreement.
    t.diagnostic(`${label}: splitter sees 1, server rejects whole (${whole.error ?? 'syntax'}) — runner will surface the server error`)
  }
  if (!splitResult.ok || splitResult.count > 1) {
    assert.equal(whole.accepted, false, `${label}: splitter ${describe(splitResult)} but production connection ACCEPTED ${description} whole`)
  }
  if (counted?.accepted) {
    assert.equal(counted.count, splitResult.count, `${label}: server sees ${counted.count} statement(s), splitter ${describe(splitResult)}: ${description}`)
  }
}

function describe(result: Split): string {
  return result.ok ? `${result.count} statement(s)` : `throws ${result.code}`
}
