/**
 * SQLite statement runner: a child process that owns one DatabaseSync connection.
 *
 * Why a child process and not a worker_thread: node:sqlite steps a statement inside a C++
 * loop, so Worker.terminate() only takes effect AFTER the statement finishes (measured in
 * S5: terminate() resolved 3.2 s later, exactly when the query ended). A child process can be
 * killed from the main thread at any instant, which is what "cancel" has to mean.
 *
 * Integers are read as BigInt so values beyond 2^53 are never rounded silently; the IPC uses
 * the structured-clone serializer so BigInt crosses the boundary intact.
 */
import { DatabaseSync } from 'node:sqlite'

interface Request {
  id: number
  sql: string
  params: readonly unknown[]
}

const path = process.env.DC_SQLITE_PATH
if (!path) throw new Error('DC_SQLITE_PATH is required')
if (!process.send) throw new Error('sqlite-runner must be started with an IPC channel')

const db = new DatabaseSync(path)
const send = (message: unknown): void => process.send?.(message)

process.on('message', (request: Request) => {
  try {
    const statement = db.prepare(request.sql)
    // StatementSync.setReadBigInts (there is no DatabaseSync-level switch in Node 24.18).
    statement.setReadBigInts(true)
    const rows = statement.all(...request.params) as Record<string, unknown>[]
    send({ id: request.id, ok: true, rows })
  } catch (error) {
    const err = error as { message?: string; errcode?: number; code?: string }
    send({ id: request.id, ok: false, message: err.message ?? String(error), errcode: err.errcode, code: err.code })
  }
})
