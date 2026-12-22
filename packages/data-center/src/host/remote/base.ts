/**
 * Route dispatcher shared by every generated Remote method. It owns input validation, result
 * validation, DomainError → RemoteError mapping, stream item validation and the audit record for
 * routes that declare one. Business logic lives in application services behind `createRemoteRoutes`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { DomainError } from '../errors.ts'
import { ROUTES, type ApiFunctions, type ApiKey, type RouteSpec } from '../../shared/api.ts'
import type { Config } from '../config.ts'
import { openRemoteRoutes, type RemoteRoutes } from './routes.ts'
import type { OwnerRef } from '../../shared/types.ts'
import type { AuditRecord } from '../application/audit.ts'

const SPECS = new Map<string, RouteSpec>(ROUTES.map((route) => [route.key, route]))
const DENIED_CODES = new Set(['database/permission-denied', 'database/policy-denied', 'database/approval-policy-never'])

function toRemoteError(error: unknown): RemoteError {
  if (error instanceof RemoteError) return error
  if (error instanceof DomainError) return remoteError(error.code, error.message, error.details)
  return remoteError('database/internal', error instanceof Error ? error.message : String(error), {})
}
function remoteError(code: string, message: string, details: unknown): RemoteError {
  return new RemoteError(code as never, message, details as never)
}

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
      this.logRuntime(`database: runtime open failed: ${error instanceof Error ? error.message : String(error)}`, 'error')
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

  private caller(): OwnerRef {
    const invocation = (this.ctx as unknown as { invocation?: { peer?: { principal?: { kind?: string; id?: string } } } }).invocation
    const principal = invocation?.peer?.principal
    if (principal === undefined) throw new DomainError('database/permission-denied', 'This Remote requires an authenticated peer.')
    return { kind: 'user', id: principal.id ?? principal.kind ?? 'owner' }
  }

  /** One audit record per audited route: actor, action, outcome (ok/failed/denied/cancelled), duration, error kind. */
  private async audit(spec: RouteSpec, caller: OwnerRef, outcome: AuditRecord['outcome'], startedAt: number, error?: unknown): Promise<void> {
    if (spec.audit === undefined) return
    const record: AuditRecord = {
      at: Date.now(), actor: caller, action: spec.audit, outcome, durationMs: Math.max(0, Date.now() - startedAt),
      ...(error === undefined ? {} : { errorKind: error instanceof DomainError ? error.code : 'database/internal' }),
    }
    try { (await this.routes).kernel.audit.append(record).catch((writeError) => { this.logRuntime(`db.audit.write-failed: ${String(writeError)}`, 'warn') }) }
    catch (error) { this.logRuntime(`db.audit.write-failed: ${String(error)}`, 'warn') }
  }

  private outcomeOf(error: unknown): AuditRecord['outcome'] {
    if (error instanceof DomainError) return DENIED_CODES.has(error.code) ? 'denied' : error.code === 'database/cancelled' ? 'cancelled' : 'failed'
    return 'failed'
  }

  protected async unaryRoute<K extends ApiKey>(key: K, args: readonly unknown[]): Promise<unknown> {
    const spec = SPECS.get(key)
    const startedAt = Date.now()
    let caller: OwnerRef | undefined
    try {
      if (spec === undefined || ('stream' in spec && spec.stream === true)) throw new DomainError('database/internal', `Unknown unary route: ${key}`)
      if (args.length !== spec.params.length) {
        throw new DomainError('database/bad-request', `${key} expects ${spec.params.length} argument(s), got ${args.length}.`)
      }
      const parsed: unknown[] = []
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
      const checked = spec.result.safeParse(value)
      if (!checked.success) {
        throw new DomainError('database/internal', `Route "${key}" returned an invalid value: ${checked.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
      }
      await this.audit(spec, caller, 'ok', startedAt)
      return checked.data
    } catch (error) {
      if (caller !== undefined && spec?.audit !== undefined) await this.audit(spec, caller, this.outcomeOf(error), startedAt, error)
      throw toRemoteError(error)
    }
  }

  protected async *streamRoute<K extends ApiKey>(key: K, args: readonly unknown[], signal: AbortSignal): AsyncIterable<unknown> {
    const found: RouteSpec | undefined = SPECS.get(key)
    let routes: RemoteRoutes
    let checkedArgs: unknown[]
    const startedAt = Date.now()
    let caller: OwnerRef | undefined
    try {
      if (found === undefined || !('stream' in found) || found.stream !== true) throw new DomainError('database/internal', `Unknown stream route: ${key}`)
      if (args.length !== found.params.length) {
        throw new DomainError('database/bad-request', `${key} expects ${found.params.length} argument(s), got ${args.length}.`)
      }
      checkedArgs = []
      for (let index = 0; index < args.length; index += 1) {
        const param = found.params[index]!
        const result = param.schema.safeParse(args[index])
        if (!result.success) throw new DomainError('database/bad-request', `${key}: parameter "${param.name}" is invalid: ${result.error.issues.map((issue) => issue.message).join('; ')}`)
        checkedArgs.push(result.data)
      }
      routes = await this.routes
      caller = this.caller()
    } catch (error) {
      if (caller !== undefined && found?.audit !== undefined) await this.audit(found, caller, this.outcomeOf(error), startedAt, error)
      throw toRemoteError(error)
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
      await this.audit(spec, caller, this.outcomeOf(error), startedAt, error)
      audited = true
      throw toRemoteError(error)
    } finally {
      if (!audited) { await this.audit(spec, caller, signal.aborted ? 'cancelled' : 'ok', startedAt); audited = true }
    }
  }
}

interface RuntimeKernelLike {
  audit: { append(record: AuditRecord): Promise<void> }
}

export type { ApiFunctions, RemoteRoutes }
