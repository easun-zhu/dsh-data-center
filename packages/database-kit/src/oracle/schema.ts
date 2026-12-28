/**
 * `ALTER SESSION SET CURRENT_SCHEMA` spellings shared by all Oracle-compatible sessions. Oracle stores unquoted identifiers upper-cased, so a
 * schema typed in lower case is retried as the dictionary spells it when the server says the user
 * does not exist (ORA-01435); both connect and `setNamespace` share this.
 */
import { quoteIdentifier } from '@dsh-data-center/driver-sdk/runtime'

export function currentSchemaStatement(schema: string): string {
  return `ALTER SESSION SET CURRENT_SCHEMA = ${quoteIdentifier(schema, '"')}`
}

/** The upper-cased spelling to retry with, or undefined when the name already is upper-cased. */
export function upperCasedSchema(schema: string): string | undefined {
  const upper = schema.toUpperCase()
  return upper === schema ? undefined : upper
}

/** `SET TRANSACTION` is the first statement of an Oracle transaction; this is how a level is spelled. */
export const READ_WRITE = 'SET TRANSACTION READ WRITE'
export const READ_ONLY = 'SET TRANSACTION READ ONLY'
