/**
 * Editor tabs: SQL editors (CodeMirror 6, client/editor) and connection detail tabs (库 / 表 / 会话).
 * Ctrl/Cmd+Enter runs the active SQL tab on Desktop, Alt+Enter on the Web runtime (S0/S6: Enter chords
 * without Alt are reserved there). The editor completes table and column names the connection has shown
 * so far (sqlNamespaceOf over the browse cache), with the dialect of the connection's engine.
 */
import { useMemo, type ReactNode } from 'react'
import { SqlEditor } from '../editor/index.ts'
import { sqlNamespaceOf, useStore } from '../stores/index.ts'
import { tabDatabaseOf } from './Toolbar.tsx'
import { ui, type Translate } from '../views/index.ts'
import { ConnectionDetail } from './ConnectionDetail.tsx'
import { useWorkbench } from './context.tsx'

export function EditorTabs(props: { readonly t: Translate; readonly onRun: () => void }): ReactNode {
  const { t, onRun } = props
  const workbench = useWorkbench()
  const state = useStore(workbench.editor)
  const connections = useStore(workbench.connections)
  const browse = useStore(workbench.browse)
  const active = state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0]
  if (active === undefined) return null
  const connection = connections.items.find((item) => item.id === connections.selectedId)
  const connectionId = connection?.id
  // The namespace follows the browse cache, not every keystroke: it only changes when lists load or drop.
  const namespace = useMemo(() => sqlNamespaceOf(connectionId === undefined ? undefined : browse[connectionId]), [browse, connectionId])

  return (
    <div style={{ ...ui.panel, flex: 1, minHeight: 120 }} data-dc-editor="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: '1px solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        {state.tabs.map((tab) => (
          <div key={tab.id} onMouseDown={() => workbench.editor.setActive(tab.id)}
            style={{ padding: '3px 8px', cursor: 'pointer', fontSize: 12, borderRadius: '6px 6px 0 0', display: 'flex', alignItems: 'center', gap: 6, background: tab.id === active.id ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', color: tab.id === active.id ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)' }}>
            <span data-dc-tab-kind={tab.kind}>{tab.title}</span>
            <span onMouseDown={(e) => e.stopPropagation()} onClick={() => workbench.editor.closeTab(tab.id)} style={{ cursor: 'pointer', opacity: 0.6 }} title={t('editor.closeTab')}>×</span>
          </div>
        ))}
        <button type="button" style={{ ...ui.button, border: 'none', background: 'transparent', padding: '0 6px' }} onClick={() => workbench.editor.addTab()} title={t('editor.newTab')}>+</button>
        <span style={{ ...ui.muted, marginLeft: 'auto', padding: '0 6px' }}>{t('editor.shortcutHint')}</span>
      </div>
      {active.kind === 'connection' ? <ConnectionDetail t={t} connectionId={active.connectionId} /> : (
        <SqlEditor
          value={active.text}
          onChange={(text) => workbench.editor.setText(active.id, text)}
          onRun={onRun}
          placeholder={t('editor.placeholder')}
          engine={connection?.engine ?? 'mysql'}
          namespace={namespace}
          defaultSchema={tabDatabaseOf(active, connection?.id ?? '', connection?.database ?? '') ?? undefined}
        />
      )}
    </div>
  )
}
