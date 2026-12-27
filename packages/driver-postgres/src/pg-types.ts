/**
 * The pg type-parser hook the extended-protocol queries use (`types: postgresQueryTypes`): text
 * arrives as the server spelled it, binary formats go through pg's own parsers. Kept apart from
 * `codec.ts` so the catalog / planner / session facets stay free of the `pg` module (the JDBC
 * bundle reuses them through `knowledge.ts`).
 */
import { types as pgTypes } from 'pg'

export const postgresQueryTypes = {
  getTypeParser(oid: number, format?: string): (value: string) => unknown {
    if (format === undefined || format === 'text') return (value: string) => value
    return pgTypes.getTypeParser(oid, format)
  },
}
