/**
 * Route dispatcher shared by every generated Remote method. It owns input validation, result
 * validation, DomainError → RemoteError mapping and stream item validation. Business logic lives in
 * application services behind `createRemoteRoutes`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { DomainError } from '../errors.ts'
import { ROUTES, type ApiFunctions, type ApiKey } from '../../shared/api.ts'
import type { Config } from '../config.ts'
import { openRemoteRoutes, type RemoteRoutes } from './routes.ts'
import type { OwnerRef } from '../../shared/types.ts'
import type { RuntimeKernel } from '../kernel.ts'

const SPECS = new Map(ROUTES.map((route) => [route.key, route]))

function toRemoteError(error: unknown): RemoteError {
  if (error instanceof RemoteError) return error
  if (error instanceof DomainError) return remoteError(error.code, error.message, error.details)
  return remoteError('database/internal', error instanceof Error ? error.message : String(error), {})
}
function remoteError(code: string, message: string, details: unknown): RemoteError {
  return new RemoteError(code as never, message, details as never)
}

export abstract class DatabaseRemoteBase extends TypertRemoteService {
  protected readonly routes: Promise<RemoteRoutes>

  constructor(ctx: Context, config: Config) {
    super(ctx, 'database')
    this.routes = openRemoteRoutes(ctx, config)
    void this.routes.catch((error) => {
      try { (ctx as unknown as { logger?: { error?(message: string): void } }).logger?.error?.(`database: runtime open failed: ${error instanceof Error ? error.message : String(error)}`) } catch { /* logger unavailable */ }
    })
    ctx.effect(() => () => this.routes.then((routes) => routes.shutdown()).catch(() => undefined), 'database: remote runtime shutdown')
  }

  get kernel(): Promise<RuntimeKernel> { return this.routes.then((routes) => routes.kernel) }

  private caller(): OwnerRef {
    const invocation = (this.ctx as unknown as { invocation?: { peer?: { principal?: { kind?: string; id?: string } } } }).invocation
    const principal = invocation?.peer?.principal
    if (principal === undefined) throw new DomainError('database/permission-denied', 'This Remote requires an authenticated peer.')
    return { kind: 'user', id: principal.id ?? principal.kind ?? 'owner' }
  }

  protected async unaryRoute<K extends ApiKey>(key: K, args: readonly unknown[]): Promise<unknown> {
    try {
      const spec = SPECS.get(key)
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
      const caller = this.caller()
      const routes = await this.routes
      const handler = (routes as unknown as Record<string, (...values: unknown[]) => Promise<unknown>>)[key]
      if (typeof handler !== 'function') throw new DomainError('database/internal', `Route "${key}" is not implemented.`)
      const value = await handler(caller, ...parsed)
      const checked = spec.result.safeParse(value)
      if (!checked.success) {
        throw new DomainError('database/internal', `Route "${key}" returned an invalid value: ${checked.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`)
      }
      return checked.data
    } catch (error) {
      throw toRemoteError(error)
    }
  }

  protected async *streamRoute<K extends ApiKey>(key: K, args: readonly unknown[], signal: AbortSignal): AsyncIterable<unknown> {
    let routes: RemoteRoutes
    let checkedArgs: unknown[]
    try {
      const spec = SPECS.get(key)
      if (spec === undefined || !('stream' in spec) || spec.stream !== true) throw new DomainError('database/internal', `Unknown stream route: ${key}`)
      if (args.length !== spec.params.length) {
        throw new DomainError('database/bad-request', `${key} expects ${spec.params.length} argument(s), got ${args.length}.`)
      }
      checkedArgs = []
      for (let index = 0; index < args.length; index += 1) {
        const param = spec.params[index]!
        const result = param.schema.safeParse(args[index])
        if (!result.success) throw new DomainError('database/bad-request', `${key}: parameter "${param.name}" is invalid: ${result.error.issues.map((issue) => issue.message).join('; ')}`)
        checkedArgs.push(result.data)
      }
      routes = await this.routes
    } catch (error) {
      throw toRemoteError(error)
    }
    const spec = SPECS.get(key)!
    let caller: OwnerRef
    try { caller = this.caller() } catch (error) { throw toRemoteError(error) }
    try {
      const stream = (routes as unknown as Record<string, (...values: unknown[]) => AsyncIterable<unknown>>)[key]!
      for await (const item of stream(caller, ...checkedArgs, signal)) {
        const checked = spec.result.safeParse(item)
        if (!checked.success) throw new DomainError('database/internal', `Stream route "${key}" yielded an invalid item.`)
        if (signal.aborted) return
        yield checked.data
      }
    } catch (error) {
      throw toRemoteError(error)
    }
  }
}

export type { ApiFunctions, RemoteRoutes }
