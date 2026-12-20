/**
 * Editor tabs: SQL editors (CodeMirror 6, client/editor) and connection detail tabs (库 / 表 / 会话 / 过程).
 * Ctrl/Cmd+Enter runs the current statement of the active SQL tab (the selection, else the one at the
 * caret, highlighted in the editor; M4 round 1), Alt+Enter on the Web runtime (S0/S6: Enter chords without
 * Alt are reserved there). The toolbar's 「执行全部」 runs the whole tab. The editor completes table and column names the connection has shown
 * so far (sqlNamespaceOf over the browse cache), with the dialect of the connection's engine.
 * Closing a SQL tab that holds a transaction (M3) asks 提交 / 回滚 first; the lease never outlives its tab.
 * The strip may be empty (M3 round 11): no tab is opened on its own, and the empty editor offers a new one.
 */
import { useMemo, useState, type ReactNode } from 'react'
import type { ErrorInfo } from '../../shared/index.ts'
import { SqlEditor, type EditorHandle } from '../editor/index.ts'
import { errorText, sqlNamespaceOf, useStore, type SqlTab } from '../stores/index.ts'
import { tabDatabaseOf } from './Toolbar.tsx'
import { Modal, TabList, tabPanelProps, ui, type Translate } from '../views/index.ts'
import { ConnectionDetail } from './ConnectionDetail.tsx'
import { useWorkbench } from './context.tsx'

export function EditorTabs(props: { readonly t: Translate; readonly onRun: () => void; readonly onHandle: (handle: EditorHandle | null) => void }): ReactNode {
  const { t, onRun, onHandle } = props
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
  // The current-statement highlight splits the way the Host will, so it needs the connection's escape semantics.
  const stringEscapes = connectionId === undefined ? undefined : connections.browse[connectionId]?.info?.stringEscapes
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
    <div className="dc-panel" style={{ flex: 1, minHeight: 120 }} data-dc-editor="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <TabList
          label={t('editor.tabsLabel')}
          activeId={active?.id}
          onSelect={(id) => workbench.editor.setActive(id)}
          onClose={close}
          style={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}
          tabs={state.tabs.map((tab) => ({
            id: tab.id,
            label: <span data-dc-tab-kind={tab.kind}>{tab.title}</span>,
            closeLabel: t('editor.closeTabNamed', { title: tab.title }),
            extra: { 'data-dc-tab-id': tab.id },
            badge: tab.kind === 'sql' && transactions.byTab[tab.id] !== undefined
              ? <span title={t('tx.status.active', { n: transactions.byTab[tab.id]!.statements })} data-dc-tab-tx="active" style={{ fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 3px)', color: 'var(--dsw-alias-state-business-primary)' }}><span className="dc-vh">{t('tx.status.active', { n: transactions.byTab[tab.id]!.statements })}</span>●</span>
              : undefined,
          }))}
        />
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => workbench.editor.addTab()} title={t('editor.newTab')} aria-label={t('editor.newTab')} data-dc-editor-add="">+</button>
        <span className="dc-muted" style={{ marginLeft: 'auto', padding: '0 6px' }}>{t('editor.shortcutHint')}</span>
      </div>
      {active === undefined ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }} data-dc-editor-empty="">
          <span className="dc-muted">{t('editor.empty')}</span>
          <button type="button" className="dc-btn" onClick={() => workbench.editor.addTab()} data-dc-editor-new="">{t('editor.newSql')}</button>
        </div>
      ) : (
        <div {...tabPanelProps(active.id)} style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }} data-dc-tab-panel={active.id}>
          {active.kind === 'connection' ? <ConnectionDetail t={t} connectionId={active.connectionId} /> : (
            <SqlEditor
              value={active.text}
              onChange={(text) => workbench.editor.setText(active.id, text)}
              onRun={onRun}
              placeholder={t('editor.placeholder')}
              ariaLabel={t('editor.ariaLabel', { title: active.title })}
              engine={connection?.engine ?? 'mysql'}
              stringEscapes={stringEscapes}
              onHandle={onHandle}
              namespace={namespace}
              defaultSchema={tabDatabaseOf(active, connection?.id ?? '', connection?.database ?? '') ?? undefined}
            />
          )}
        </div>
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
      {props.error !== null && <div className="dc-error">{errorText(props.error)}</div>}
      <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
        <button type="button" className="dc-btn" onClick={props.onCancel} disabled={props.busy} data-dc-tx-close-cancel="">{t('tx.closeCancel')}</button>
        <button type="button" className="dc-btn" onClick={() => props.onPick('rollback')} disabled={props.busy} data-dc-tx-close-rollback="">{t('tx.closeRollback')}</button>
        <button type="button" className="dc-btn dc-btn-primary" onClick={() => props.onPick('commit')} disabled={props.busy} data-dc-tx-close-commit="">{t('tx.closeCommit')}</button>
      </div>
    </Modal>
  )
}
