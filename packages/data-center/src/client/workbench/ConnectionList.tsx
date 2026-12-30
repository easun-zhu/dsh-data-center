/** Connection cards: state dot, environment tag and address summary, with roving focus, drag sorting and the shared context menu. */
import { useMemo, useRef, useState, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { ConnectionView, DriverCatalogView } from '../../shared/types.ts'
import type { UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { connectionStateOf } from '../store/connectionsStore.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import {
  CONNECTION_ORDER_LAYOUT_KEY, moveConnectionByOffset, moveConnectionOrder, orderConnections, serializeConnectionOrder,
} from './connection-order.ts'
import { connectionTarget } from './context-menu.ts'
import { catalogProblemOf as catalogProblemOfConnection, connectionAddress, productIconOf, productLabelOf } from './helpers.ts'
import { ProductIcon } from './icons.tsx'
import { cx, EnvTag, errorText } from './ui.tsx'

export type ConnectionState = 'connected' | 'connecting' | 'error' | 'disconnected'

export function stateWord(state: ConnectionState): string {
  return state === 'connected' ? t('已连接') : state === 'connecting' ? t('连接中…') : state === 'error' ? t('连接失败') : t('未连接')
}

/** Case-insensitive match on name, environment, product label, address or id. */
export function matchesConnection(item: ConnectionView, needle: string, drivers: DriverCatalogView): boolean {
  return [item.name, item.environment ?? '', productLabelOf(drivers, item.driverId, item.productId), connectionAddress(item, drivers), item.id].some((text) => text.toLowerCase().includes(needle))
}

export function ConnectionList({ query, cursorId, onCursor }: {
  readonly query: string
  readonly cursorId: string
  readonly onCursor: (id: string) => void
}): ReactNode {
  const { stores, contextMenu } = useWorkbench()
  const { connections, editor, catalog, preferences } = stores
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const drivers = useStoreSelector(connections.store, (state) => state.drivers)
  const sessions = useStoreSelector(connections.store, (state) => state.sessions)
  const connecting = useStoreSelector(connections.store, (state) => state.connecting)
  const errors = useStoreSelector(connections.store, (state) => state.errors)
  const snapshotErrors = useStoreSelector(catalog.store, (state) => state.snapshotErrors)
  const selectedConnectionId = useStoreSelector(editor.store, (state) => state.selectedConnectionId)
  const savedOrder = useStoreSelector(preferences.store, (state) => state.layout[CONNECTION_ORDER_LAYOUT_KEY])
  const listRef = useRef<HTMLDivElement>(null)
  const draggingIdRef = useRef<string | undefined>(undefined)
  const [draggingId, setDraggingId] = useState<string | undefined>(undefined)

  const orderedConnections = useMemo(() => orderConnections(connectionList, savedOrder), [connectionList, savedOrder])
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return orderedConnections
    return orderedConnections.filter((item) => matchesConnection(item, needle, drivers))
  }, [orderedConnections, query, drivers])
  const rovingId = rows.some((row) => row.id === cursorId) ? cursorId
    : rows.some((row) => row.id === selectedConnectionId) ? selectedConnectionId : rows[0]?.id
  // The dot is the connection's own state (session / dial / dial error). A failed read of the
  // default target is a catalog problem shown as a warning beside the name, never as "连接失败".
  const stateOf = (item: ConnectionView): ConnectionState => connectionStateOf(item, { sessions, connecting, errors })
  const catalogProblemOf = (item: ConnectionView): UiError | undefined => catalogProblemOfConnection(item, { sessions, connecting, errors }, snapshotErrors, drivers)
  // Click, keyboard and right-click pick the row (new tabs inherit it) and resume that connection's
  // existing SQL tab, if any. The dial waits for an explicit action — the menu's "连接", opening the
  // object browser, or running SQL.
  const select = (item: ConnectionView): void => { editor.pickConnection(item.id); onCursor(item.id) }
  const latestIds = (): readonly string[] => orderConnections(connectionList, preferences.store.get().layout[CONNECTION_ORDER_LAYOUT_KEY]).map((item) => item.id)
  const saveOrder = (ids: readonly string[]): void => { preferences.setLayoutValue(CONNECTION_ORDER_LAYOUT_KEY, serializeConnectionOrder(ids)) }

  const startDrag = (event: ReactDragEvent<HTMLDivElement>, item: ConnectionView): void => {
    draggingIdRef.current = item.id
    setDraggingId(item.id)
    if (event.dataTransfer !== null) {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData('text/plain', item.id)
    }
  }
  const dragOver = (event: ReactDragEvent<HTMLDivElement>, item: ConnectionView): void => {
    const draggedId = draggingIdRef.current
    if (draggedId === undefined || draggedId === item.id) return
    event.preventDefault()
    if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
    const rect = event.currentTarget.getBoundingClientRect()
    const after = event.clientY > rect.top + rect.height / 2
    const ids = latestIds()
    const next = moveConnectionOrder(ids, draggedId, item.id, after)
    if (next !== ids) saveOrder(next)
  }
  const finishDrag = (): void => {
    draggingIdRef.current = undefined
    setDraggingId(undefined)
  }

  const rowKeyDown = (event: ReactKeyboardEvent<HTMLElement>, item: ConnectionView, index: number): void => {
    if (event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return
    if (event.altKey) {
      if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
      event.preventDefault()
      const direction: -1 | 1 = event.key === 'ArrowDown' ? 1 : -1
      const ids = latestIds()
      let next: readonly string[]
      if (query.trim() === '') {
        next = moveConnectionByOffset(ids, item.id, direction)
      } else {
        const visibleIndex = rows.findIndex((row) => row.id === item.id)
        const target = rows[visibleIndex + direction]
        if (target === undefined) return
        next = moveConnectionOrder(ids, item.id, target.id, direction > 0)
      }
      if (next !== ids) saveOrder(next)
      onCursor(item.id)
      return
    }
    if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); select(item); return }
    const nextIndex = event.key === 'ArrowDown' ? (index + 1) % rows.length
      : event.key === 'ArrowUp' ? (index - 1 + rows.length) % rows.length
      : event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1 : undefined
    if (nextIndex === undefined || rows.length === 0) return
    event.preventDefault()
    const next = rows[nextIndex]!
    onCursor(next.id)
    listRef.current?.querySelectorAll<HTMLElement>('[role="option"]').item(nextIndex)?.focus()
  }

  return (
    <div ref={listRef} role="listbox" aria-label={t('连接列表')} className="dc-connection-list" data-dc-connection-list="">
      {rows.map((item, index) => {
        const status = stateOf(item); const selected = item.id === selectedConnectionId
        const catalogProblem = catalogProblemOf(item)
        const missing = item.secretStatus.some((statusEntry) => !statusEntry.configured)
        const env = item.environment ?? ''
        const address = connectionAddress(item, drivers)
        const label = `${item.name} · ${address} · ${stateWord(status)}${catalogProblem === undefined ? '' : ` · ${t('目标读取失败：{message}', { message: errorText(catalogProblem) })}`}${env === '' ? '' : ` · ${env}`}`
        const trigger = contextMenu.getTriggerProps(connectionTarget(item.id, item.name), {
          onContextMenu: () => select(item),
          onKeyDown: (event) => rowKeyDown(event, item, index),
        })
        return (
          <div key={item.id} role="option" aria-selected={selected} aria-label={label} tabIndex={item.id === rovingId ? 0 : -1} draggable
            className={cx('dc-connection-card', selected && 'dc-connection-card-selected', draggingId === item.id && 'dc-connection-card-dragging')}
            aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
            data-dc-connection-card="" data-dc-connection-index={index} data-dc-connection-dragging={draggingId === item.id ? '' : undefined}
            data-dc-connection={item.id} data-dc-connection-state={status} data-dc-environment={env === '' ? undefined : env}
            title={t('{label} · 双击打开对象浏览', { label })}
            {...trigger}
            onDragStart={(event) => startDrag(event, item)} onDragOver={(event) => dragOver(event, item)}
            onDrop={(event) => { event.preventDefault(); finishDrag() }} onDragEnd={finishDrag}
            onMouseDown={(event) => { if (event.button === 0 || event.button === 2) select(item) }} onDoubleClick={() => editor.openDetail(item.id)}
            onFocus={() => onCursor(item.id)}>
            {env !== '' && <EnvTag environment={env} color={item.color} variant="bar" />}
            <span data-dc-connection-dot="" className="dc-dot" title={stateWord(status)} style={status === 'connected' ? { background: 'var(--dsw-alias-state-success-primary)' } : status === 'connecting' ? { background: 'var(--dsw-alias-label-tertiary)' } : status === 'error' ? { background: 'var(--dsw-alias-state-error-primary)' } : { border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: 4 }}>
                <ProductIcon svg={productIconOf(drivers, item.driverId, item.productId)} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</span>
                <EnvTag environment={env} color={item.color} />
                {missing && <span className="dc-error" title={t('凭据未配置：编辑该连接填写凭据，或显式改用环境变量')}><span className="dc-vh">{t('凭据未配置')}</span>●</span>}
                {catalogProblem !== undefined && <span className="dc-warn" data-dc-connection-catalog-error="" title={t('已连接，但读取该连接的默认目标失败：{message}', { message: errorText(catalogProblem) })}>⚠</span>}
                {item.readOnly && <span className="dc-muted"> · {t('只读')}</span>}
                {!item.driverInstalled && <span className="dc-error" title={t('需安装驱动 {driverId}', { driverId: item.driverId })}> · {t('需安装驱动')}</span>}
              </div>
              <div className="dc-muted dc-connection-address">{address}</div>
            </div>
            <span className="dc-connection-grip" aria-hidden="true" title={t('拖动调整连接顺序；也可按 Alt+↑ / ↓')}>⠿</span>
          </div>
        )
      })}
    </div>
  )
}
