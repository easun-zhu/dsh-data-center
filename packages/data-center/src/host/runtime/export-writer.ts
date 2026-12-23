/**
 * Format writers for export tasks. Every format is produced by one object with `head` / `row` /
 * `tail`, so the task sink streams batches into the artifact file without buffering the result.
 * CSV carries a UTF-8 BOM and CRLF line endings (what makes Excel on Windows read it as UTF-8);
 * INSERT renders values through the product dialect's own `literal`, never through a core template.
 */
import type { CellValue, ColumnMetadata } from '@dsh-data-center/driver-sdk/wire'
import { clipboardValue } from '@dsh-data-center/driver-sdk/cells'
import type { ExportTaskRequest } from '../../shared/types.ts'
import { DomainError } from '../errors.ts'

export type ExportFormat = ExportTaskRequest['format']

/** The dialect facts an INSERT export needs: identifier quoting and safely rendered literals. */
export interface ExportWriterDialect {
  readonly quoteIdentifier: (name: string) => string
  readonly literal: (cell: CellValue, column?: ColumnMetadata) => string
}

export interface ExportWriterOptions {
  /** INSERT target as typed by the user; required for `insert`. */
  readonly table?: string
  /** Rows per INSERT statement for `insert` (1–1000, default 100). */
  readonly rowsPerInsert?: number
}

export interface ExportWriter {
  readonly format: ExportFormat
  readonly extension: string
  readonly mime: string
  head(columns: readonly ColumnMetadata[]): string
  /** Appends one row; `rowIndex` is the 0-based position in the exported stream. */
  row(row: readonly CellValue[], columns: readonly ColumnMetadata[], rowIndex: number): string
  /** Closes the file; `rowsWritten` lets INSERT finish a short final statement. */
  tail(rowsWritten: number): string
}

export const DEFAULT_ROWS_PER_INSERT = 100

export function createExportWriter(format: ExportFormat, dialect: ExportWriterDialect, options: ExportWriterOptions = {}): ExportWriter {
  switch (format) {
    case 'csv':
      return {
        format, extension: 'csv', mime: 'text/csv;charset=utf-8',
        head: (columns) => `\uFEFF${columns.map((column) => csvCell(column.name)).join(',')}\r\n`,
        row: (row) => `${row.map((cell) => csvCell(clipboardValue(cell))).join(',')}\r\n`,
        tail: () => '',
      }
    case 'jsonl':
      return {
        format, extension: 'jsonl', mime: 'application/x-ndjson;charset=utf-8',
        head: () => '',
        row: (row, columns) => `${JSON.stringify(objectOf(row, columns))}\n`,
        tail: () => '',
      }
    case 'json':
      return {
        format, extension: 'json', mime: 'application/json;charset=utf-8',
        head: () => '[\n',
        // An array of objects, each pretty-printed and indented one level, like the client's JSON export.
        row: (row, columns, rowIndex) => `${rowIndex > 0 ? ',\n' : ''}${JSON.stringify(objectOf(row, columns), null, 2).split('\n').map((line) => `  ${line}`).join('\n')}`,
        tail: () => '\n]\n',
      }
    case 'insert': {
      const table = options.table?.trim()
      if (table === undefined || table === '') throw new DomainError('database/bad-request', 'An INSERT export needs the target table name.')
      const targetParts = table.split('.').map((part) => part.trim())
      const rowsPerStatement = Math.max(1, Math.min(1000, Math.trunc(options.rowsPerInsert ?? DEFAULT_ROWS_PER_INSERT)))
      const target = targetParts.some((part) => part === '') ? undefined : `INSERT INTO ${targetParts.map((part) => dialect.quoteIdentifier(part)).join('.')}`
      // The writer is created just before TaskCenter enters its guarded work block. Surface a bad target
      // on first use so it is recorded as a failed task and the task slot is released normally.
      const targetSql = (): string => {
        if (target === undefined) throw new DomainError('database/bad-request', 'An INSERT export target table must not contain empty identifier parts.')
        return target
      }
      return {
        format, extension: 'sql', mime: 'text/plain;charset=utf-8',
        head: (columns) => { targetSql(); return `-- ${rowsPerStatement} row(s) per statement\n` },
        row: (row, columns, rowIndex) => {
          const insertTarget = targetSql()
          const inStatement = rowIndex % rowsPerStatement
          const prefix = inStatement === 0 ? `${insertTarget} (${columns.map((column) => dialect.quoteIdentifier(column.name)).join(', ')}) VALUES\n` : ',\n'
          const values = row.map((cell, index) => (cell.kind === 'null' ? 'NULL' : dialect.literal(cell, columns[index]))).join(', ')
          const suffix = inStatement === rowsPerStatement - 1 ? ';\n' : ''
          return `${prefix}(${values})${suffix}`
        },
        // The last statement may be short: close whatever the final row left open.
        tail: (rowsWritten) => (rowsWritten % rowsPerStatement === 0 ? '' : ';\n'),
      }
    }
  }
}

function objectOf(row: readonly CellValue[], columns: readonly ColumnMetadata[]): Record<string, CellValue> {
  const object: Record<string, CellValue> = {}
  row.forEach((cell, index) => { object[columns[index]?.name ?? `column_${index + 1}`] = cell })
  return object
}

function csvCell(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value
}
