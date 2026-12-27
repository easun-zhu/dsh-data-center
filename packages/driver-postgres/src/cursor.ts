/**
 * pg-cursor adapter. pg.Client.query() recognises a Submittable (the Cursor) and returns it
 * synchronously; Parse/Bind/Describe open a named portal and each read() executes FETCH-like
 * batches from it. The portal stays open across reads (no Sync is sent on PortalSuspended) until
 * the statement completes or close() sends Close + Sync. Its QueryResult carries the column
 * metadata, so `fields` is read after the first batch resolves.
 */
import Cursor from 'pg-cursor'
import type { PostgresCursorFactory, PostgresCursorLike, PostgresField } from './client.ts'
import { postgresQueryTypes } from './pg-types.ts'

interface PgCursor {
  readonly _result?: { readonly fields?: readonly PostgresField[]; readonly command?: string | null }
  readonly state?: string
  read(rows: number): Promise<unknown[][]>
  close(): Promise<void>
}

/** pg-cursor's `Result.command` is the first word of the tag; the verbatim tag reaches the session through `connection.on('commandComplete')`. */
export const createPgCursor: PostgresCursorFactory = (client, text, values): PostgresCursorLike => {
  const cursor = new Cursor(text, [...values], { rowMode: 'array', types: postgresQueryTypes }) as unknown as PgCursor
  // A Submittable is not a Promise: pg queues it and resolves the cursor itself through read().
  ;(client as unknown as { query(query: unknown): unknown }).query(cursor)
  return {
    get fields() { return cursor._result?.fields ?? [] },
    get command() { return cursor._result?.command ?? undefined },
    get done() { return cursor.state === 'done' },
    read: (rows) => cursor.read(rows),
    close: () => cursor.close(),
  }
}
