/**
 * SQLite statement facts that need more than the first keyword.
 *
 * `WITH` is a wrapper, not the command: a CTE may end in SELECT, INSERT, UPDATE or DELETE and the
 * command tag and RETURNING accounting must reflect that main statement. The shared tokenizer is
 * driven by SQLite's narrowed authoring profile; all CTE bodies are parenthesised, so the first
 * depth-zero data keyword after WITH is the main statement.
 */
import { tokenizeSql } from '@dsh-data-center/driver-sdk/sql'
import { authoring } from './manifest.ts'

const DML_COMMANDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'REPLACE'])

/** The main command of a SQLite statement, uppercased (`WITH … INSERT` → `INSERT`). */
export function mainCommandOf(sql: string): string {
  const tokens = tokenizeSql(authoring, sql)
  const first = tokens.find((token) => token.kind === 'word')
  if (first === undefined) return 'SELECT'
  if (first.upper !== 'WITH') return first.upper
  const atTopWord = (index: number, word: string): boolean => {
    const token = tokens[index]
    return token !== undefined && token.kind === 'word' && token.depth === 0 && token.upper === word
  }
  let index = tokens.indexOf(first) + 1
  if (atTopWord(index, 'RECURSIVE')) index += 1
  // Walk the CTE list. Names can be words that also occur as main commands (`WITH replace AS …
  // SELECT …` is valid SQLite), so a candidate is only the main statement when the next
  // depth-zero word is not AS. Quoted CTE names are absent from the token stream entirely.
  for (let guard = 0; guard < 1024; guard += 1) {
    if (index >= tokens.length) return 'WITH'
    if (!atTopWord(index, 'AS')) {
      if (tokens[index]!.kind !== 'word' || tokens[index]!.depth !== 0) return 'WITH'
      index += 1
    }
    while (index < tokens.length && !atTopWord(index, 'AS')) index += 1
    if (index >= tokens.length) return 'WITH'
    index += 1
    if (atTopWord(index, 'NOT')) index += 1
    if (atTopWord(index, 'MATERIALIZED')) index += 1
    while (index < tokens.length && tokens[index]!.depth > 0) index += 1
    if (index >= tokens.length) return 'WITH'
    if (atTopWord(index, 'AS')) continue
    let next = index + 1
    while (next < tokens.length && tokens[next]!.depth > 0) next += 1
    if (atTopWord(next, 'AS')) continue
    return tokens[index]!.kind === 'word' ? tokens[index]!.upper : 'WITH'
  }
  return 'WITH'
}

/** Whether the main statement is a DML that may carry a RETURNING row set. */
export function isDmlCommand(command: string): boolean {
  return DML_COMMANDS.has(command)
}
