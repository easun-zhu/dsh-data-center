/* @generated from packages/data-center/src/shared/api.ts by scripts/generate-api.mjs — do not edit. */

import type { ApiFunctions, RemoteResult, StreamHandle } from '../shared/api.ts'
import { ERROR_CODES, type ErrorCode } from '../shared/error-codes.ts'

export { ERROR_CODES }
/** True for a code this Client knows; an unknown code from a newer Host is still shown, never hidden. */
export function isKnownErrorCode(code: unknown): code is ErrorCode {
  return typeof code === 'string' && (ERROR_CODES as readonly string[]).includes(code)
}

export interface RemoteLike {
  $mount(contribution: unknown): Promise<() => Promise<void>>
  database: Record<string, (...args: never[]) => unknown>
}

type ClientResult<T> = T extends Promise<infer R> ? Promise<R> : T
export type DatabaseApi = {
  [K in keyof ApiFunctions]: (...args: Parameters<ApiFunctions[K]>) => ClientResult<ReturnType<ApiFunctions[K]>>
}

export class DatabaseClientError extends Error {
  readonly code: ErrorCode | (string & {})
  readonly details: unknown
  constructor(code: string, message: string, details?: unknown) {
    super(message)
    this.name = 'DatabaseClientError'
    this.code = code
    this.details = details
  }
}

function unwrap<T>(result: RemoteResult<T>): T {
  if (result !== null && typeof result === 'object' && result.ok === true) return result.value as T
  const error = result?.error
  throw new DatabaseClientError(error?.code ?? 'database/internal', error?.message ?? 'Remote call failed.', error?.details)
}

const ROUTES = [{"method":"bootstrap","params":[],"stream":false},{"method":"listDrivers","params":[],"stream":false},{"method":"inspectExternalDriver","params":["req"],"stream":false},{"method":"loadExternalDriver","params":["req"],"stream":false},{"method":"unloadExternalDriver","params":["req"],"stream":false},{"method":"jdbcSettings","params":[],"stream":false},{"method":"inspectJdbcDriver","params":["req"],"stream":false},{"method":"testJdbcDriver","params":["req"],"stream":false},{"method":"testJavaRuntime","params":["req"],"stream":false},{"method":"saveJdbcDriver","params":["req"],"stream":false},{"method":"unloadJdbcDriver","params":["req"],"stream":false},{"method":"setJavaSettings","params":["req"],"stream":false},{"method":"listConnections","params":[],"stream":false},{"method":"listConnectionSessions","params":[],"stream":false},{"method":"connectConnection","params":["connectionId","expectedRevision"],"stream":false},{"method":"disconnectConnection","params":["connectionId"],"stream":false},{"method":"saveConnection","params":["input"],"stream":false},{"method":"deleteConnection","params":["connectionId","expectedRevision"],"stream":false},{"method":"testConnection","params":["input"],"stream":false},{"method":"exportConnections","params":[],"stream":false},{"method":"importConnections","params":["file","options"],"stream":false},{"method":"getCapabilities","params":["target"],"stream":false},{"method":"getTargetSnapshot","params":["target"],"stream":false},{"method":"listNamespaces","params":["req"],"stream":false},{"method":"listObjects","params":["req"],"stream":false},{"method":"describeObject","params":["req"],"stream":false},{"method":"getDdl","params":["req"],"stream":false},{"method":"listRoutines","params":["req"],"stream":false},{"method":"getRoutineSource","params":["req"],"stream":false},{"method":"searchObjects","params":["req"],"stream":false},{"method":"listServerSessions","params":["req"],"stream":false},{"method":"killServerSession","params":["req"],"stream":false},{"method":"startRun","params":["req"],"stream":false},{"method":"watchRun","params":["runId","afterSeq"],"stream":true},{"method":"runStatus","params":["runId","afterSeq"],"stream":false},{"method":"cancelRun","params":["runId"],"stream":false},{"method":"resultPage","params":["req"],"stream":false},{"method":"fetchMore","params":["req"],"stream":false},{"method":"releaseResult","params":["req"],"stream":false},{"method":"releaseRunResults","params":["runId"],"stream":false},{"method":"beginTransaction","params":["req"],"stream":false},{"method":"savepointTransaction","params":["req"],"stream":false},{"method":"rollbackToSavepoint","params":["req"],"stream":false},{"method":"commitTransaction","params":["ref"],"stream":false},{"method":"rollbackTransaction","params":["ref"],"stream":false},{"method":"listTransactions","params":[],"stream":false},{"method":"watchTransactions","params":["afterSeq"],"stream":true},{"method":"watchControl","params":["afterSeq"],"stream":true},{"method":"explain","params":["req"],"stream":false},{"method":"previewEdit","params":["req"],"stream":false},{"method":"previewEditBatch","params":["req"],"stream":false},{"method":"applyEdit","params":["req"],"stream":false},{"method":"resolveResultEdit","params":["req"],"stream":false},{"method":"getPreferences","params":[],"stream":false},{"method":"savePreferences","params":["patch"],"stream":false},{"method":"updateRuntimeLimits","params":["patch"],"stream":false},{"method":"listHistory","params":["req"],"stream":false},{"method":"deleteHistory","params":["id"],"stream":false},{"method":"clearHistory","params":[],"stream":false},{"method":"listScripts","params":[],"stream":false},{"method":"readScript","params":["path"],"stream":false},{"method":"writeScript","params":["path","content"],"stream":false},{"method":"aiPolicy","params":[],"stream":false},{"method":"updateAiPolicy","params":["patch","expectedRevision"],"stream":false},{"method":"listSessionBindings","params":["sessionId"],"stream":false},{"method":"bindSession","params":["input"],"stream":false},{"method":"removeSessionBinding","params":["sessionId","connectionId"],"stream":false},{"method":"startExport","params":["req"],"stream":false},{"method":"listTasks","params":[],"stream":false},{"method":"getTask","params":["req"],"stream":false},{"method":"watchTask","params":["req"],"stream":true},{"method":"cancelTask","params":["req"],"stream":false},{"method":"listTaskArtifacts","params":["req"],"stream":false},{"method":"deleteArtifact","params":["req"],"stream":false},{"method":"downloadArtifact","params":["req"],"stream":true},{"method":"diagnostics","params":[],"stream":false}] as const

const PACKAGE = 'dsh-data-center'

function jsonParam(name: string): object {
  return {
    name, wire: name, source: 'json',
    codec: { mode: 'strict', typeSymbol: `dsh-data-center/${name}`, create: () => ({ parse: (value: unknown) => value }) },
  }
}

function descriptor(route: (typeof ROUTES)[number]): object {
  return {
    id: `dsh-data-center/database.${route.method}`, service: 'database', namespace: 'database', method: route.method,
    ...(route.stream ? { mode: 'stream' } : {}),
    invocation: { kind: 'direct' },
    parameters: route.params.map(jsonParam),
    ...(route.stream ? { cancellation: { parameter: 'signal' } } : {}),
    result: { mode: 'src-json' },
  }
}

export const databaseContribution = {
  package: PACKAGE,
  descriptors: ROUTES.map(descriptor),
}

/** Thin generated proxy; every call is positional and has a matching Host method. */
export function createDatabaseApi(remote: RemoteLike): DatabaseApi {
  const api: Record<string, (...args: unknown[]) => unknown> = {}
  for (const route of ROUTES) {
    const call = (...args: unknown[]): unknown => {
      if (args.length !== route.params.length + (route.stream ? 1 : 0)) {
        throw new DatabaseClientError('database/bad-request', `database.${route.method} expects ${route.params.length + (route.stream ? 1 : 0)} argument(s).`)
      }
      const method = remote.database[route.method]
      if (route.stream) return method(...(args as never[])) as StreamHandle<unknown>
      return Promise.resolve(method(...(args as never[])) as RemoteResult<unknown>).then(unwrap)
    }
    api[route.method] = call
  }
  return api as unknown as DatabaseApi
}
