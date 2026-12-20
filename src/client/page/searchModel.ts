/**
 * Pure helpers of the two M4 round 6 panels (object search D28, execution history D29), kept out of the
 * `.tsx` files so Node's strip-types can load them in tests.
 */
import type { ObjectHit, TableObject } from '../../shared/index.ts'

/** Hits grouped by database in arrival order (the Host sorts by name); `database` means the schema on MySQL, the owner on Oracle. */
export function groupHits(hits: readonly ObjectHit[]): readonly { readonly database: string; readonly hits: readonly ObjectHit[] }[] {
  const out: { database: string; hits: ObjectHit[] }[] = []
  for (const hit of hits) {
    const group = out.find((candidate) => candidate.database === hit.database)
    if (group === undefined) out.push({ database: hit.database, hits: [hit] })
    else group.hits.push(hit)
  }
  return out
}

/** The DOM key of a hit (its database, schema, name and kind joined with a separator no identifier contains twice in a row). */
export function hitKey(hit: ObjectHit): string {
  return `${hit.database} | ${hit.schema ?? ''} | ${hit.name} | ${hit.kind}`
}

/** The first non-blank line of a script, clipped (a history row shows one line; `title` carries the whole text). */
export function firstLineOf(sql: string, max = 160): string {
  const line = sql.split('\n').find((candidate) => candidate.trim() !== '')?.trim() ?? ''
  return line.length > max ? `${line.slice(0, max - 1)}…` : line
}

/** Past this many tables the table list renders through the virtualised grid (M4 round 10, D33): ten thousand DOM rows would freeze the page. */
export const TABLES_VIRTUAL_THRESHOLD = 300

/** The tables a quick filter leaves (name / schema / kind / engine / comment, words AND, case-insensitive); an empty query leaves the list as it is. */
export function filterTables(tables: readonly TableObject[], query: string): readonly TableObject[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter((word) => word !== '')
  if (words.length === 0) return tables
  return tables.filter((table) => {
    const haystack = `${table.schema ?? ''}.${table.name} ${table.kind} ${table.comment ?? ''} ${table.engine ?? ''}`.toLowerCase()
    return words.every((word) => haystack.includes(word))
  })
}

/** Past this many tables the table list renders through the virtualised grid (M4 round 10, D33): ten thousand DOM rows would freeze the page. */
