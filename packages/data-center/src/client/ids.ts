/**
 * Nominal id constructors for the Client. Wire ids arrive as plain strings (JSON carries no brands);
 * every place that turns such a string into a branded SDK id goes through one of these constructors
 * instead of an `as never` cast at the call site.
 */
import type { ArtifactId, ConnectionId, ResultId, RunId, TaskId, TransactionId } from '@dsh-data-center/driver-sdk/wire'

export function connectionIdOf(value: string): ConnectionId { return value as ConnectionId }
export function runIdOf(value: string): RunId { return value as RunId }
export function resultIdOf(value: string): ResultId { return value as ResultId }
export function transactionIdOf(value: string): TransactionId { return value as TransactionId }
export function taskIdOf(value: string): TaskId { return value as TaskId }
export function artifactIdOf(value: string): ArtifactId { return value as ArtifactId }
