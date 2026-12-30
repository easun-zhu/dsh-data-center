/**
 * Browser harness for the real left-sidebar ConnectionList: card markup/style, native drag sorting
 * and the Alt+↑/↓ keyboard fallback, backed by the same layout store call used by the workbench.
 */
import * as React from 'react'
import { createRoot } from 'react-dom/client'
import type { ConnectionView, DriverCatalogView } from '../../packages/data-center/src/shared/types.ts'
import { ConnectionList } from '../../packages/data-center/src/client/workbench/ConnectionList.tsx'
import { CONNECTION_ORDER_LAYOUT_KEY } from '../../packages/data-center/src/client/workbench/connection-order.ts'
import { WorkbenchContext, type WorkbenchContextValue } from '../../packages/data-center/src/client/workbench/bridge.ts'
import { createStateStore } from '../../packages/data-center/src/client/store/store.ts'
import css from '../../packages/data-center/src/client/workbench.css'

interface Snapshot {
  done: boolean
  phase: string
  readonly errors: string[]
  readonly checks: Record<string, boolean>
  finalOrder: string[]
  layout: string | undefined
}

const state: Snapshot = { done: false, phase: 'boot', errors: [], checks: {}, finalOrder: [], layout: undefined }
;(window as unknown as { __dcConnectionListE2e: Snapshot }).__dcConnectionListE2e = state
window.addEventListener('error', (event) => { state.errors.push(`error: ${event.message}`) })
window.addEventListener('unhandledrejection', (event) => { state.errors.push(`unhandledrejection: ${String((event as PromiseRejectionEvent).reason)}`) })

const style = document.createElement('style')
style.textContent = css
document.head.appendChild(style)
const tokens = document.documentElement.style
tokens.setProperty('--dsw-radius-md', '8px')
tokens.setProperty('--dsh-hairline-width', '1px')
tokens.setProperty('--dsw-alias-border-l3', 'rgb(210, 214, 222)')
tokens.setProperty('--dsw-alias-border-l4', 'rgb(170, 176, 188)')
tokens.setProperty('--dsw-alias-bg-layer-2', 'rgb(248, 249, 251)')
tokens.setProperty('--dsw-alias-bg-base', 'rgb(255, 255, 255)')
tokens.setProperty('--dsw-alias-interactive-bg-hover', 'rgb(238, 241, 246)')
tokens.setProperty('--dsw-alias-interactive-bg-active', 'rgb(226, 235, 250)')
tokens.setProperty('--dsw-alias-state-business-primary', 'rgb(40, 100, 220)')
tokens.setProperty('--dsw-alias-label-primary', 'rgb(20, 24, 32)')
tokens.setProperty('--dsw-alias-label-secondary', 'rgb(70, 78, 92)')
tokens.setProperty('--dsw-alias-label-tertiary', 'rgb(120, 128, 142)')
tokens.setProperty('--dsh-content-font-size-secondary', '13px')

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const started = performance.now()
  while (!predicate()) {
    if (performance.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await wait(25)
  }
}

const connection = (id: string, name: string, color: ConnectionView['color']): ConnectionView => ({
  id: id as ConnectionView['id'], name, driverId: 'drv', productId: 'prod', options: { host: `${id}.db.local`, port: 5432, database: id },
  secretStatus: [], readOnly: false, environment: color === 'neutral' ? undefined : color.toUpperCase(), color,
  revision: 1, createdAt: 0, updatedAt: 0, driverInstalled: true,
})
const drivers: DriverCatalogView = { apiVersion: 3, packs: [] }
const connections = createStateStore({
  drivers, connections: [connection('alpha', 'Alpha', 'neutral'), connection('beta', 'Beta', 'business'), connection('gamma', 'Gamma', 'success')],
  sessions: {}, connecting: {}, errors: {},
})
const catalog = createStateStore({ snapshotErrors: {} })
const editor = createStateStore({ selectedConnectionId: 'alpha' })
const preferences = createStateStore({ layout: { [CONNECTION_ORDER_LAYOUT_KEY]: JSON.stringify(['gamma', 'alpha']) } as Record<string, string> })

const context = {
  stores: {
    connections: { store: connections },
    catalog: { store: catalog },
    editor: { store: editor, pickConnection: (id: string) => { editor.update((current) => ({ ...current, selectedConnectionId: id })) }, openDetail: () => undefined },
    preferences: {
      store: preferences,
      setLayoutValue: (key: string, value: string) => { preferences.update((current) => ({ ...current, layout: { ...current.layout, [key]: value } })) },
    },
  },
  contextMenu: { getTriggerProps: (_target: unknown, handlers?: Record<string, unknown>) => handlers ?? {} },
} as unknown as WorkbenchContextValue

const cards = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-dc-connection-card]')]
const order = (): string[] => cards().map((card) => card.getAttribute('data-dc-connection') ?? '')
const currentLayout = (): string | undefined => preferences.get().layout[CONNECTION_ORDER_LAYOUT_KEY]

async function main(): Promise<void> {
  document.body.style.margin = '0'
  document.body.style.width = '300px'
  createRoot(document.getElementById('root')!).render(React.createElement(
    WorkbenchContext.Provider, { value: context },
    React.createElement('div', { style: { display: 'flex', flexDirection: 'column', height: 420, width: 300 } }, React.createElement(ConnectionList, { query: '', cursorId: 'alpha', onCursor: () => undefined })),
  ))
  await waitFor(() => order().join(',') === 'gamma,alpha,beta', 5000, 'saved card order')
  const first = cards()[0]!
  const computed = getComputedStyle(first)
  state.checks.cardsRendered = cards().length === 3
    && cards().every((card) => card.getAttribute('role') === 'option' && card.getAttribute('draggable') === 'true')
    && cards().every((card) => card.querySelector('.dc-connection-grip') !== null)
  state.checks.cardStyle = first.classList.contains('dc-connection-card')
    && computed.display === 'flex'
    && computed.borderRadius === '8px'
    && computed.borderTopStyle === 'solid'
    && computed.backgroundColor !== 'rgba(0, 0, 0, 0)'
  state.checks.environmentAccent = first.querySelector('.dc-connection-card > .dc-env-bar') !== null

  // Native drag: Gamma is first and dropped on the lower half of Beta, so it lands after Beta.
  const gamma = document.querySelector<HTMLElement>('[data-dc-connection="gamma"]')!
  const beta = document.querySelector<HTMLElement>('[data-dc-connection="beta"]')!
  const dataTransfer = new DataTransfer()
  gamma.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer }))
  await wait(20)
  state.checks.dragStateVisible = gamma.getAttribute('data-dc-connection-dragging') !== null
  const rect = beta.getBoundingClientRect()
  beta.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer, clientX: rect.left + 20, clientY: rect.top + rect.height * 0.8 }))
  beta.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer, clientX: rect.left + 20, clientY: rect.top + rect.height * 0.8 }))
  gamma.dispatchEvent(new DragEvent('dragend', { bubbles: true, cancelable: true, dataTransfer }))
  await waitFor(() => order().join(',') === 'alpha,beta,gamma', 5000, 'drag reorder')
  state.checks.dragMoved = order().join(',') === 'alpha,beta,gamma'
  state.checks.dragLayoutPersisted = currentLayout() === JSON.stringify(['alpha', 'beta', 'gamma'])
  state.checks.dragStateCleared = cards().every((card) => card.getAttribute('data-dc-connection-dragging') === null)

  // Keyboard: Alt+ArrowUp moves Gamma one slot above Beta.
  const movedGamma = document.querySelector<HTMLElement>('[data-dc-connection="gamma"]')!
  movedGamma.focus()
  movedGamma.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }))
  await waitFor(() => order().join(',') === 'alpha,gamma,beta', 5000, 'keyboard reorder')
  state.checks.keyboardMoved = order().join(',') === 'alpha,gamma,beta'
  state.checks.keyboardLayoutPersisted = currentLayout() === JSON.stringify(['alpha', 'gamma', 'beta'])
  state.checks.keyboardFocusKept = document.activeElement?.getAttribute('data-dc-connection') === 'gamma'
  state.checks.selectedCard = document.querySelector('[data-dc-connection="alpha"]')?.classList.contains('dc-connection-card-selected') === true

  state.finalOrder = order()
  state.layout = currentLayout()
  state.phase = 'done'
  state.done = true
}

main().catch((cause: unknown) => {
  state.errors.push(`harness: ${cause instanceof Error ? cause.stack ?? cause.message : String(cause)}`)
  state.phase = 'failed'
  state.done = true
})
