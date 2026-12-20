/**
 * Editor tabs: SQL editors (CodeMirror 6, client/editor) and connection detail tabs (库 / 表 / 会话 / 过程).
 * Ctrl/Cmd+Enter runs the active SQL tab on Desktop, Alt+Enter on the Web runtime (S0/S6: Enter chords
 * without Alt are reserved there). The editor completes table and column names the connection has shown
 * so far (sqlNamespaceOf over the browse cache), with the dialect of the connection's engine.
 * Closing a SQL tab that holds a transaction (M3) asks 提交 / 回滚 first; the lease never outlives its tab.
 * The strip may be empty (M3 round 11): no tab is opened on its own, and the empty editor offers a new one.
 */
import { useMemo, useState, type ReactNode } from 'react'
import type { ErrorInfo } from '../../shared/index.ts'
import { SqlEditor } from '../editor/index.ts'
import { errorText, sqlNamespaceOf, useStore, type SqlTab } from '../stores/index.ts'
import { tabDatabaseOf } from './Toolbar.tsx'
import { ui, type Translate } from '../views/index.ts'
import { ConnectionDetail } from './ConnectionDetail.tsx'
import { Modal } from './Modal.tsx'
import { useWorkbench } from './context.tsx'

export function EditorTabs(props: { readonly t: Translate; readonly onRun: () => void }): ReactNode {
  const { t, onRun } = props
  const workbench = useWorkbench()
  const state = useStore(workbench.editor)
  const connections = useStore(workbench.connections)
  const browse = useStore(workbench.browse)
  const transactions = useStore(workbench.transactions)
  /** The SQL tab about to close while it holds a transaction: the dialog asks what to do with it. */
  const [closing, setClosing] = useState<SqlTab | null>(null)
  const [closingBusy, setClosingBusy] = useState(false)
  const active = state.tabs.find((tab) => tab.id === state.activeId) ?? state.tabs[0]
  const connection = connections.items.find((item) => item.id === connections.selectedId)
  const connectionId = connection?.id
  // The namespace follows the browse cache, not every keystroke: it only changes when lists load or drop.
  const namespace = useMemo(() => sqlNamespaceOf(connectionId === undefined ? undefined : browse[connectionId]), [browse, connectionId])
  const held = closing === null ? undefined : transactions.byTab[closing.id]
  const close = (tabId: string): void => {
    if (transactions.byTab[tabId] !== undefined) {
      const tab = state.tabs.find((candidate) => candidate.id === tabId)
      if (tab?.kind === 'sql') { setClosing(tab); return }
    }
    void workbench.closeTab(tabId)
  }
  const finishClose = async (tab: SqlTab, action: 'commit' | 'rollback'): Promise<void> => {
    setClosingBusy(true)
    try {
      if (action === 'commit') {
        await workbench.transactions.commit(tab.id)
        // A failed commit keeps the dialog open; the reason is in the status bar.
        if (workbench.transactions.of(tab.id) !== undefined) return
      }
      await workbench.closeTab(tab.id)
      setClosing(null)
    } finally {
      setClosingBusy(false)
    }
  }
  return (
    <div style={{ ...ui.panel, flex: 1, minHeight: 120 }} data-dc-editor="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: '1px solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        {state.tabs.map((tab) => (
          <div key={tab.id} onMouseDown={() => workbench.editor.setActive(tab.id)}
            style={{ padding: '3px 8px', cursor: 'pointer', fontSize: 12, borderRadius: '6px 6px 0 0', display: 'flex', alignItems: 'center', gap: 6, background: tab.id === active?.id ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', color: tab.id === active?.id ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)' }}>
            <span data-dc-tab-kind={tab.kind}>{tab.title}</span>
            {tab.kind === 'sql' && transactions.byTab[tab.id] !== undefined && <span title={t('tx.status.active', { n: transactions.byTab[tab.id]!.statements })} data-dc-tab-tx="active" style={{ fontSize: 10, color: 'var(--dsw-alias-state-business-primary)' }}>●</span>}
            <span onMouseDown={(e) => e.stopPropagation()} onClick={() => close(tab.id)} style={{ cursor: 'pointer', opacity: 0.6 }} title={t('editor.closeTab')}>×</span>
          </div>
        ))}
        <button type="button" style={{ ...ui.button, border: 'none', background: 'transparent', padding: '0 6px' }} onClick={() => workbench.editor.addTab()} title={t('editor.newTab')}>+</button>
        <span style={{ ...ui.muted, marginLeft: 'auto', padding: '0 6px' }}>{t('editor.shortcutHint')}</span>
      </div>
      {active === undefined ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }} data-dc-editor-empty="">
          <span style={ui.muted}>{t('editor.empty')}</span>
          <button type="button" style={ui.button} onClick={() => workbench.editor.addTab()} data-dc-editor-new="">{t('editor.newSql')}</button>
        </div>
      ) : active.kind === 'connection' ? <ConnectionDetail t={t} connectionId={active.connectionId} /> : (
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
      {closing !== null && (
        <CloseTabDialog t={t} tab={closing} statements={held?.statements ?? 0} error={transactions.error} busy={closingBusy}
          onCancel={() => setClosing(null)} onPick={(action) => { void finishClose(closing, action) }} />
      )}
    </div>
  )
}

/** 提交 / 回滚 / 取消 for a SQL tab that is closing while it holds a transaction (M3). */
function CloseTabDialog(props: {
  readonly t: Translate
  readonly tab: SqlTab
  readonly statements: number
  readonly error: ErrorInfo | null
  readonly busy: boolean
  readonly onCancel: () => void
  readonly onPick: (action: 'commit' | 'rollback') => void
}): ReactNode {
  const { t, tab } = props
  return (
    <Modal title={t('tx.closeTitle', { title: tab.title })} onClose={() => { if (!props.busy) props.onCancel() }}>
      <div style={{ lineHeight: 1.6 }} data-dc-tx-close-body="">{t('tx.closeBody', { n: props.statements })}</div>
      {props.error !== null && <div style={ui.error}>{errorText(props.error)}</div>}
      <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
        <button type="button" style={ui.button} onClick={props.onCancel} disabled={props.busy} data-dc-tx-close-cancel="">{t('tx.closeCancel')}</button>
        <button type="button" style={ui.button} onClick={() => props.onPick('rollback')} disabled={props.busy} data-dc-tx-close-rollback="">{t('tx.closeRollback')}</button>
        <button type="button" style={ui.buttonPrimary} onClick={() => props.onPick('commit')} disabled={props.busy} data-dc-tx-close-commit="">{t('tx.closeCommit')}</button>
      </div>
    </Modal>
  )
}
