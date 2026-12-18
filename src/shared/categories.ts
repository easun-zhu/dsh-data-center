/**
 * Statement categories (design §8) and the two connection-level facts the classifier needs.
 * Pure types and enums: both halves and every adapter share them.
 */

export type SqlDialect = 'mysql' | 'postgres' | 'sqlite' | 'oracle'

/**
 * How the server reads a backslash inside a string literal. This is a
 * connection-level fact, not a dialect constant: MySQL flips on
 * NO_BACKSLASH_ESCAPES, PostgreSQL on standard_conforming_strings. Guessing
 * wrong in either direction can hide or invent a statement, so `unknown`
 * (the default) fails closed the moment a backslash appears inside a literal.
 * Adapters detect the server setting and pass the real value.
 */
export type StringEscapes = 'backslash' | 'standard' | 'unknown'

export type SqlCategory =
  | 'read'
  | 'insert'
  | 'update'
  | 'delete'
  | 'create'
  | 'alter'
  | 'drop'
  | 'grant'
  | 'call'
  | 'maintain'
  | 'other'
  | 'transaction-control'

export const SQL_CATEGORIES: readonly SqlCategory[] = Object.freeze([
  'read', 'insert', 'update', 'delete', 'create', 'alter', 'drop', 'grant', 'call', 'maintain', 'other', 'transaction-control',
])
