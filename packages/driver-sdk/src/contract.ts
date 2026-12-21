/**
 * Driver contract helpers. These are deliberately pure: drivers and core tests can share the same
 * checks without importing a concrete database library or the DSH runtime.
 */
import type { CellValue, DriverError, StatementOutcome } from './wire.ts'

export function assertNever(value: never, message = 'Unexpected value'): never { throw new Error(`${message}: ${String(value)}`) }

export function describeError(error: DriverError): string {
  return `${error.kind}${error.driverCode === undefined ? '' : ` (${error.driverCode})`}: ${error.message}`
}

export function isCanonicalCell(value: unknown): value is CellValue {
  return typeof value === 'object' && value !== null && 'kind' in value && typeof (value as { kind?: unknown }).kind === 'string'
}

/** Hard checks every driver result must satisfy. Returns problems, never mutates the outcome. */
export function checkOutcome(outcome: StatementOutcome): string[] {
  const problems: string[] = []
  const width = outcome.columns.length
  if (!Number.isInteger(width) || width < 0) problems.push('columns must be an array')
  for (let index = 0; index < outcome.rows.length; index += 1) {
    if (outcome.rows[index]?.length !== width) problems.push(`row ${index} has ${outcome.rows[index]?.length ?? 0} cells; expected ${width}`)
    for (const cell of outcome.rows[index] ?? []) if (!isCanonicalCell(cell)) problems.push(`row ${index} contains a non-canonical cell`)
  }
  if (outcome.hasMore && outcome.columns.length === 0) problems.push('hasMore requires columns')
  if (outcome.continuation && !outcome.hasMore) problems.push('continuation is true without hasMore')
  return problems
}
