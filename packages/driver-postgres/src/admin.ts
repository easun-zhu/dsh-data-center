/** pg_stat_activity listing and pg_terminate_backend (the only session.kill mode this DriverPack offers). */
import type { SessionAdminFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { ServerSession, SessionKillOptions } from '@dsh-data-center/driver-sdk/wire'
import type { QueryRunner } from './client.ts'
import { makeDriverError } from './errors.ts'

function text(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined
  return String(value)
}

export function createSessionAdminFacet(run: QueryRunner, currentPid: number): SessionAdminFacet {
  return {
    list: async (signal: AbortSignal): Promise<ServerSession[]> => {
      const rows = (await run.query(
        'SELECT a.pid, a.usename, COALESCE(host(a.client_addr), \'local\') AS host, a.datname, a.state, a.query, '
        + 'EXTRACT(EPOCH FROM (now() - COALESCE(a.query_start, a.state_change, a.backend_start))) AS elapsed_seconds '
        + 'FROM pg_stat_activity a WHERE a.backend_type = \'client backend\' ORDER BY a.pid',
        [], signal,
      )).rows
      return rows.map((row): ServerSession => {
        const id = Number(row[0])
        const user = text(row[1])
        const state = text(row[4])
        const elapsed = Number(row[6])
        const statement = text(row[5])
        return {
          id, ...(user === undefined ? {} : { user }), host: text(row[2]) ?? 'local',
          namespace: text(row[3]) ?? null,
          ...(state === undefined ? {} : { command: state }),
          state: state ?? null,
          ...(Number.isFinite(elapsed) ? { elapsedSeconds: Math.max(0, elapsed) } : {}),
          statement: statement ?? null,
          self: id === currentPid,
        }
      })
    },
    kill: async (id: string | number, options: SessionKillOptions, signal: AbortSignal): Promise<void> => {
      if (options.mode !== 'terminate') {
        throw makeDriverError('unsupported', `PostgreSQL session administration cannot "${options.mode}" a session; only terminate (pg_terminate_backend) is available.`, { driverCode: 'DC_SESSION_KILL_MODE', featureId: 'session.kill', retryable: false })
      }
      const pid = typeof id === 'number' ? id : typeof id === 'string' && /^\d+$/.test(id.trim()) ? Number(id.trim()) : Number.NaN
      if (!Number.isInteger(pid) || pid <= 0) {
        throw makeDriverError('unsupported', 'A PostgreSQL session id must be a positive integer backend PID.', { driverCode: 'DC_INVALID_SESSION_ID', retryable: false })
      }
      // Terminating our own backend would destroy the session the workbench is running in.
      if (pid === currentPid) {
        throw makeDriverError('permission', 'The workbench cannot terminate its own session through session administration.', { driverCode: 'DC_SELF_KILL', retryable: false })
      }
      const result = await run.query('SELECT pg_terminate_backend($1)', [pid], signal)
      if (result.rows[0]?.[0] !== true) {
        throw makeDriverError('permission', 'PostgreSQL did not terminate the requested session (pg_terminate_backend returned false); it may have ended already or the account may lack permission.', { driverCode: 'DC_SESSION_NOT_TERMINATED', retryable: false })
      }
    },
  }
}
