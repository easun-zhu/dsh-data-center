/**
 * Route dispatcher shared by every generated Remote method. It owns input validation, result
 * validation, DomainError → RemoteError mapping, stream item validation and the audit record for
 * routes that declare one. Business logic lives in application services behind `createRemoteRoutes`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { performance } from 'node:perf_hooks'
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { JsonValue } from '@dsh-data-center/driver-sdk/wire'
import { DomainError } from '../errors.ts'
import { ROUTES, type ApiFunctions, type ApiKey, type RouteSpec } from '../../shared/api.ts'
import type { Config } from '../config.ts'
import { openRemoteRoutes, type RemoteRoutes } from './routes.ts'
import type { OwnerRef } from '../../shared/types.ts'
import type { AuditRecord } from '../application/audit.ts'
import { newTraceId, runWithTraceId } from '../observability/trace.ts'
import { auditDetailOf } from './audit-extra.ts'

const SPECS = new Map<string, RouteSpec>(ROUTES.map((route) => [route.key, route]))
const DENIED_CODES = new Set(['database/permission-denied', 'database/policy-denied', 'database/approval-policy-never'])
/** Argument fields worth keeping in the audit trail: identifiers, labels and millisecond limits, never SQL, secrets or option bags. */
const AUDIT_DETAIL_KEYS = [/(?:^|_)id$/i, /Id$/, /Ms$/, /^(?:name|kind|role|format|analyze|action|path|contentDigest|digest|version)$/i] as const
/** Free-form payloads that can contain user data or secrets: never descend into these containers. */
const AUDIT_DETAIL_SKIP_KEYS = new Set(['sql', 'options', 'secrets', 'secretBindings', 'clearSecrets'])
const AUDIT_DETAIL_MAX_DEPTH = 4
const AUDIT_DETAIL_MAX_FIELDS = 32

function remoteError(code: string, message: string, details: unknown): RemoteError {
  return new RemoteError(code as never, message, details as never)
}
function clip(value: string, max: number): string { return value.length > max ? `${value.slice(0, max)}…` : value }
function auditDetailKey(key: string): boolean { return AUDIT_DETAIL_KEYS.some((pattern) => pattern.test(key)) }

/**
 * Base of the generated Remote controller. cordis 4 hands every Service method a shadow Proxy as `this`
 * (createShadowMethod in @deepseek-ai/cordis: a method fetched through a context sees the caller's context),
 * so this class and its subclasses must never declare `#private` members: the brand check on a Proxy
 * receiver throws "Receiver must be an instance of class anonymous" on every context-mediated call.
 * TypeScript `private` compiles to prototype methods and is safe; check-architecture R11 enforces this.
 */
export abstract class DatabaseRemoteBase extends TypertRemoteService {
  protected readonly routes: Promise<RemoteRoutes>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'database')
    this.routes = openRemoteRoutes(ctx, config)
    void this.routes.catch((error) => {
      this.logRuntime(`database: runtime open failed: ${error instanceof Error ? error.stack ?? error.message : String(error)}`, 'error')
    })
    ctx.effect(() => () => this.routes.then((routes) => routes.shutdown()).catch((error) => { this.logRuntime(`database: runtime shutdown failed: ${String(error)}`, 'warn') }), 'database: remote runtime shutdown')
  }

  get kernel(): Promise<RuntimeKernelLike> { return this.routes.then((routes) => routes.kernel) }

  private logRuntime(message: string, level: 'warn' | 'error'): void {
    try {
      const logger = (this.ctx as unknown as { logger?: Record<string, (message: string) => void> }).logger
      logger?.[level]?.(message)
    } catch { /* logging is best effort */ }
  }

  /**
   * Only the owner peer — the workbench user — drives this Remote. Any other principal (an Agent, a
   * forwarded caller) must go through the database tools and their approval gate, never around it.
   */
  private caller(): OwnerRef {
    const invocation = (this.ctx as unknown as { invocation?: { peer?: { principal?: { kind?: string } } } }).invocation
    const principal = invocation?.peer?.principal
    if (principal === undefined || principal.kind !== 'owner') {
      throw new DomainError('database/permission-denied', 'This Remote is restricted to the owner peer; Agents use the database tools.')
    }
    return { kind: 'user', id: 'owner' }
  }

  private toRemoteError(error: unknown, traceId: string): RemoteError {
    if (error instanceof RemoteError) return error
    // Every failure the caller sees carries the trace id of this invocation, so a UI error can be
    // matched against the Host log, the audit entry and any run/task events it produced.
    if (error instanceof DomainError) return remoteError(error.code, error.message, { ...error.details, traceId })
    // An unexpected failure keeps its stack in the Host log; the peer only receives the message.
    this.logRuntime(`database: unexpected route failure: ${error instanceof Error ? error.stack ?? error.message : String(error)} trace=${traceId}`, 'error')
    return remoteError('database/internal', error instanceof Error ? error.message : String(error), { traceId })
  }

  /** Identifiers and labels of a call for its audit record; SQL text, option bags and secrets never enter it. */
  private auditDetail(spec: RouteSpec, args: readonly unknown[], result?: unknown, extra?: Readonly<Record<string, JsonValue>>): JsonValue | undefined {
    const detail: Record<string, string | number | boolean> = {}
    const seen = new WeakSet<object>()
    const put = (path: string, value: string | number | boolean, max: number): void => {
      if (Object.keys(detail).length >= AUDIT_DETAIL_MAX_FIELDS) return
      detail[path] = typeof value === 'string' ? clip(value, max) : value
    }
    const visit = (path: string, value: unknown, depth: number): void => {
      if (depth > AUDIT_DETAIL_MAX_DEPTH || value === null || typeof value !== 'object' || Array.isArray(value)) return
      if (Object.keys(detail).length >= AUDIT_DETAIL_MAX_FIELDS || seen.has(value)) return
      seen.add(value)
      for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
        if (AUDIT_DETAIL_SKIP_KEYS.has(key)) continue
        const childPath = `${path}.${key}`
        if (typeof inner === 'string' || typeof inner === 'number' || typeof inner === 'boolean') {
          if (auditDetailKey(key)) put(childPath, inner, 120)
        } else {
          visit(childPath, inner, depth + 1)
        }
      }
    }
    spec.params.forEach((param, index) => {
      const value = args[index]
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        if (auditDetailKey(param.name)) put(param.name, value, 200)
      } else {
        visit(param.name, value, 0)
      }
    })
    if (result !== undefined) visit('result', result, 0)
    if (extra !== undefined) {
      for (const [key, value] of Object.entries(extra)) put(key, typeof value === 'string' ? value : String(value), 512)
    }
    return Object.keys(detail).length === 0 ? undefined : detail
  }

  /** One audit record per audited route: actor, action, outcome (ok/failed/denied/cancelled), duration, error kind, identifiers. */
  private async audit(
    spec: RouteSpec, caller: OwnerRef, outcome: AuditRecord['outcome'], startedAt: number, args: readonly unknown[], traceId: string,
    error?: unknown, result?: unknown, extra?: Readonly<Record<string, JsonValue>>,
  ): Promise<void> {
    if (spec.audit === undefined) return
    const detail = this.auditDetail(spec, args, result, extra)
    const routes = await this.routes
    const kernel = routes.kernel
    const record: AuditRecord = {
      at: kernel.environment.clock.now(), traceId, actor: caller, action: spec.audit, outcome,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      ...(detail === undefined ? {} : { detail }),
      ...(error === undefined ? {} : { errorKind: error instanceof DomainError ? error.code : 'database/internal' }),
    }
    try { kernel.audit.append(record).catch((writeError) => { this.logRuntime(`db.audit.write-failed: ${String(writeError)}`, 'warn') }) }
    catch (error) { this.logRuntime(`db.audit.write-failed: ${String(error)}`, 'warn') }
  }

  private outcomeOf(error: unknown): AuditRecord['outcome'] {
    if (error instanceof DomainError) return DENIED_CODES.has(error.code) ? 'denied' : error.code === 'database/cancelled' ? 'cancelled' : 'failed'
    return 'failed'
  }

  protected async unaryRoute<K extends ApiKey>(key: K, args: readonly unknown[]): Promise<unknown> {
    const traceId = newTraceId()
    return runWithTraceId(traceId, async () => {
      const spec = SPECS.get(key)
      const startedAt = performance.now()
      let caller: OwnerRef | undefined
      let parsed: unknown[] = []
      try {
        if (spec === undefined || ('stream' in spec && spec.stream === true)) throw new DomainError('database/internal', `Unknown unary route: ${key}`)
        if (args.length !== spec.params.length) {
          throw new DomainError('database/bad-request', `${key} expects ${spec.params.length} argument(s), got ${args.length}.`)
        }
        for (let index = 0; index < args.length; index += 1) {
          const param = spec.params[index]!
          const result = param.schema.safeParse(args[index])
          if (!result.success) {
            throw new DomainError('database/bad-request', `${key}: parameter "${param.name}" is invalid: ${result.error.issues.map((issue) => issue.message).join('; ')}`, { parameter: param.name })
          }
          parsed.push(result.data)
        }
        caller = this.caller()
        const routes = await this.routes
        const handler = (routes as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>)[key]
        if (typeof handler !== 'function') throw new DomainError('database/internal', `Route "${key}" is not implemented.`)
        const value = await handler(caller, ...parsed)
        const auditExtra = auditDetailOf(value)
        const checked = spec.result.safeParse(value)
        if (!checked.success) {
          throw new DomainError('database/internal', `Route "${key}" returned an invalid value: ${checked.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
        }
        await this.audit(spec, caller, 'ok', startedAt, parsed, traceId, undefined, checked.data, auditExtra)
        return checked.data
      } catch (error) {
        if (caller !== undefined && spec?.audit !== undefined) await this.audit(spec, caller, this.outcomeOf(error), startedAt, parsed, traceId, error)
        throw this.toRemoteError(error, traceId)
      }
    })
  }

  protected streamRoute<K extends ApiKey>(key: K, args: readonly unknown[], signal: AbortSignal): AsyncIterable<unknown> {
    const traceId = newTraceId()
    // An async generator body runs under the context of whoever calls `.next()`, not the context
    // in which it was created. Wrap each iterator step so the trace stays bound even though DSH's
    // gateway drives the stream from outside our scope.
    return {
      [Symbol.asyncIterator]: (): AsyncIterator<unknown> => {
        const inner = this.streamRouteWithTrace(key, args, signal, traceId)[Symbol.asyncIterator]()
        const step = <T>(work: () => Promise<T>): Promise<T> => runWithTraceId(traceId, work)
        return {
          next: (...nextArgs: [] | [unknown]) => step(() =>
            (inner.next as (...values: [] | [unknown]) => Promise<IteratorResult<unknown>>).apply(inner, nextArgs)),
          return: (value?: unknown) => step(async () =>
            (inner.return === undefined
              ? { done: true as const, value }
              : await (inner.return as (input: unknown) => Promise<IteratorResult<unknown>>).call(inner, value))),
          throw: (error?: unknown) => step(async () =>
            (inner.throw === undefined
              ? Promise.reject(error)
              : await (inner.throw as (input: unknown) => Promise<IteratorResult<unknown>>).call(inner, error))),
        }
      },
    }
  }

  private async *streamRouteWithTrace<K extends ApiKey>(key: K, args: readonly unknown[], signal: AbortSignal, traceId: string): AsyncIterable<unknown> {
    const found = SPECS.get(key)
    let routes: RemoteRoutes
    let checkedArgs: unknown[] = []
    const startedAt = performance.now()
    let caller: OwnerRef | undefined
    try {
      if (found === undefined || !('stream' in found) || found.stream !== true) throw new DomainError('database/internal', `Unknown stream route: ${key}`)
      if (args.length !== found.params.length) {
        throw new DomainError('database/bad-request', `${key} expects ${found.params.length} argument(s), got ${args.length}.`)
      }
      for (let index = 0; index < args.length; index += 1) {
        const param = found.params[index]!
        const result = param.schema.safeParse(args[index])
        if (!result.success) throw new DomainError('database/bad-request', `${key}: parameter "${param.name}" is invalid: ${result.error.issues.map((issue) => issue.message).join('; ')}`)
        checkedArgs.push(result.data)
      }
      routes = await this.routes
      caller = this.caller()
    } catch (error) {
      if (caller !== undefined && found?.audit !== undefined) await this.audit(found, caller, this.outcomeOf(error), startedAt, args, traceId, error)
      throw this.toRemoteError(error, traceId)
    }
    // The try block above threw unless `found` is a stream route.
    const spec = found as RouteSpec
    /** Set once the terminal audit record has been written (ok, failed or cancelled), so finally never duplicates it. */
    let audited = false
    try {
      const stream = (routes as unknown as Record<string, (...values: unknown[]) => AsyncIterable<unknown>>)[key]!
      for await (const item of stream(caller, ...checkedArgs, signal)) {
        const checked = spec.result.safeParse(item)
        if (!checked.success) throw new DomainError('database/internal', `Stream route "${key}" yielded an invalid item.`)
        if (signal.aborted) return
        yield checked.data
      }
    } catch (error) {
      await this.audit(spec, caller, this.outcomeOf(error), startedAt, checkedArgs, traceId, error)
      audited = true
      throw this.toRemoteError(error, traceId)
    } finally {
      if (!audited) { await this.audit(spec, caller, signal.aborted ? 'cancelled' : 'ok', startedAt, checkedArgs, traceId); audited = true }
    }
  }
}

interface RuntimeKernelLike {
  audit: { append(record: AuditRecord): Promise<void> }
}

export type { ApiFunctions, RemoteRoutes }
