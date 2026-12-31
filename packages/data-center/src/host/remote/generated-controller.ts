/* @generated from packages/data-center/src/shared/api.ts by scripts/generate-api.mjs — do not edit. */

import type { Context } from '@deepseek-ai/cordis'
import { Remote } from '@deepseek-ai/dsh-typert-protocol'
import type { Config } from '../config.ts'
import { DatabaseRemoteBase } from './base.ts'
import type { ApiFunctions } from '../../shared/api.ts'
import type { OwnerRef } from '../../shared/types.ts'

/**
 * The handler table openRemoteRoutes must return: the authenticated caller first, then exactly the
 * wire parameters of ApiFunctions in order. A reordered or mistyped handler fails to compile.
 */
export type RemoteHandlers = {
  [K in keyof ApiFunctions]: (caller: OwnerRef, ...args: Parameters<ApiFunctions[K]>) => ReturnType<ApiFunctions[K]>
}

export class DatabaseController extends DatabaseRemoteBase {
  static inject = ['storageDomain']

  constructor(ctx: Context, config: Config) {
    super(ctx, config)
  }

  @Remote
  bootstrap(): ReturnType<ApiFunctions['bootstrap']> {
    return this.unaryRoute('bootstrap', []) as ReturnType<ApiFunctions['bootstrap']>
  }

  @Remote
  listDrivers(): ReturnType<ApiFunctions['listDrivers']> {
    return this.unaryRoute('listDrivers', []) as ReturnType<ApiFunctions['listDrivers']>
  }

  @Remote
  inspectExternalDriver(req: Parameters<ApiFunctions['inspectExternalDriver']>[0]): ReturnType<ApiFunctions['inspectExternalDriver']> {
    return this.unaryRoute('inspectExternalDriver', [req]) as ReturnType<ApiFunctions['inspectExternalDriver']>
  }

  @Remote
  loadExternalDriver(req: Parameters<ApiFunctions['loadExternalDriver']>[0]): ReturnType<ApiFunctions['loadExternalDriver']> {
    return this.unaryRoute('loadExternalDriver', [req]) as ReturnType<ApiFunctions['loadExternalDriver']>
  }

  @Remote
  unloadExternalDriver(req: Parameters<ApiFunctions['unloadExternalDriver']>[0]): ReturnType<ApiFunctions['unloadExternalDriver']> {
    return this.unaryRoute('unloadExternalDriver', [req]) as ReturnType<ApiFunctions['unloadExternalDriver']>
  }

  @Remote
  jdbcSettings(): ReturnType<ApiFunctions['jdbcSettings']> {
    return this.unaryRoute('jdbcSettings', []) as ReturnType<ApiFunctions['jdbcSettings']>
  }

  @Remote
  inspectJdbcDriver(req: Parameters<ApiFunctions['inspectJdbcDriver']>[0]): ReturnType<ApiFunctions['inspectJdbcDriver']> {
    return this.unaryRoute('inspectJdbcDriver', [req]) as ReturnType<ApiFunctions['inspectJdbcDriver']>
  }

  @Remote
  testJdbcDriver(req: Parameters<ApiFunctions['testJdbcDriver']>[0]): ReturnType<ApiFunctions['testJdbcDriver']> {
    return this.unaryRoute('testJdbcDriver', [req]) as ReturnType<ApiFunctions['testJdbcDriver']>
  }

  @Remote
  testJavaRuntime(req: Parameters<ApiFunctions['testJavaRuntime']>[0]): ReturnType<ApiFunctions['testJavaRuntime']> {
    return this.unaryRoute('testJavaRuntime', [req]) as ReturnType<ApiFunctions['testJavaRuntime']>
  }

  @Remote
  saveJdbcDriver(req: Parameters<ApiFunctions['saveJdbcDriver']>[0]): ReturnType<ApiFunctions['saveJdbcDriver']> {
    return this.unaryRoute('saveJdbcDriver', [req]) as ReturnType<ApiFunctions['saveJdbcDriver']>
  }

  @Remote
  unloadJdbcDriver(req: Parameters<ApiFunctions['unloadJdbcDriver']>[0]): ReturnType<ApiFunctions['unloadJdbcDriver']> {
    return this.unaryRoute('unloadJdbcDriver', [req]) as ReturnType<ApiFunctions['unloadJdbcDriver']>
  }

  @Remote
  setJavaSettings(req: Parameters<ApiFunctions['setJavaSettings']>[0]): ReturnType<ApiFunctions['setJavaSettings']> {
    return this.unaryRoute('setJavaSettings', [req]) as ReturnType<ApiFunctions['setJavaSettings']>
  }

  @Remote
  listConnections(): ReturnType<ApiFunctions['listConnections']> {
    return this.unaryRoute('listConnections', []) as ReturnType<ApiFunctions['listConnections']>
  }

  @Remote
  listConnectionSessions(): ReturnType<ApiFunctions['listConnectionSessions']> {
    return this.unaryRoute('listConnectionSessions', []) as ReturnType<ApiFunctions['listConnectionSessions']>
  }

  @Remote
  connectConnection(connectionId: Parameters<ApiFunctions['connectConnection']>[0], expectedRevision: Parameters<ApiFunctions['connectConnection']>[1]): ReturnType<ApiFunctions['connectConnection']> {
    return this.unaryRoute('connectConnection', [connectionId, expectedRevision]) as ReturnType<ApiFunctions['connectConnection']>
  }

  @Remote
  disconnectConnection(connectionId: Parameters<ApiFunctions['disconnectConnection']>[0]): ReturnType<ApiFunctions['disconnectConnection']> {
    return this.unaryRoute('disconnectConnection', [connectionId]) as ReturnType<ApiFunctions['disconnectConnection']>
  }

  @Remote
  saveConnection(input: Parameters<ApiFunctions['saveConnection']>[0]): ReturnType<ApiFunctions['saveConnection']> {
    return this.unaryRoute('saveConnection', [input]) as ReturnType<ApiFunctions['saveConnection']>
  }

  @Remote
  deleteConnection(connectionId: Parameters<ApiFunctions['deleteConnection']>[0], expectedRevision: Parameters<ApiFunctions['deleteConnection']>[1]): ReturnType<ApiFunctions['deleteConnection']> {
    return this.unaryRoute('deleteConnection', [connectionId, expectedRevision]) as ReturnType<ApiFunctions['deleteConnection']>
  }

  @Remote
  testConnection(input: Parameters<ApiFunctions['testConnection']>[0]): ReturnType<ApiFunctions['testConnection']> {
    return this.unaryRoute('testConnection', [input]) as ReturnType<ApiFunctions['testConnection']>
  }

  @Remote
  exportConnections(): ReturnType<ApiFunctions['exportConnections']> {
    return this.unaryRoute('exportConnections', []) as ReturnType<ApiFunctions['exportConnections']>
  }

  @Remote
  importConnections(file: Parameters<ApiFunctions['importConnections']>[0], options: Parameters<ApiFunctions['importConnections']>[1]): ReturnType<ApiFunctions['importConnections']> {
    return this.unaryRoute('importConnections', [file, options]) as ReturnType<ApiFunctions['importConnections']>
  }

  @Remote
  getCapabilities(target: Parameters<ApiFunctions['getCapabilities']>[0]): ReturnType<ApiFunctions['getCapabilities']> {
    return this.unaryRoute('getCapabilities', [target]) as ReturnType<ApiFunctions['getCapabilities']>
  }

  @Remote
  getTargetSnapshot(target: Parameters<ApiFunctions['getTargetSnapshot']>[0]): ReturnType<ApiFunctions['getTargetSnapshot']> {
    return this.unaryRoute('getTargetSnapshot', [target]) as ReturnType<ApiFunctions['getTargetSnapshot']>
  }

  @Remote
  listNamespaces(req: Parameters<ApiFunctions['listNamespaces']>[0]): ReturnType<ApiFunctions['listNamespaces']> {
    return this.unaryRoute('listNamespaces', [req]) as ReturnType<ApiFunctions['listNamespaces']>
  }

  @Remote
  listObjects(req: Parameters<ApiFunctions['listObjects']>[0]): ReturnType<ApiFunctions['listObjects']> {
    return this.unaryRoute('listObjects', [req]) as ReturnType<ApiFunctions['listObjects']>
  }

  @Remote
  describeObject(req: Parameters<ApiFunctions['describeObject']>[0]): ReturnType<ApiFunctions['describeObject']> {
    return this.unaryRoute('describeObject', [req]) as ReturnType<ApiFunctions['describeObject']>
  }

  @Remote
  getDdl(req: Parameters<ApiFunctions['getDdl']>[0]): ReturnType<ApiFunctions['getDdl']> {
    return this.unaryRoute('getDdl', [req]) as ReturnType<ApiFunctions['getDdl']>
  }

  @Remote
  listRoutines(req: Parameters<ApiFunctions['listRoutines']>[0]): ReturnType<ApiFunctions['listRoutines']> {
    return this.unaryRoute('listRoutines', [req]) as ReturnType<ApiFunctions['listRoutines']>
  }

  @Remote
  getRoutineSource(req: Parameters<ApiFunctions['getRoutineSource']>[0]): ReturnType<ApiFunctions['getRoutineSource']> {
    return this.unaryRoute('getRoutineSource', [req]) as ReturnType<ApiFunctions['getRoutineSource']>
  }

  @Remote
  searchObjects(req: Parameters<ApiFunctions['searchObjects']>[0]): ReturnType<ApiFunctions['searchObjects']> {
    return this.unaryRoute('searchObjects', [req]) as ReturnType<ApiFunctions['searchObjects']>
  }

  @Remote
  listServerSessions(req: Parameters<ApiFunctions['listServerSessions']>[0]): ReturnType<ApiFunctions['listServerSessions']> {
    return this.unaryRoute('listServerSessions', [req]) as ReturnType<ApiFunctions['listServerSessions']>
  }

  @Remote
  killServerSession(req: Parameters<ApiFunctions['killServerSession']>[0]): ReturnType<ApiFunctions['killServerSession']> {
    return this.unaryRoute('killServerSession', [req]) as ReturnType<ApiFunctions['killServerSession']>
  }

  @Remote
  startRun(req: Parameters<ApiFunctions['startRun']>[0]): ReturnType<ApiFunctions['startRun']> {
    return this.unaryRoute('startRun', [req]) as ReturnType<ApiFunctions['startRun']>
  }

  @Remote({ mode: 'stream' })
  watchRun(runId: Parameters<ApiFunctions['watchRun']>[0], afterSeq: Parameters<ApiFunctions['watchRun']>[1], signal: AbortSignal): ReturnType<ApiFunctions['watchRun']> {
    return this.streamRoute('watchRun', [runId, afterSeq], signal) as ReturnType<ApiFunctions['watchRun']>
  }

  @Remote
  runStatus(runId: Parameters<ApiFunctions['runStatus']>[0], afterSeq: Parameters<ApiFunctions['runStatus']>[1]): ReturnType<ApiFunctions['runStatus']> {
    return this.unaryRoute('runStatus', [runId, afterSeq]) as ReturnType<ApiFunctions['runStatus']>
  }

  @Remote
  cancelRun(runId: Parameters<ApiFunctions['cancelRun']>[0]): ReturnType<ApiFunctions['cancelRun']> {
    return this.unaryRoute('cancelRun', [runId]) as ReturnType<ApiFunctions['cancelRun']>
  }

  @Remote
  resultPage(req: Parameters<ApiFunctions['resultPage']>[0]): ReturnType<ApiFunctions['resultPage']> {
    return this.unaryRoute('resultPage', [req]) as ReturnType<ApiFunctions['resultPage']>
  }

  @Remote
  fetchMore(req: Parameters<ApiFunctions['fetchMore']>[0]): ReturnType<ApiFunctions['fetchMore']> {
    return this.unaryRoute('fetchMore', [req]) as ReturnType<ApiFunctions['fetchMore']>
  }

  @Remote
  releaseResult(req: Parameters<ApiFunctions['releaseResult']>[0]): ReturnType<ApiFunctions['releaseResult']> {
    return this.unaryRoute('releaseResult', [req]) as ReturnType<ApiFunctions['releaseResult']>
  }

  @Remote
  releaseRunResults(runId: Parameters<ApiFunctions['releaseRunResults']>[0]): ReturnType<ApiFunctions['releaseRunResults']> {
    return this.unaryRoute('releaseRunResults', [runId]) as ReturnType<ApiFunctions['releaseRunResults']>
  }

  @Remote
  beginTransaction(req: Parameters<ApiFunctions['beginTransaction']>[0]): ReturnType<ApiFunctions['beginTransaction']> {
    return this.unaryRoute('beginTransaction', [req]) as ReturnType<ApiFunctions['beginTransaction']>
  }

  @Remote
  savepointTransaction(req: Parameters<ApiFunctions['savepointTransaction']>[0]): ReturnType<ApiFunctions['savepointTransaction']> {
    return this.unaryRoute('savepointTransaction', [req]) as ReturnType<ApiFunctions['savepointTransaction']>
  }

  @Remote
  rollbackToSavepoint(req: Parameters<ApiFunctions['rollbackToSavepoint']>[0]): ReturnType<ApiFunctions['rollbackToSavepoint']> {
    return this.unaryRoute('rollbackToSavepoint', [req]) as ReturnType<ApiFunctions['rollbackToSavepoint']>
  }

  @Remote
  commitTransaction(ref: Parameters<ApiFunctions['commitTransaction']>[0]): ReturnType<ApiFunctions['commitTransaction']> {
    return this.unaryRoute('commitTransaction', [ref]) as ReturnType<ApiFunctions['commitTransaction']>
  }

  @Remote
  rollbackTransaction(ref: Parameters<ApiFunctions['rollbackTransaction']>[0]): ReturnType<ApiFunctions['rollbackTransaction']> {
    return this.unaryRoute('rollbackTransaction', [ref]) as ReturnType<ApiFunctions['rollbackTransaction']>
  }

  @Remote
  listTransactions(): ReturnType<ApiFunctions['listTransactions']> {
    return this.unaryRoute('listTransactions', []) as ReturnType<ApiFunctions['listTransactions']>
  }

  @Remote({ mode: 'stream' })
  watchTransactions(afterSeq: Parameters<ApiFunctions['watchTransactions']>[0], signal: AbortSignal): ReturnType<ApiFunctions['watchTransactions']> {
    return this.streamRoute('watchTransactions', [afterSeq], signal) as ReturnType<ApiFunctions['watchTransactions']>
  }

  @Remote({ mode: 'stream' })
  watchControl(afterSeq: Parameters<ApiFunctions['watchControl']>[0], signal: AbortSignal): ReturnType<ApiFunctions['watchControl']> {
    return this.streamRoute('watchControl', [afterSeq], signal) as ReturnType<ApiFunctions['watchControl']>
  }

  @Remote
  explain(req: Parameters<ApiFunctions['explain']>[0]): ReturnType<ApiFunctions['explain']> {
    return this.unaryRoute('explain', [req]) as ReturnType<ApiFunctions['explain']>
  }

  @Remote
  previewEdit(req: Parameters<ApiFunctions['previewEdit']>[0]): ReturnType<ApiFunctions['previewEdit']> {
    return this.unaryRoute('previewEdit', [req]) as ReturnType<ApiFunctions['previewEdit']>
  }

  @Remote
  previewEditBatch(req: Parameters<ApiFunctions['previewEditBatch']>[0]): ReturnType<ApiFunctions['previewEditBatch']> {
    return this.unaryRoute('previewEditBatch', [req]) as ReturnType<ApiFunctions['previewEditBatch']>
  }

  @Remote
  applyEdit(req: Parameters<ApiFunctions['applyEdit']>[0]): ReturnType<ApiFunctions['applyEdit']> {
    return this.unaryRoute('applyEdit', [req]) as ReturnType<ApiFunctions['applyEdit']>
  }

  @Remote
  resolveResultEdit(req: Parameters<ApiFunctions['resolveResultEdit']>[0]): ReturnType<ApiFunctions['resolveResultEdit']> {
    return this.unaryRoute('resolveResultEdit', [req]) as ReturnType<ApiFunctions['resolveResultEdit']>
  }

  @Remote
  getPreferences(): ReturnType<ApiFunctions['getPreferences']> {
    return this.unaryRoute('getPreferences', []) as ReturnType<ApiFunctions['getPreferences']>
  }

  @Remote
  savePreferences(patch: Parameters<ApiFunctions['savePreferences']>[0]): ReturnType<ApiFunctions['savePreferences']> {
    return this.unaryRoute('savePreferences', [patch]) as ReturnType<ApiFunctions['savePreferences']>
  }

  @Remote
  updateRuntimeLimits(patch: Parameters<ApiFunctions['updateRuntimeLimits']>[0]): ReturnType<ApiFunctions['updateRuntimeLimits']> {
    return this.unaryRoute('updateRuntimeLimits', [patch]) as ReturnType<ApiFunctions['updateRuntimeLimits']>
  }

  @Remote
  listHistory(req: Parameters<ApiFunctions['listHistory']>[0]): ReturnType<ApiFunctions['listHistory']> {
    return this.unaryRoute('listHistory', [req]) as ReturnType<ApiFunctions['listHistory']>
  }

  @Remote
  deleteHistory(id: Parameters<ApiFunctions['deleteHistory']>[0]): ReturnType<ApiFunctions['deleteHistory']> {
    return this.unaryRoute('deleteHistory', [id]) as ReturnType<ApiFunctions['deleteHistory']>
  }

  @Remote
  clearHistory(): ReturnType<ApiFunctions['clearHistory']> {
    return this.unaryRoute('clearHistory', []) as ReturnType<ApiFunctions['clearHistory']>
  }

  @Remote
  listScripts(): ReturnType<ApiFunctions['listScripts']> {
    return this.unaryRoute('listScripts', []) as ReturnType<ApiFunctions['listScripts']>
  }

  @Remote
  readScript(path: Parameters<ApiFunctions['readScript']>[0]): ReturnType<ApiFunctions['readScript']> {
    return this.unaryRoute('readScript', [path]) as ReturnType<ApiFunctions['readScript']>
  }

  @Remote
  writeScript(path: Parameters<ApiFunctions['writeScript']>[0], content: Parameters<ApiFunctions['writeScript']>[1]): ReturnType<ApiFunctions['writeScript']> {
    return this.unaryRoute('writeScript', [path, content]) as ReturnType<ApiFunctions['writeScript']>
  }

  @Remote
  aiPolicy(): ReturnType<ApiFunctions['aiPolicy']> {
    return this.unaryRoute('aiPolicy', []) as ReturnType<ApiFunctions['aiPolicy']>
  }

  @Remote
  updateAiPolicy(patch: Parameters<ApiFunctions['updateAiPolicy']>[0], expectedRevision: Parameters<ApiFunctions['updateAiPolicy']>[1]): ReturnType<ApiFunctions['updateAiPolicy']> {
    return this.unaryRoute('updateAiPolicy', [patch, expectedRevision]) as ReturnType<ApiFunctions['updateAiPolicy']>
  }

  @Remote
  listSessionBindings(sessionId: Parameters<ApiFunctions['listSessionBindings']>[0]): ReturnType<ApiFunctions['listSessionBindings']> {
    return this.unaryRoute('listSessionBindings', [sessionId]) as ReturnType<ApiFunctions['listSessionBindings']>
  }

  @Remote
  bindSession(input: Parameters<ApiFunctions['bindSession']>[0]): ReturnType<ApiFunctions['bindSession']> {
    return this.unaryRoute('bindSession', [input]) as ReturnType<ApiFunctions['bindSession']>
  }

  @Remote
  removeSessionBinding(sessionId: Parameters<ApiFunctions['removeSessionBinding']>[0], connectionId: Parameters<ApiFunctions['removeSessionBinding']>[1]): ReturnType<ApiFunctions['removeSessionBinding']> {
    return this.unaryRoute('removeSessionBinding', [sessionId, connectionId]) as ReturnType<ApiFunctions['removeSessionBinding']>
  }

  @Remote
  startExport(req: Parameters<ApiFunctions['startExport']>[0]): ReturnType<ApiFunctions['startExport']> {
    return this.unaryRoute('startExport', [req]) as ReturnType<ApiFunctions['startExport']>
  }

  @Remote
  listTasks(): ReturnType<ApiFunctions['listTasks']> {
    return this.unaryRoute('listTasks', []) as ReturnType<ApiFunctions['listTasks']>
  }

  @Remote
  getTask(req: Parameters<ApiFunctions['getTask']>[0]): ReturnType<ApiFunctions['getTask']> {
    return this.unaryRoute('getTask', [req]) as ReturnType<ApiFunctions['getTask']>
  }

  @Remote({ mode: 'stream' })
  watchTask(req: Parameters<ApiFunctions['watchTask']>[0], signal: AbortSignal): ReturnType<ApiFunctions['watchTask']> {
    return this.streamRoute('watchTask', [req], signal) as ReturnType<ApiFunctions['watchTask']>
  }

  @Remote
  cancelTask(req: Parameters<ApiFunctions['cancelTask']>[0]): ReturnType<ApiFunctions['cancelTask']> {
    return this.unaryRoute('cancelTask', [req]) as ReturnType<ApiFunctions['cancelTask']>
  }

  @Remote
  listTaskArtifacts(req: Parameters<ApiFunctions['listTaskArtifacts']>[0]): ReturnType<ApiFunctions['listTaskArtifacts']> {
    return this.unaryRoute('listTaskArtifacts', [req]) as ReturnType<ApiFunctions['listTaskArtifacts']>
  }

  @Remote
  deleteArtifact(req: Parameters<ApiFunctions['deleteArtifact']>[0]): ReturnType<ApiFunctions['deleteArtifact']> {
    return this.unaryRoute('deleteArtifact', [req]) as ReturnType<ApiFunctions['deleteArtifact']>
  }

  @Remote({ mode: 'stream' })
  downloadArtifact(req: Parameters<ApiFunctions['downloadArtifact']>[0], signal: AbortSignal): ReturnType<ApiFunctions['downloadArtifact']> {
    return this.streamRoute('downloadArtifact', [req], signal) as ReturnType<ApiFunctions['downloadArtifact']>
  }

  @Remote
  diagnostics(): ReturnType<ApiFunctions['diagnostics']> {
    return this.unaryRoute('diagnostics', []) as ReturnType<ApiFunctions['diagnostics']>
  }
}
