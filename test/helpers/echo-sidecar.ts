/**
 * A minimal JSON-lines sidecar for the SDK sidecar-client tests: echoes the request kind back,
 * and simulates the failure modes the client must handle.
 *
 *   { kind: 'echo', ...rest }       → { ok: true, kind: 'echo', echoed: rest }
 *   { kind: 'fail' }              → { ok: false, error: { message, code } }
 *   { kind: 'sleep', ms }         → replies after `ms` milliseconds
 *   { kind: 'crash' }             → exits with code 7 without a reply
 *   { kind: 'oversize', bytes }   → replies with a frame of about `bytes` bytes
 */
import { serveSidecar, type JsonObject } from '@dsh-data-center/driver-sdk/runtime'

await serveSidecar(process.stdin, process.stdout, async (payload): Promise<JsonObject> => {
  const { id: _id, kind, ...rest } = payload
  switch (kind) {
    case 'echo': return { kind: 'echo', echoed: rest }
    case 'fail': throw Object.assign(new Error('the sidecar refused'), { code: 'DC_FIXTURE' })
    case 'sleep': await new Promise((resolve) => { setTimeout(resolve, Number(payload.ms ?? 50)) }); return { kind: 'slept' }
    case 'oversize': return { kind: 'oversize', filler: 'x'.repeat(Number(payload.bytes ?? 100)) }
    case 'crash': process.exit(7)
    default: throw new Error(`unknown fixture request ${String(payload.kind)}`)
  }
}, { onShutdown: () => { /* nothing to clean up */ } })
