/** Socket helpers for connect, close and cancel; no timers leak. */
import { closeWithGrace } from '@dsh-data-center/driver-sdk/runtime'
import type { PostgresClientLike } from './client.ts'

export function destroyClientStream(client: Pick<PostgresClientLike, 'connection'>): void {
  try { client.connection?.stream?.destroy(new Error('dsh-data-center closed the PostgreSQL connection.')) } catch { /* best effort */ }
}

/** End a client; if pg's graceful end waits on a busy backend, drop the socket after a short grace. */
export function closeClientQuietly(client: PostgresClientLike, graceMs = 800): Promise<void> {
  return closeWithGrace(() => client.end(), () => destroyClientStream(client), graceMs, 250)
}
