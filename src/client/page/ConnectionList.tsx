/**
 * The connection list as a list box (M4 round 9, D34): `role="listbox"` over `role="option"` rows with a
 * roving tab stop — ↑ / ↓ / Home / End move focus (wrapping, the way DSH's lists do), Enter picks and
 * connects the focused row (the M3 round 12 rule: choosing is connecting), Space only selects, the Menu
 * key and Shift+F10 open the row's context menu by dispatching a `contextmenu` event at the row (so the
 * service's bindings and the fallback both work), and double-click opens the connection's detail tab.
 * Each row's accessible name is "name · address · state", so a screen reader hears what the dot and the
 * second line say. Presentational: the panel owns the stores and passes callbacks, which is also what
 * makes the keyboard behaviour testable in isolation.
 */
import { useRef, type HTMLAttributes, type KeyboardEvent, type ReactNode } from 'react'
import { connectionTarget as targetText, type BrowseState, type ConnectionView } from '../../shared/index.ts'
import { EnvTag, envClass, isPlainKey, rovingIndex, type Translate } from '../views/index.ts'
import { connectionTarget, type ConnectionMenuTarget } from './contextMenu.ts'

export interface ConnectionListProps {
  readonly t: Translate
  readonly items: readonly ConnectionView[]
  readonly selectedId: string | null
  /** The row the search box's cursor rests on (highlighted like a selection while searching). */
  readonly cursorId: string | null
  readonly browse: Readonly<Record<string, BrowseState>>
  /** The context-menu trigger props for a row (the service's bindings or the fallback). */
  readonly triggerProps: (target: ConnectionMenuTarget) => HTMLAttributes<HTMLElement>
  /** Choose and connect (a click, Enter). */
  readonly onActivate: (id: string) => void
  /** Choose without connecting (a right-click, Space). */
  readonly onSelect: (id: string) => void
  /** Open the connection's detail tab (double-click). */
  readonly onOpen: (id: string) => void
}

function stateLabel(t: Translate, status: BrowseState['state']): string {
  return t(`connections.state.${status}`)
}

export function ConnectionList(props: ConnectionListProps): ReactNode {
  const { t, items, selectedId, cursorId, browse, triggerProps, onActivate, onSelect, onOpen } = props
  const list = useRef<HTMLDivElement>(null)

  const keydown = (event: KeyboardEvent<HTMLElement>, item: ConnectionView): void => {
    if (!isPlainKey(event)) return
    if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
      // Open the row's menu where the row is: a synthetic contextmenu at its left edge.
      event.preventDefault()
      const rect = event.currentTarget.getBoundingClientRect()
      event.currentTarget.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 12, clientY: rect.top + rect.height / 2 }))
      return
    }
    if (event.key === 'Enter') { event.preventDefault(); onActivate(item.id); return }
    if (event.key === ' ') { event.preventDefault(); onSelect(item.id); return }
    const options = [...event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="option"]') ?? []]
    const next = rovingIndex(event.key, options.indexOf(event.currentTarget), options.length, { axis: 'vertical', loop: true })
    if (next === null) return
    event.preventDefault()
    options[next]?.focus()
  }

  return (
    <div ref={list} role="listbox" aria-label={t('connections.listLabel')} data-dc-connection-list="">
      {items.map((item) => {
        const status = browse[item.id]?.state ?? 'disconnected'
        const selected = item.id === selectedId
        const active = selected || item.id === cursorId
        const label = `${item.name} · ${targetText(item)} · ${stateLabel(t, status)}${item.environment === '' ? '' : ` · ${item.environment}`}`
        return (
          <div key={item.id} role="option" aria-selected={selected} aria-label={label} tabIndex={active || (selectedId === null && cursorId === null && items[0]?.id === item.id) ? 0 : -1}
            data-dc-connection={item.id} data-dc-connection-state={status} data-dc-environment={item.environment === '' ? undefined : item.environment}
            title={`${label} · ${t('connections.list.openHint')}`}
            {...triggerProps(connectionTarget(item.id, item.name))}
            onKeyDown={(event) => { keydown(event, item) }}
            onMouseDown={(e) => { void (e.button === 0 ? onActivate(item.id) : onSelect(item.id)) }} onDoubleClick={() => { onOpen(item.id) }}
            style={{ padding: '6px 10px', cursor: 'pointer', background: active ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', display: 'flex', alignItems: 'stretch', gap: 6 }}>
            {item.environment !== '' && <span className={envClass(item.color, 'bar')} data-dc-env-bar="" aria-hidden="true" />}
            <span data-dc-connection-dot="" className="dc-dot" style={{ ...dotStyle(status), alignSelf: 'flex-start' }} />
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'flex', alignItems: 'center', gap: 4 }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{item.name}</span>
                <EnvTag environment={item.environment} color={item.color} />
                {item.auth.kind === 'env' && !item.credentialConfigured && <span className="dc-error" title={t('connections.credentialMissing')}><span className="dc-vh">{t('connections.credentialMissing')}</span>●</span>}
                {item.readOnly ? <span className="dc-muted"> · {t('connections.readOnlyShort')}</span> : ''}
              </div>
              <div className="dc-muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {targetText(item)}{status === 'connected' ? ` · ${browse[item.id]?.info?.version ?? ''}` : ''}
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

function dotStyle(status: string): { readonly background?: string; readonly border?: string } {
  switch (status) {
    case 'connected': return { background: 'var(--dsw-alias-state-success-primary)' }
    case 'connecting': return { background: 'var(--dsw-alias-label-tertiary)' }
    case 'error': return { background: 'var(--dsw-alias-state-error-primary)' }
    default: return { border: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }
  }
}
