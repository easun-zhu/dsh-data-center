/**
 * Browser harness for the real SQL Toolbar and a real editor store. It verifies that the connection
 * dropdown inside the SQL editor rebinds the active tab (and its picker/AI selection) to the chosen
 * connection, while selecting a card through the sidebar keeps the earlier "switch only when that
 * connection already has a SQL tab" behaviour.
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { ConnectionView, TargetScope, TargetSnapshot } from '../../packages/data-center/src/shared/types.ts'
import { Toolbar } from '../../packages/data-center/src/client/workbench/Toolbar.tsx'
import { WorkbenchContext, type WorkbenchContextValue } from '../../packages/data-center/src/client/workbench/bridge.ts'
import { targetKey } from '../../packages/data-center/src/client/workbench/helpers.ts'
import { createEditorStore } from '../../packages/data-center/src/client/store/editorStore.ts'
import { createStateStore } from '../../packages/data-center/src/client/store/store.ts'
import css from '../../packages/data-center/src/client/workbench.css'

interface RebindHarnessState {
  done: boolean
  phase: string
  errors: string[]
  checks: Record<string, boolean>
  connected: { readonly id: string; readonly revision?: number }[]
  notices: string[]
  targets: string[]
}

const state: RebindHarnessState = { done: false, phase: 'boot', errors: [], checks: {}, connected: [], notices: [], targets: [] }
;(window as unknown as { __dcConnectionRebindE2e: RebindHarnessState }).__dcConnectionRebindE2e = state
window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })

const style = document.createElement('style')
style.textContent = css
document.head.appendChild(style)

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const startedAt = performance.now()
  while (!predicate()) {
    if (performance.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await wait(20)
  }
}

const connection = (id: string, name: string, revision: number): ConnectionView => ({
  id: id as ConnectionView['id'], name, driverId: 'drv', productId: 'prod', options: {}, secretStatus: [], readOnly: false, color: 'neutral',
  revision, createdAt: 0, updatedAt: 0, driverInstalled: true,
})
const alpha = connection('alpha', 'Alpha DB', 1)
const beta = connection('beta', 'Beta DB', 3)
const live = [alpha, beta]
const drivers = { apiVersion: 3 as const, packs: [] }
const targetOf = (item: ConnectionView) => ({ connectionId: item.id, expectedRevision: item.revision })
const snapshotOf = (item: ConnectionView): TargetSnapshot => {
  const scope: TargetScope = {
    connectionId: item.id, connectionRevision: item.revision, driverId: item.driverId, productId: item.productId,
    driverVersion: '1', namespace: [], access: 'read-write',
  }
  return {
    scope, generationId: `g-${item.id}`, connectionName: item.name, catalogEpoch: 1,
    capabilities: {
      driverId: item.driverId, productId: item.productId, productLabel: { zh: item.name }, driverVersion: '1', serverVersion: '1', versionSupported: true,
      facts: { readOnlyEnforcement: 'server', stringEscapes: 'standard' },
      features: { 'query.execute': { state: 'supported' }, 'catalog.browse': { state: 'supported' } }, probedAt: 0,
    } as unknown as TargetSnapshot['capabilities'],
  }
}
const snapshots = { [targetKey(targetOf(alpha))]: snapshotOf(alpha), [targetKey(targetOf(beta))]: snapshotOf(beta) }
const connectionStore = createStateStore({
  connections: live, drivers,
  sessions: {
    alpha: { connectionId: 'alpha', state: 'connected', generationId: 'g-alpha', connectedAt: 0, lastUsedAt: 0, expiresAt: 0, busy: false },
    beta: { connectionId: 'beta', state: 'connected', generationId: 'g-beta', connectedAt: 0, lastUsedAt: 0, expiresAt: 0, busy: false },
  },
  connecting: {}, errors: {},
})
const catalogStore = createStateStore({ snapshots, snapshotErrors: {}, snapshotLoading: {}, entries: {} })
const preferencesStore = createStateStore({ layout: {}, layoutReady: true, prefs: undefined })
const transactionsStore = createStateStore({ transactions: [], manualTabs: {}, beginOptions: {} })
const runsStore = createStateStore({ runs: {}, busy: {}, busySince: {}, errors: {}, plans: {}, historyTick: 0, stopOnError: true })
const editor = createEditorStore({
  drivers: () => drivers, connections: () => live,
  connect: (id, revision) => { state.connected.push({ id, ...(revision === undefined ? {} : { revision }) }); return Promise.resolve(true) },
  ui: { notify: (message) => { state.notices.push(message) }, dismissNotice: () => undefined, setOverlay: () => undefined },
  persist: () => undefined,
})
editor.createTab(alpha)
state.connected.length = 0

const context = {
  stores: {
    connections: { store: connectionStore },
    editor,
    preferences: { store: preferencesStore, setLayoutValue: () => undefined },
    catalog: {
      store: catalogStore,
      snapshotOf: (target: { connectionId: string } | undefined) => target === undefined ? undefined : snapshots[targetKey(target as never)],
      ensureSnapshot: async (target: { connectionId: string }) => snapshots[targetKey(target as never)],
      namespaces: async () => [],
      invalidate: () => undefined,
    },
    runs: {
      store: runsStore, execute: async () => undefined, cancel: async () => undefined, explain: async () => undefined,
      setStopOnError: () => undefined,
    },
    transactions: {
      store: transactionsStore, toggleManual: () => undefined, commit: async () => true, rollback: async () => true,
      savepoint: async () => true, rollbackTo: async () => true, setBeginOptions: () => undefined,
    },
    ui: { notify: (message: string) => { state.notices.push(message) }, notifyError: () => undefined, confirm: async () => true },
  },
  ai: { sendToAi: () => undefined },
} as unknown as WorkbenchContextValue

const picker = (): HTMLSelectElement => {
  const element = document.querySelector<HTMLSelectElement>('[data-dc-connection-pick]')
  if (element === null) throw new Error('connection picker was not rendered')
  return element
}
const choose = (id: string): void => {
  const element = picker()
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(element, id)
  element.dispatchEvent(new Event('change', { bubbles: true }))
}
const recordTargets = (): void => {
  state.targets.push(...editor.store.get().tabs.map((tab) => `${tab.id}:${tab.targetRef?.connectionId ?? 'none'}@${tab.targetRef?.expectedRevision ?? 'none'}`))
}

async function main(): Promise<void> {
  document.body.style.margin = '0'
  createRoot(document.getElementById('root')!).render(
    React.createElement(WorkbenchContext.Provider, { value: context },
      React.createElement('div', { style: { width: 1100 } }, React.createElement(Toolbar))),
  )
  await waitFor(() => document.querySelector<HTMLSelectElement>('[data-dc-connection-pick]')?.value === 'alpha', 5_000, 'initial picker')

  choose('beta')
  await waitFor(() => editor.store.get().tabs[0]?.targetRef?.connectionId === 'beta', 5_000, 'automatic SQL-tab rebind')
  state.checks.autoRebind = editor.store.get().tabs[0]?.targetRef?.connectionId === 'beta'
    && editor.store.get().tabs[0]?.targetRef?.expectedRevision === 3
    && editor.store.get().tabs.length === 1
  state.checks.pickerSynced = picker().value === 'beta' && editor.store.get().selectedConnectionId === 'beta'
  state.checks.noStalePrompt = document.querySelector('[data-dc-rebind]') === null && !(document.querySelector('[data-dc-toolbar-row="target"]')?.textContent ?? '').includes('标签仍绑定：')
  state.checks.connectedRevision = state.connected.some((call) => call.id === 'beta' && call.revision === 3)
  state.checks.notice = state.notices.includes('标签已重绑到「Beta DB」rev 3。')
  recordTargets()

  // The sidebar card action keeps its prior contract: with no Alpha SQL tab open it only selects
  // Alpha for new tabs, leaving this Beta-bound tab untouched and showing the explicit rebind prompt.
  editor.pickConnection('alpha')
  await waitFor(() => picker().value === 'alpha', 5_000, 'sidebar-only selection')
  state.checks.sidebarLeavesTabBound = editor.store.get().tabs[0]?.targetRef?.connectionId === 'beta'
    && editor.store.get().selectedConnectionId === 'alpha'
  state.checks.sidebarShowsPrompt = document.querySelector('[data-dc-rebind]') !== null
    && (document.querySelector('[data-dc-toolbar-row="target"]')?.textContent ?? '').includes('标签仍绑定：Beta DB')
  recordTargets()

  choose('beta')
  await waitFor(() => editor.store.get().selectedConnectionId === 'beta' && document.querySelector('[data-dc-rebind]') === null, 5_000, 'dropdown rebind from sidebar mismatch')
  state.checks.dropdownResolvesPrompt = editor.store.get().tabs[0]?.targetRef?.connectionId === 'beta'
    && picker().value === 'beta' && document.querySelector('[data-dc-rebind]') === null
  recordTargets()
  state.phase = 'done'
  state.done = true
}

void main().catch((error: unknown) => {
  state.errors.push(String(error instanceof Error ? error.stack ?? error.message : error))
  state.phase = 'failed'
  state.done = true
})
