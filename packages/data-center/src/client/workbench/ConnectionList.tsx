/** Connection rows: state dot, environment tag, address summary and inline edit / delete, with roving focus and the shared context menu. */
import { useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { ConnectionView, DriverCatalogView } from '../../shared/types.ts'
import type { UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { connectionStateOf } from '../store/connectionsStore.ts'
import { useStoreSelector } from '../store/react.ts'
import { useWorkbench } from './bridge.ts'
import { connectionTarget } from './context-menu.ts'
import { catalogProblemOf as catalogProblemOfConnection, connectionAddress, productLabelOf } from './helpers.ts'
import { EnvTag, errorText } from './ui.tsx'

export type ConnectionState = 'connected' | 'connecting' | 'error' | 'disconnected'

export function stateWord(state: ConnectionState): string {
  return state === 'connected' ? t('已连接') : state === 'connecting' ? t('连接中…') : state === 'error' ? t('连接失败') : t('未连接')
}

/** Case-insensitive match on name, environment, product label, address or id. */
export function matchesConnection(item: ConnectionView, needle: string, drivers: DriverCatalogView): boolean {
  return [item.name, item.environment ?? '', productLabelOf(drivers, item.driverId, item.productId), connectionAddress(item, drivers), item.id].some((text) => text.toLowerCase().includes(needle))
}

export function ConnectionList({ query, cursorId, onCursor, onEdit, onDelete }: {
  readonly query: string
  readonly cursorId: string
  readonly onCursor: (id: string) => void
  readonly onEdit: (connection: ConnectionView) => void
  readonly onDelete: (connection: ConnectionView) => void
}): ReactNode {
  const { stores, contextMenu } = useWorkbench()
  const { connections, editor, catalog } = stores
  const connectionList = useStoreSelector(connections.store, (state) => state.connections)
  const drivers = useStoreSelector(connections.store, (state) => state.drivers)
  const sessions = useStoreSelector(connections.store, (state) => state.sessions)
  const connecting = useStoreSelector(connections.store, (state) => state.connecting)
  const errors = useStoreSelector(connections.store, (state) => state.errors)
  const snapshotErrors = useStoreSelector(catalog.store, (state) => state.snapshotErrors)
  const selectedConnectionId = useStoreSelector(editor.store, (state) => state.selectedConnectionId)
  const listRef = useRef<HTMLDivElement>(null)

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    if (needle === '') return connectionList
    return connectionList.filter((item) => matchesConnection(item, needle, drivers))
  }, [connectionList, query, drivers])
  const rovingId = rows.some((row) => row.id === cursorId) ? cursorId
    : rows.some((row) => row.id === selectedConnectionId) ? selectedConnectionId : rows[0]?.id
  // The dot is the connection's own state (session / dial / dial error). A failed read of the
  // default target is a catalog problem shown as a warning beside the name, never as "连接失败".
  const stateOf = (item: ConnectionView): ConnectionState => connectionStateOf(item, { sessions, connecting, errors })
  const catalogProblemOf = (item: ConnectionView): UiError | undefined => catalogProblemOfConnection(item, { sessions, connecting, errors }, snapshotErrors, drivers)
  const select = (item: ConnectionView): void => { editor.selectConnection(item.id); onCursor(item.id) }

  const rowKeyDown = (event: ReactKeyboardEvent<HTMLElement>, item: ConnectionView, index: number): void => {
    if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return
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
    <div ref={listRef} role="listbox" aria-label={t('连接列表')} data-dc-connection-list="">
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
          <div key={item.id} role="option" aria-selected={selected} aria-label={label} tabIndex={item.id === rovingId ? 0 : -1}
            data-dc-connection={item.id} data-dc-connection-state={status} data-dc-environment={env === '' ? undefined : env}
            title={t('{label} · 双击打开对象浏览', { label })}
            {...trigger}
            onMouseDown={(event) => { if (event.button === 0 || event.button === 2) select(item) }} onDoubleClick={() => editor.openDetail(item.id)}
            onFocus={() => onCursor(item.id)}
            style={{ padding: '6px 10px', cursor: 'pointer', background: selected ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', display: 'flex', alignItems: 'stretch', gap: 6 }}>
            {env !== '' && <EnvTag environment={env} color={item.color} variant="bar" />}
            <span data-dc-connection-dot="" className="dc-dot" title={stateWord(status)} style={{ ...(status === 'connected' ? { background: 'var(--dsw-alias-state-success-primary)' } : status === 'connecting' ? { background: 'var(--dsw-alias-label-tertiary)' } : status === 'error' ? { background: 'var(--dsw-alias-state-error-primary)' } : { border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }), alignSelf: 'flex-start' }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</span>
                <EnvTag environment={env} color={item.color} />
                {missing && <span className="dc-error" title={t('凭据未配置：编辑该连接填写凭据，或显式改用环境变量')}><span className="dc-vh">{t('凭据未配置')}</span>●</span>}
                {catalogProblem !== undefined && <span className="dc-warn" data-dc-connection-catalog-error="" title={t('已连接，但读取该连接的默认目标失败：{message}', { message: errorText(catalogProblem) })}>⚠</span>}
                {item.readOnly && <span className="dc-muted"> · {t('只读')}</span>}
                {!item.driverInstalled && <span className="dc-error" title={t('需安装驱动 {driverId}', { driverId: item.driverId })}> · {t('需安装驱动')}</span>}
              </div>
              <div className="dc-muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{address}</div>
            </div>
            <span style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 1, flex: 'none' }}>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ height: 22, padding: '0 5px' }} title={t('编辑连接「{name}」', { name: item.name })} aria-label={t('编辑连接 {name}', { name: item.name })}
                onMouseDown={(event) => { event.stopPropagation() }} onClick={(event) => { event.stopPropagation(); onEdit(item) }} data-dc-connection-edit="">{t('编辑')}</button>
              <button type="button" className="dc-btn dc-btn-ghost" style={{ height: 22, padding: '0 5px', color: 'var(--dsw-alias-state-error-primary)' }} title={t('删除连接「{name}」', { name: item.name })} aria-label={t('删除连接 {name}', { name: item.name })}
                onMouseDown={(event) => { event.stopPropagation() }} onClick={(event) => { event.stopPropagation(); onDelete(item) }} data-dc-connection-delete="">{t('删除')}</button>
            </span>
          </div>
        )
      })}
    </div>
  )
}
