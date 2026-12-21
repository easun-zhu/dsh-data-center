/** Small timeout/socket helpers shared by connect, close and cancel; no timers leak. */
import type { PostgresClientLike } from './client.ts'

export function settleWithin(promise: Promise<unknown>, ms: number, onTimeout?: () => void): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { onTimeout?.() } catch { /* the timeout path must still settle */ }
      resolve(false)
    }, Math.max(0, ms))
    const finish = (): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(true)
    }
    promise.then(finish, finish)
  })
}

export function destroyClientStream(client: Pick<PostgresClientLike, 'connection'>): void {
  try { client.connection?.stream?.destroy(new Error('dsh-data-center closed the PostgreSQL connection.')) } catch { /* best effort */ }
}

/** End a client; if pg's graceful end waits on a busy backend, drop the socket after a short grace. */
export async function closeClientQuietly(client: PostgresClientLike, graceMs = 800): Promise<void> {
  const ending = Promise.resolve().then(() => client.end()).then(() => undefined, () => undefined)
  const settled = await settleWithin(ending, graceMs)
  if (settled) return
  destroyClientStream(client)
  await settleWithin(ending, 250)
}
