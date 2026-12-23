import type { TestKernel } from './kernel.ts'
import {
  credentialKeyFor, credentialRecordKey,
} from '../../packages/data-center/src/host/storage/credentials.ts'

export { credentialRecordKey }

/** The active Host-only credential key for a saved connection slot. */
export function activeCredentialKey(env: TestKernel, connectionId: string, slot: string): string {
  const record = env.kernel.records.get(connectionId)
  if (record === undefined) return credentialRecordKey(connectionId, slot)
  return credentialKeyFor(record, slot)
}
