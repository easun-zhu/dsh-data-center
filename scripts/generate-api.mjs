/**
 * Generate the Host controller and Client Remote bindings from src/shared/api.ts.
 * Both generated files are committed for typechecking and verified by --check.
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const api = await import(pathToFileURL(resolve(root, 'packages/data-center/src/shared/api.ts')).href)
const routes = api.ROUTES
const check = process.argv.includes('--check')
const header = [
  '/* @generated from packages/data-center/src/shared/api.ts by scripts/generate-api.mjs — do not edit. */',
  '',
]

const controllerLines = [
  ...header,
  "import type { Context } from '@deepseek-ai/cordis'",
  "import { Remote } from '@deepseek-ai/dsh-typert-protocol'",
  "import type { Config } from '../config.ts'",
  "import { DatabaseRemoteBase } from './base.ts'",
  "import type { ApiFunctions } from '../../shared/api.ts'",
  "import type { OwnerRef } from '../../shared/types.ts'",
  '',
  '/**',
  ' * The handler table openRemoteRoutes must return: the authenticated caller first, then exactly the',
  ' * wire parameters of ApiFunctions in order. A reordered or mistyped handler fails to compile.',
  ' */',
  'export type RemoteHandlers = {',
  '  [K in keyof ApiFunctions]: (caller: OwnerRef, ...args: Parameters<ApiFunctions[K]>) => ReturnType<ApiFunctions[K]>',
  '}',
  '',
  'export class DatabaseController extends DatabaseRemoteBase {',
  '  static inject = [\'storageDomain\']',
  '',
  '  constructor(ctx: Context, config: Config) {',
  '    super(ctx, config)',
  '  }',
]
for (const route of routes) {
  controllerLines.push('', route.stream ? '  @Remote({ mode: \'stream\' })' : '  @Remote')
  const args = []
  route.params.forEach((param, index) => args.push(`${param.name}: Parameters<ApiFunctions['${route.key}']>[${index}]`))
  if (route.stream) args.push('signal: AbortSignal')
  controllerLines.push(`  ${route.method}(${args.join(', ')}): ReturnType<ApiFunctions['${route.key}']> {`)
  if (route.stream) {
    controllerLines.push(`    return this.streamRoute('${route.key}', [${route.params.map((p) => p.name).join(', ')}], signal) as ReturnType<ApiFunctions['${route.key}']>`)
  } else {
    controllerLines.push(`    return this.unaryRoute('${route.key}', [${route.params.map((p) => p.name).join(', ')}]) as ReturnType<ApiFunctions['${route.key}']>`)
  }
  controllerLines.push('  }')
}
controllerLines.push('}', '')
const controllerFile = resolve(root, 'packages/data-center/src/host/remote/generated-controller.ts')

const descriptorData = routes.map((route) => ({
  method: route.method,
  params: route.params.map((param) => param.name),
  stream: route.stream === true,
}))
const clientLines = [
  ...header,
  "import type { ApiFunctions, RemoteResult, StreamHandle } from '../shared/api.ts'",
  "import { ERROR_CODES, type ErrorCode } from '../shared/error-codes.ts'",
  '',
  'export { ERROR_CODES }',
  '/** True for a code this Client knows; an unknown code from a newer Host is still shown, never hidden. */',
  'export function isKnownErrorCode(code: unknown): code is ErrorCode {',
  "  return typeof code === 'string' && (ERROR_CODES as readonly string[]).includes(code)",
  '}',
  '',
  'export interface RemoteLike {',
  '  $mount(contribution: unknown): Promise<() => Promise<void>>',
  '  database: Record<string, (...args: never[]) => unknown>',
  '}',
  '',
  'type ClientResult<T> = T extends Promise<infer R> ? Promise<R> : T',
  'export type DatabaseApi = {',
  '  [K in keyof ApiFunctions]: (...args: Parameters<ApiFunctions[K]>) => ClientResult<ReturnType<ApiFunctions[K]>>',
  '}',
  '',
  'export class DatabaseClientError extends Error {',
  '  readonly code: ErrorCode | (string & {})',
  '  readonly details: unknown',
  '  constructor(code: string, message: string, details?: unknown) {',
  '    super(message)',
  '    this.name = \'DatabaseClientError\'',
  '    this.code = code',
  '    this.details = details',
  '  }',
  '}',
  '',
  'function unwrap<T>(result: RemoteResult<T>): T {',
  '  if (result !== null && typeof result === \'object\' && result.ok === true) return result.value as T',
  '  const error = result?.error',
  '  throw new DatabaseClientError(error?.code ?? \'database/internal\', error?.message ?? \'Remote call failed.\', error?.details)',
  '}',
  '',
  'const ROUTES = ' + JSON.stringify(descriptorData) + ' as const',
  '',
  'const PACKAGE = \'dsh-data-center\'',
  '',
  'function jsonParam(name: string): object {',
  '  return {',
  '    name, wire: name, source: \'json\',',
  '    codec: { mode: \'strict\', typeSymbol: `dsh-data-center/${name}`, create: () => ({ parse: (value: unknown) => value }) },',
  '  }',
  '}',
  '',
  'function descriptor(route: (typeof ROUTES)[number]): object {',
  '  return {',
  '    id: `dsh-data-center/database.${route.method}`, service: \'database\', namespace: \'database\', method: route.method,',
  '    ...(route.stream ? { mode: \'stream\' } : {}),',
  '    invocation: { kind: \'direct\' },',
  '    parameters: route.params.map(jsonParam),',
  '    ...(route.stream ? { cancellation: { parameter: \'signal\' } } : {}),',
  '    result: { mode: \'src-json\' },',
  '  }',
  '}',
  '',
  'export const databaseContribution = {',
  '  package: PACKAGE,',
  '  descriptors: ROUTES.map(descriptor),',
  '}',
  '',
  '/** Thin generated proxy; every call is positional and has a matching Host method. */',
  'export function createDatabaseApi(remote: RemoteLike): DatabaseApi {',
  '  const api: Record<string, (...args: unknown[]) => unknown> = {}',
  '  for (const route of ROUTES) {',
  '    const call = (...args: unknown[]): unknown => {',
  '      if (args.length !== route.params.length + (route.stream ? 1 : 0)) {',
  '        throw new DatabaseClientError(\'database/bad-request\', `database.${route.method} expects ${route.params.length + (route.stream ? 1 : 0)} argument(s).`)',
  '      }',
  '      const method = remote.database[route.method]',
  '      if (route.stream) return method(...(args as never[])) as StreamHandle<unknown>',
  '      return Promise.resolve(method(...(args as never[])) as RemoteResult<unknown>).then(unwrap)',
  '    }',
  '    api[route.method] = call',
  '  }',
  '  return api as unknown as DatabaseApi',
  '}',
  '',
]
const clientFile = resolve(root, 'packages/data-center/src/client/generated-api.ts')

function write(path, text) {
  if (check) {
    if (!existsSync(path) || readFileSync(path, 'utf8') !== text) {
      console.error(`generated source is stale: ${path.slice(root.length + 1)} (run npm run generate)`)
      process.exitCode = 1
    }
    return
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  console.log(`generate-api: ${path.slice(root.length + 1)}`)
}
write(controllerFile, controllerLines.join('\n'))
write(clientFile, clientLines.join('\n'))
