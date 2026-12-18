/**
 * Candidate capability probes that the M0 adapters will run right after connect.
 * Each config-derived value is cross-checked in the smoke tests by asking the server
 * how it actually treats a backslash inside a string literal.
 */
import type { StringEscapes } from '../../preflight/src/host/domain/sql-risk.ts'

/** MySQL / OceanBase-MySQL: `@@sql_mode` containing NO_BACKSLASH_ESCAPES turns backslashes into plain characters. */
export function stringEscapesFromSqlMode(sqlMode: string): 'standard' | 'backslash' {
  const modes = sqlMode.split(',').map((mode) => mode.trim().toUpperCase())
  return modes.includes('NO_BACKSLASH_ESCAPES') ? 'standard' : 'backslash'
}

/** PostgreSQL: standard_conforming_strings = on → backslash is literal in ordinary literals. */
export function stringEscapesFromStandardConformingStrings(value: string): StringEscapes {
  switch (value.trim().toLowerCase()) {
    case 'on':
      return 'standard'
    case 'off':
      return 'backslash'
    default:
      return 'unknown'
  }
}

/** SQLite and Oracle never treat backslash as an escape inside string literals. */
export const FIXED_STANDARD_ESCAPES: StringEscapes = 'standard'
