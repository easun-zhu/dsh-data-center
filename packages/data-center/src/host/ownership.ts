import type { OwnerRef } from '../shared/types.ts'
import { DomainError } from './errors.ts'

/** Trusted embedded-call default; every RPC route supplies its authenticated caller explicitly. */
export const LOCAL_ACTOR: OwnerRef = Object.freeze({ kind: 'user', id: 'local' })

/** Owners are immutable capabilities attached to runs, results, transactions, tasks and artifacts. */
export function sameOwner(left: OwnerRef, right: OwnerRef): boolean {
  if (left.kind !== right.kind || left.id !== right.id) return false
  if (left.kind === 'agent' && right.kind === 'agent') return left.sessionId === right.sessionId
  return true
}

export function ownerKey(owner: OwnerRef): string {
  return owner.kind === 'agent' ? `agent:${owner.sessionId}:${owner.id}` : `${owner.kind}:${owner.id}`
}

export function assertOwner(actual: OwnerRef, requester: OwnerRef, resource: string, id: string): void {
  if (sameOwner(actual, requester)) return
  throw new DomainError('database/permission-denied', `This ${resource} belongs to another owner.`, { resource, id })
}
