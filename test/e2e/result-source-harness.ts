/**
 * Browser-level result-source scenario: mounts no UI, but bundles the REAL Client result store and
 * drives Host-shaped ResultPage deltas. It proves that continuation.next()-style sibling discovery,
 * pagination of both sets, and the idempotent inline diagnostics of a result view survive in the
 * shipped browser code.
 */
import { createResultStore } from '../../packages/data-center/src/client/store/resultStore.ts'
import type { ColumnMetadata, ResultPage, ResultSetInfo } from '../../packages/data-center/src/shared/types.ts'

interface ResultSourceHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  finalRows: Record<string, string[]>
  visibleIds: string[]
  /** Event ids of the inline diagnostics of each result view. */
  diagnosticIds: Record<string, string[]>
}

const state: ResultSourceHarnessState = {
  done: false, phase: 'boot', errors: [], checks: {}, finalRows: {}, visibleIds: [], diagnosticIds: {},
}
;(window as unknown as { __dcResultSourceE2e: ResultSourceHarnessState }).__dcResultSourceE2e = state
window.addEventListener('error', (event) => { state.errors.push(event.message) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(String((event as PromiseRejectionEvent).reason)) })

const column: ColumnMetadata = {
  name: 'n', ordinal: 0, nativeType: 'INT', logicalType: 'integer', nullable: false,
  editable: false, generated: false, identity: false,
}
const scope = {
  connectionId: 'c1', connectionRevision: 1, driverId: 'fake', productId: 'fake', driverVersion: '0', namespace: [],
  access: 'read-write' as const,
}
const info = (resultId: string, resultIndex: number, overrides: Partial<ResultSetInfo> = {}): ResultSetInfo => ({
  resultId: resultId as ResultSetInfo['resultId'], runId: 'run-1' as ResultSetInfo['runId'], statementIndex: 0, resultIndex,
  columns: [column], scope, generationId: 'g1', commandTag: 'CALL', rowCount: 0, byteCount: 0,
  hasMore: false, sourceClosed: false, sourceState: 'open', truncated: [], createdAt: 0, expiresAt: 999,
  activeFetch: false, ...overrides,
})
const row = (value: string) => [{ kind: 'int64' as const, value }]
const r1 = info('r1', 0, { rowCount: 1, hasMore: true })
const r2 = info('r2', 1, { rowCount: 1, hasMore: true })

let fetchCalls = 0
const api = {
  resultPage: async (): Promise<ResultPage> => ({ result: r1, rows: [row('1')], offset: 0 }),
  fetchMore: async ({ resultId }: { readonly resultId: string }): Promise<ResultPage> => {
    fetchCalls += 1
    const shared = { eventId: 'run-1:s0:d0', level: 'warning' as const, message: 'one host event, carried through two pages' }
    if (resultId === 'r1') {
      return {
        result: { ...r1, rowCount: 2, hasMore: false, sourceClosed: true, sourceState: 'closed' },
        rows: [row('2')], offset: 1, diagnostics: [shared],
        related: [{
          result: r2, rows: [row('10')], offset: 0, diagnostics: [shared],
        }],
      }
    }
    if (resultId === 'r2') {
      return {
        result: { ...r2, rowCount: 2, hasMore: false, sourceClosed: true, sourceState: 'closed' },
        rows: [row('11')], offset: 1,
      }
    }
    throw new Error(`unexpected fetchMore for ${resultId}`)
  },
  releaseResult: async () => undefined,
  releaseRunResults: async () => undefined,
}

async function main(): Promise<void> {
  const results = createResultStore({ api: api as never, fetchSize: () => 1 })
  await results.loadRun('run-1', ['r1'])
  await results.fetchMore('run-1', 'r1')
  const afterDiscovery = results.resultsOfRun('run-1')
  state.checks.dynamicSiblingRegistered = afterDiscovery.map((result) => result.info.resultId).join(',') === 'r1,r2'
  state.checks.firstSiblingStillOpen = results.resultOf('r2')?.info.hasMore === true
  // The same Host event rode on the requested page and on the sibling's page: each result view carries it once.
  state.checks.sharedDiagnosticOnEachView = results.resultOf('r1')?.diagnostics?.length === 1 && results.resultOf('r2')?.diagnostics?.length === 1

  await results.fetchMore('run-1', 'r2')
  const final = results.resultsOfRun('run-1')
  for (const result of final) {
    state.finalRows[result.info.resultId] = result.rows.map((cells) => {
      const cell = cells[0]
      return cell?.kind === 'int64' ? cell.value : '?'
    })
  }
  state.visibleIds = final.map((result) => result.info.resultId)
  state.checks.siblingPagedToEnd = final.find((result) => result.info.resultId === 'r2')?.info.hasMore === false
    && state.finalRows.r2?.join(',') === '10,11'
  for (const result of final) state.diagnosticIds[result.info.resultId] = (result.diagnostics ?? []).map((item) => item.eventId)
  state.checks.noDuplicateDiagnostics = state.diagnosticIds.r1?.join(',') === 'run-1:s0:d0' && state.diagnosticIds.r2?.join(',') === 'run-1:s0:d0'
  state.checks.noFetchStuck = results.isFetching('r1') === false && results.isFetching('r2') === false
  state.checks.expectedCalls = fetchCalls === 2
  state.phase = 'done'
  state.done = true
}

void main().catch((error: unknown) => {
  state.errors.push(String(error instanceof Error ? error.stack ?? error.message : error))
  state.phase = 'failed'
  state.done = true
})
