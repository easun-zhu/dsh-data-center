/**
 * Row-by-row writers for the streaming export (M4 round 14): the same spelling of a cell as the client's
 * loaded-rows exporters (shared `export-cells`), but one row at a time — `head()` once, `row()` per row
 * of a batch, `tail()` at the end — so a cursor's rows go to the file as they arrive and never pile up.
 */
import { csvCell, quoteDotted, sqlLiteral, type Engine, type ResultColumn, type ResultRow, type StreamExportFormat } from '../../shared/index.ts'

export interface RowWriter {
  head(): string
  row(cells: ResultRow): string
  tail(): string
}

export interface RowWriterOptions {
  readonly engine: Engine
  /** The INSERT target as typed; required for `insert`. */
  readonly table?: string
  /** What CSV prints for NULL. */
  readonly nullText?: string
  /** Rows per INSERT statement (multi-row VALUES). */
  readonly rowsPerStatement?: number
}

const stamp = (now: Date): string => now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15)

export function exportFilename(format: StreamExportFormat, now: Date = new Date()): { readonly filename: string; readonly mime: string } {
  switch (format) {
    case 'csv': return { filename: `export-${stamp(now)}.csv`, mime: 'text/csv;charset=utf-8' }
    case 'json': return { filename: `export-${stamp(now)}.json`, mime: 'application/json' }
    case 'insert': return { filename: `export-${stamp(now)}.sql`, mime: 'text/plain;charset=utf-8' }
  }
}

export function createRowWriter(format: StreamExportFormat, columns: readonly ResultColumn[], options: RowWriterOptions): RowWriter {
  switch (format) {
    case 'csv': {
      // The BOM is what makes Excel on Windows open a UTF-8 file as UTF-8; other tools ignore it.
      const nullText = options.nullText ?? ''
      const line = (row: ResultRow): string => `${columns.map((_column, index) => csvCell(row[index] ?? null, nullText)).join(',')}\r\n`
      return { head: () => `\uFEFF${columns.map((column) => csvCell(column.name, '')).join(',')}\r\n`, row: line, tail: () => '' }
    }
    case 'json': {
      // An array of objects, each pretty-printed and indented one level, like the client's JSON export.
      let first = true
      return {
        head: () => '[\n',
        row: (row) => {
          const object = Object.fromEntries(columns.map((column, index) => [column.name, row[index] ?? null]))
          const text = JSON.stringify(object, null, 2).split('\n').map((line) => `  ${line}`).join('\n')
          const prefix = first ? '' : ',\n'
          first = false
          return `${prefix}${text}`
        },
        tail: () => (first ? ']\n' : '\n]\n'),
      }
    }
    case 'insert': {
      if (options.table === undefined || options.table.trim() === '') throw new Error('INSERT export needs a table name.')
      const target = `INSERT INTO ${quoteDotted(options.engine, options.table.trim())} (${columns.map((column) => quoteDotted(options.engine, column.name)).join(', ')})`
      const perStatement = options.rowsPerStatement ?? 100
      let tuples: string[] = []
      let written = 0
      const statement = (): string => `${target} VALUES\n  ${tuples.join(',\n  ')};\n`
      return {
        head: () => '',
        row: (row) => {
          tuples.push(`(${columns.map((_column, index) => sqlLiteral(options.engine, row[index] ?? null)).join(', ')})`)
          written += 1
          if (tuples.length < perStatement) return ''
          const text = statement()
          tuples = []
          return text
        },
        tail: () => (tuples.length > 0 ? statement() : written === 0 ? `-- ${target} — no rows\n` : ''),
      }
    }
  }
}
