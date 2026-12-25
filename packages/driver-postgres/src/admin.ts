/**
 * pg_stat_activity listing, statement cancel (pg_cancel_backend) and session termination
 * (pg_terminate_backend). `cancel` stops the statement another backend runs; `terminate` ends it.
 */
import type { SessionAdminFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { ServerSession, SessionKillMode, SessionKillOptions } from '@dsh-data-center/driver-sdk/wire'
import type { QueryRunner } from './client.ts'
import { parsePgArrayLiteral, serverBool } from './codec.ts'
import { makeDriverError } from './errors.ts'

function text(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  return String(value)
}

const KILL_FUNCTIONS: Readonly<Record<SessionKillMode, string>> = { cancel: 'pg_cancel_backend', terminate: 'pg_terminate_backend' }

/** `pg_stat_activity.wait_event_type` + `wait_event` as one label (`Lock:relation`, `Client:ClientRead`). */
export function waitEventOf(waitEventType: unknown, waitEvent: unknown): string | undefined {
  const type = text(waitEventType)
  const event = text(waitEvent)
  if (type !== undefined && event !== undefined) return `${type}:${event}`
  return event ?? type
}

/** `pg_blocking_pids()` answers int4[] / text[]; the listing arrives as PostgreSQL array text or a parsed array. */
export function blockedPidsOf(raw: unknown): string[] | undefined {
  let items: readonly unknown[]
  if (Array.isArray(raw)) items = raw
  else if (typeof raw === 'string') {
    const parsed = parsePgArrayLiteral(raw)
    if (parsed === undefined) return undefined
    items = parsed
  } else return undefined
  const pids = items.flatMap((item) => (item === null ? [] : String(item)))
  return pids.length === 0 ? undefined : pids
}

export function createSessionAdminFacet(run: QueryRunner, currentPid: number): SessionAdminFacet {
  return {
    list: async (signal: AbortSignal): Promise<ServerSession[]> => {
      const rows = (await run.query(
        'SELECT a.pid, a.usename, COALESCE(host(a.client_addr), \'local\') AS host, a.datname, a.state, a.query, '
        + 'EXTRACT(EPOCH FROM (now() - COALESCE(a.query_start, a.state_change, a.backend_start))) AS elapsed_seconds, '
        + 'a.wait_event_type, a.wait_event '
        + 'FROM pg_stat_activity a WHERE a.backend_type = \'client backend\' ORDER BY a.pid',
        [], signal,
      )).rows
      // Blockers are resolved only for sessions waiting on a lock: pg_blocking_pids() walks the lock
      // tables per pid, and it needs privileges the account may lack (then the field is omitted).
      const waiting = rows.filter((row) => text(row[7]) === 'Lock').map((row) => Number(row[0])).filter((pid) => Number.isInteger(pid) && pid > 0)
      const blockers = new Map<number, string[]>()
      if (waiting.length > 0) {
        try {
          const blocked = (await run.query('SELECT p.pid, pg_blocking_pids(p.pid) FROM unnest($1::int[]) AS p(pid)', [waiting], signal)).rows
          for (const row of blocked) {
            const pids = blockedPidsOf(row[1])
            if (pids !== undefined) blockers.set(Number(row[0]), pids)
          }
        } catch {
          // No privilege (or an old server): the listing is still useful without blockers.
        }
      }
      return rows.map((row): ServerSession => {
        const id = Number(row[0])
        const user = text(row[1])
        const state = text(row[4])
        const elapsed = Number(row[6])
        const statement = text(row[5])
        const waitEvent = waitEventOf(row[7], row[8])
        const blockedBy = blockers.get(id)
        return {
          id, ...(user === undefined ? {} : { user }), host: text(row[2]) ?? 'local',
          namespace: text(row[3]) ?? null,
          ...(state === undefined ? {} : { command: state }),
          state: state ?? null,
          ...(Number.isFinite(elapsed) ? { elapsedSeconds: Math.max(0, elapsed) } : {}),
          statement: statement ?? null,
          self: id === currentPid,
          ...(waitEvent === undefined ? {} : { waitEvent }),
          ...(blockedBy === undefined ? {} : { blockedBy }),
        }
      })
    },
    kill: async (id: string | number, options: SessionKillOptions, signal: AbortSignal): Promise<void> => {
      const mode = options.mode
      const fn = KILL_FUNCTIONS[mode]
      if (fn === undefined) {
        throw makeDriverError('unsupported', `PostgreSQL session administration cannot "${String(mode)}" a session; cancel and terminate are available.`, { driverCode: 'DC_SESSION_KILL_MODE', featureId: 'session.kill', retryable: false })
      }
      const pid = typeof id === 'number' ? id : typeof id === 'string' && /^\d+$/.test(id.trim()) ? Number(id.trim()) : Number.NaN
      if (!Number.isInteger(pid) || pid <= 0) {
        throw makeDriverError('unsupported', 'A PostgreSQL session id must be a positive integer backend PID.', { driverCode: 'DC_INVALID_SESSION_ID', retryable: false })
      }
      // Our own backend: cancelling it would cancel this very statement, terminating it the workbench session.
      if (pid === currentPid) {
        throw makeDriverError('permission', `The workbench cannot ${mode} its own session through session administration.`, { driverCode: 'DC_SELF_KILL', retryable: false })
      }
      const result = await run.query(`SELECT ${fn}($1)`, [pid], signal)
      if (!serverBool(result.rows[0]?.[0])) {
        // False means the backend did not exist (or had nothing to cancel); a privilege problem is an error above.
        throw makeDriverError('not-found', `PostgreSQL did not ${mode} the requested session (${fn} returned false); it may have ended already${mode === 'cancel' ? ' or be idle' : ''}.`, { driverCode: 'DC_SESSION_NOT_FOUND', retryable: false })
      }
    },
  }
}
