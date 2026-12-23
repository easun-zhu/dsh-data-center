/**
 * Request-scoped structured trace context for the Host.
 *
 * The Remote gateway and the Agent tool entry create one traceId per invocation. The id is
 * propagated through AsyncLocalStorage so every runtime record, outbox handler, audit entry and
 * log line emitted while serving that invocation carries the same `traceId` without threading an
 * extra parameter through every service signature.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { RuntimeLogger } from '../runtime/environment.ts'

const storage = new AsyncLocalStorage<{ readonly traceId: string }>()
const TRACE_ID = /^[A-Za-z0-9_-]{8,80}$/

/** Opaque, randomly generated trace id. Never derived from connection ids or secrets. */
export function newTraceId(): string { return `tr_${randomUUID()}` }

export function isTraceId(value: unknown): value is string {
  return typeof value === 'string' && TRACE_ID.test(value)
}

export function currentTraceId(): string | undefined {
  return storage.getStore()?.traceId
}

/** Runs `work` inside a trace scope. An absent id runs `work` unchanged (background/system work). */
export function runWithTraceId<T>(traceId: string | undefined, work: () => T): T {
  if (traceId === undefined || traceId === '') return work()
  return storage.run({ traceId }, work)
}

/**
 * Wraps a logger so every line emitted inside a trace scope ends with a structured `trace=<id>`
 * token. Log lines outside any trace are unchanged.
 */
export function traceAwareLogger(base: RuntimeLogger): RuntimeLogger {
  const decorate = (message: string): string => {
    const traceId = currentTraceId()
    return traceId === undefined ? message : `${message} trace=${traceId}`
  }
  return {
    ...(base.info === undefined ? {} : { info: (message: string) => { base.info?.(decorate(message)) } }),
    ...(base.warn === undefined ? {} : { warn: (message: string) => { base.warn?.(decorate(message)) } }),
    ...(base.error === undefined ? {} : { error: (message: string) => { base.error?.(decorate(message)) } }),
    ...(base.debug === undefined ? {} : { debug: (message: string) => { base.debug?.(decorate(message)) } }),
  }
}

/** Reads the trace id out of an error/details bag, for clients and logs. */
export function traceIdOf(value: unknown): string | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const details = (value as { details?: unknown }).details
  if (details === null || typeof details !== 'object') return undefined
  const traceId = (details as { traceId?: unknown }).traceId
  return isTraceId(traceId) ? traceId : undefined
}
