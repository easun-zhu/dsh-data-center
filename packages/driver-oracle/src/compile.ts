/**
 * PL/SQL compilation diagnostics. Oracle answers a `CREATE OR REPLACE PROCEDURE` that does not
 * compile with success (node-oracledb reports `result.warning` code `NJS-700`, the server's
 * ORA-24344 "success with compilation error"); the errors are only visible in `ALL_ERRORS`. After
 * every CREATE / ALTER of a compilable unit the session reads them: ERROR rows fail the statement
 * as a `data` error with the compiler's text, WARNING rows (PLW-*, when PLSQL_WARNINGS is on)
 * become the statement's `warnings`.
 */
import type { Diagnostic } from '@dsh-data-center/driver-sdk/wire'
import { tokenizeSql } from '@dsh-data-center/driver-sdk/sql'
import type { OracleRow } from './catalog.ts'
import { rowValue } from './catalog.ts'
import { fault } from './errors.ts'
import { oracleAuthoring } from './manifest.ts'

export type CompileType = 'PROCEDURE' | 'FUNCTION' | 'PACKAGE' | 'PACKAGE BODY' | 'TRIGGER' | 'TYPE' | 'TYPE BODY' | 'VIEW' | 'LIBRARY'

export interface CompileTarget {
  readonly owner?: string
  readonly name: string
  /** `ALL_ERRORS.TYPE` values to read (both package parts when `ALTER PACKAGE … COMPILE` did not name one). */
  readonly types: readonly CompileType[]
}

interface Token { readonly text: string; readonly quoted: boolean }

/** The statement's leading words and quoted identifiers (`"a b"` kept intact), with `.` between name parts; scanning stops at any other character. */
function headTokens(sql: string): Token[] {
  const tokens: Token[] = []
  let i = 0
  const n = sql.length
  const skipTrivia = (): void => {
    for (;;) {
      while (i < n && /\s/.test(sql[i]!)) i += 1
      if (sql.startsWith('--', i)) { const eol = sql.indexOf('\n', i); i = eol < 0 ? n : eol + 1; continue }
      if (sql.startsWith('/*', i)) {
        let depth = 1
        i += 2
        while (i < n && depth > 0) {
          if (sql.startsWith('/*', i)) { depth += 1; i += 2 }
          else if (sql.startsWith('*/', i)) { depth -= 1; i += 2 }
          else i += 1
        }
        continue
      }
      return
    }
  }
  while (tokens.length < 24) {
    skipTrivia()
    if (i >= n) break
    const ch = sql[i]!
    if (ch === '"') {
      let j = i + 1
      let text = ''
      while (j < n) {
        if (sql[j] === '"') { if (sql[j + 1] === '"') { text += '"'; j += 2; continue } j += 1; break }
        text += sql[j]!
        j += 1
      }
      if (j > n) break
      tokens.push({ text, quoted: true })
      i = j
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1
      while (j < n && /[\w$#]/.test(sql[j]!)) j += 1
      tokens.push({ text: sql.slice(i, j), quoted: false })
      i = j
      continue
    }
    if (ch === '.') { tokens.push({ text: '.', quoted: false }); i += 1; continue }
    break
  }
  return tokens
}

const COMPILE_TYPES: readonly CompileType[] = ['PROCEDURE', 'FUNCTION', 'PACKAGE', 'TRIGGER', 'TYPE', 'VIEW', 'LIBRARY']
const CREATE_NOISE = new Set(['OR', 'REPLACE', 'EDITIONABLE', 'NONEDITIONABLE', 'DEFINER', 'INVOKER', 'RIGHTS', 'FORCE', 'PUBLIC', 'NONEDITIONING'])

/** The unit a CREATE / ALTER statement compiles, when it is one `ALL_ERRORS` knows. */
export function compileTargetOf(sql: string): CompileTarget | undefined {
  const tokens = headTokens(sql)
  if (tokens.length < 3) return undefined
  const word = (index: number): string => (tokens[index]?.quoted === false ? tokens[index]!.text.toUpperCase() : '')
  const verb = word(0)
  if (verb !== 'CREATE' && verb !== 'ALTER') return undefined
  let index = 1
  if (verb === 'CREATE') {
    while (index < tokens.length && CREATE_NOISE.has(word(index))) index += 1
  }
  const kind = word(index)
  if (!COMPILE_TYPES.includes(kind as CompileType)) return undefined
  let type: CompileType = kind as CompileType
  index += 1
  if ((kind === 'PACKAGE' || kind === 'TYPE') && word(index) === 'BODY') { type = `${kind} BODY` as CompileType; index += 1 }
  // Name: ident[.ident] (unquoted identifiers are upper-cased the way Oracle stores them).
  const first = tokens[index]
  if (first === undefined || first.text === '.') return undefined
  const second = tokens[index + 1]
  const third = tokens[index + 2]
  let owner: string | undefined
  let name: string
  if (second?.text === '.' && third !== undefined && third.text !== '.') {
    // Only an unquoted owner is upper-cased by Oracle. Quoted schemas retain their exact spelling
    // (ALL_ERRORS.OWNER is case-sensitive for them); upper-casing "Mixed" missed its diagnostics.
    owner = first.quoted ? first.text : first.text.toUpperCase()
    name = third.quoted ? third.text : third.text.toUpperCase()
  }
  else name = first.quoted ? first.text : first.text.toUpperCase()
  const types: CompileType[] = [type]
  if (verb === 'ALTER') {
    // ALTER TRIGGER x DISABLE / ALTER PACKAGE x COMPILE [BODY|SPECIFICATION]: only a compile has diagnostics.
    const rest = tokens.slice(index).filter((token) => !token.quoted && token.text !== '.').map((token) => token.text.toUpperCase())
    const compileAt = rest.indexOf('COMPILE')
    if (compileAt < 0) return undefined
    if (type === 'PACKAGE' || type === 'TYPE') {
      const part = rest.slice(compileAt + 1).find((text) => text === 'BODY' || text === 'SPECIFICATION')
      if (part === 'BODY') types[0] = `${kind} BODY` as CompileType
      else if (part !== 'SPECIFICATION' && type !== 'TYPE') types.push(`${kind} BODY` as CompileType)
    }
  }
  return { name, ...(owner === undefined ? {} : { owner }), types }
}

/**
 * The text sent to the server for `sql`:
 * - a CREATE of a PL/SQL unit whose last word is `END` needs its terminating `;` (the shared splitter
 *   strips the trailing `;`; Oracle's PL/SQL DDL grammar requires it after the final END);
 * - a run with a per-cell limit gets a trailing marker comment: node-oracledb caches the statement
 *   (and with it the LOB fetch type the handler decided) per SQL text, so the Lob-based limited
 *   read must not share a cache entry with the string-based unlimited read of the same statement.
 */
export function wireSqlOf(sql: string, cellLimit: boolean): string {
  let text = sql
  const target = compileTargetOf(sql)
  const plsqlTypes = new Set<CompileType>(['PROCEDURE', 'FUNCTION', 'PACKAGE', 'PACKAGE BODY', 'TRIGGER', 'TYPE', 'TYPE BODY'])
  if (target !== undefined && target.types.some((type) => plsqlTypes.has(type))) {
    try {
      const tokens = tokenizeSql(oracleAuthoring, sql)
      const last = tokens[tokens.length - 1]
      const previous = tokens[tokens.length - 2]
      // tokenizeSql already skips comments, strings and quoted identifiers. A bare final END, or a
      // plain END <label> (the quoted-label form leaves only END as its last token), is the block
      // terminator; an existing final semicolon is a `semi` token and is left alone.
      const endsBlock = tokens[0]?.kind === 'word' && tokens[0].upper === 'CREATE' && last?.kind === 'word'
        && (last.upper === 'END' || (previous?.kind === 'word' && previous.upper === 'END'))
      if (endsBlock) text = `${sql}\n;`
    } catch { /* invalid lexical input is reported by the server; never append a guessed terminator */ }
  }
  return cellLimit ? `${text}\n/* dc:cell-limit */` : text
}

/** `ALL_ERRORS` rows (`sequence > 0`) of one unit; one bind placeholder per `ALL_ERRORS.TYPE` (binds: owner, name, types…). */
export function compileErrorsSql(typeCount: number): string {
  const placeholders = Array.from({ length: Math.max(1, typeCount) }, (_, index) => `:${index + 3}`).join(', ')
  return 'SELECT name, type, sequence, line, position, text, attribute FROM all_errors '
    + `WHERE owner = :1 AND name = :2 AND type IN (${placeholders}) AND sequence > 0 ORDER BY type, sequence`
}

export interface CompileDiagnostics { readonly warnings: readonly Diagnostic[] }

/** `DC.PKG [package body]`: the unit as the compiler saw it. */
function compileLabel(target: CompileTarget, type: string | undefined): string {
  const unit = `${target.owner ?? ''}${target.owner === undefined ? '' : '.'}${target.name}`
  return type === undefined || type === '' ? unit : `${unit} [${type.toLowerCase()}]`
}

/** ERROR rows of the unit fail the statement as a `data` error carrying the compiler's text; WARNING rows become diagnostics. */
export function compileDiagnostics(rows: readonly OracleRow[], target: CompileTarget): CompileDiagnostics {
  const warnings: Diagnostic[] = []
  const errors: string[] = []
  for (const row of rows) {
    const text = String(rowValue(row, 'TEXT') ?? '').trim()
    if (text === '' || /^PL\/SQL:/i.test(text)) continue
    const attribute = String(rowValue(row, 'ATTRIBUTE') ?? '').toUpperCase()
    const line = Number(rowValue(row, 'LINE'))
    const column = Number(rowValue(row, 'POSITION'))
    // Views report line 0 / column 0; only a real position is shown.
    const place = Number.isInteger(line) && Number.isInteger(column) && (line > 0 || column > 0) ? ` (line ${line}, col ${column})` : ''
    if (attribute === 'WARNING') {
      const code = /^([A-Z]{3}-\d+):/.exec(text)?.[1]
      warnings.push({ level: 'warning', message: `${compileLabel(target, String(rowValue(row, 'TYPE') ?? ''))}: ${text}${place}`, ...(code === undefined ? {} : { code }) })
      continue
    }
    errors.push(`${text}${place}`)
  }
  if (errors.length > 0) {
    throw fault('data', 'NJS-700', `${compileLabel(target, String(rowValue(rows[0] ?? {}, 'TYPE') ?? undefined))} was created with compilation errors (ORA-24344): ${errors.join('; ')}`, false,
      { hint: 'The object exists but is INVALID until it compiles; fix the reported lines and run the statement again.' })
  }
  return { warnings }
}
