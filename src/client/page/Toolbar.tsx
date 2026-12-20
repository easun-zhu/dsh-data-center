/**
 * Workspace toolbar (design §4): data source · database · run · stop · EXPLAIN / ANALYZE · commit mode · commit / rollback.
 * Format arrives with M4; export lives on the result tabs (M3 round 5).
 * The database picker (M3 round 1) belongs to the active SQL tab: it lists the connection's databases, the
 * connection's configured database is the default, and a connection without one leaves the pick to the
 * user — the run is refused until a database is chosen, never silently run without one.
 * The commit controls (M3 round 4, D12) belong to the active SQL tab as well: auto-commit (default) or
 * manual mode, in which the tab's runs share one transaction on a pinned connection until 提交 / 回滚.
 * The connection picker starts on its placeholder: nothing is open when the workbench shows, and picking
 * a connection opens it (M3 round 12) — the status at the right says connecting / the error / ready.
 */
import { useEffect, type ReactNode } from 'react'
import { errorText, useStore } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'

/** The database the active SQL tab runs in on `connectionId`: the tab's pick, else the connection's configured default. */
export function tabDatabaseOf(tab: { kind: string; database?: { connectionId: string; name: string } | null } | undefined, connectionId: string, configured: string): string | null {
  if (tab?.kind === 'sql' && tab.database !== null && tab.database !== undefined && tab.database.connectionId === connectionId) return tab.database.name
  return configured === '' ? null : configured
}

export function Toolbar(props: { readonly t: Translate; readonly onRun: () => void; readonly onExplain: (analyze: boolean) => void }): ReactNode {
  const { t, onRun, onExplain } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const results = useStore(workbench.results)
  const editor = useStore(workbench.editor)
  const browse = useStore(workbench.browse)
  const transactions = useStore(workbench.transactions)
  const running = results.running
  const selected = connections.items.find((item) => item.id === connections.selectedId)
  const connectionId = selected?.id
  /** How the working connection stands with the Host: nothing is connected until it is chosen (M3 round 12). */
  const link = selected === undefined ? undefined : connections.browse[selected.id]
  const linkError = link?.state === 'error' && link.error !== undefined ? errorText(link.error) : null
  useEffect(() => { if (connectionId !== undefined) void workbench.browse.ensureDatabases(connectionId) }, [connectionId, workbench])
  const active = editor.tabs.find((tab) => tab.id === editor.activeId) ?? editor.tabs[0]
  const entry = connectionId === undefined ? undefined : browse[connectionId]
  const databases = entry?.databases ?? []
  const database = selected === undefined ? null : tabDatabaseOf(active, selected.id, selected.database)
  const status = running
    ? t('status.running')
    : selected === undefined
      ? t('connections.noneSelected')
      : link?.state === 'connecting'
        ? t('connections.connecting')
        : linkError !== null ? linkError : database === null ? t('editor.pickDatabase') : t('status.ready')
  const pickDatabase = (name: string): void => {
    if (selected === undefined || active === undefined || active.kind !== 'sql') return
    workbench.editor.setDatabase(active.id, selected.id, name === '' ? null : name)
  }
  // Commit mode and transaction follow the active SQL tab; a connection-detail tab shows none.
  const sqlTab = active?.kind === 'sql' ? active : undefined
  const tabId = sqlTab?.id
  const tx = tabId === undefined ? undefined : transactions.byTab[tabId]
  const manual = tabId !== undefined && transactions.manual[tabId] === true
  const txBusy = tabId !== undefined && transactions.busy[tabId] === true
  const outcome = tabId === undefined ? undefined : transactions.outcomes[tabId]
  const toggleAutoCommit = async (): Promise<void> => {
    if (tabId === undefined) return
    await workbench.transactions.setAutoCommit(tabId, manual)
  }
  const txSegment = tx !== undefined
    ? t('tx.active', { database: tx.database ?? database ?? '', n: tx.statements })
    : manual
      ? outcome === undefined ? t('tx.manualHint') : t(`tx.outcome.${outcome.kind}`)
      : outcome === undefined ? null : t(`tx.outcome.${outcome.kind}`)
  return (
    <div style={{ ...ui.header, borderBottom: '1px solid var(--dsw-alias-border-l3)', flex: 'none', gap: 6 }} data-dc-toolbar="">
      <select style={{ ...ui.input, width: 200 }} value={connections.selectedId ?? ''} data-dc-connection-pick=""
        onChange={(e) => { const id = e.target.value; if (id === '') void workbench.connections.select(null); else void workbench.connections.activate(id) }} disabled={connections.phase !== 'ready'}>
        <option value="">{t(connections.items.length === 0 ? 'connections.empty' : 'connections.pick')}</option>
        {connections.items.map((item) => <option key={item.id} value={item.id}>{item.name}{item.readOnly ? ` · ${t('connections.readOnlyShort')}` : ''}</option>)}
      </select>
      <select
        style={{ ...ui.input, width: 180, ...(database === null && selected !== undefined ? { borderColor: 'var(--dsw-alias-state-error-primary)' } : {}) }}
        value={database ?? ''}
        onChange={(e) => pickDatabase(e.target.value)}
        disabled={selected === undefined}
        title={t('editor.databaseHint')}
        data-dc-database=""
        data-dc-database-missing={database === null && selected !== undefined ? '' : undefined}
      >
        {selected !== undefined && selected.database === '' && <option value="">{t('editor.pickDatabase')}</option>}
        {selected !== undefined && selected.database !== '' && <option value={selected.database}>{selected.database}{t('editor.defaultSuffix')}</option>}
        {databases.filter((item) => item.name !== selected?.database).map((item) => <option key={item.name} value={item.name}>{item.name}</option>)}
        {selected !== undefined && databases.length === 0 && (entry?.loadingDatabases ?? false) && <option value="" disabled>{t('status.loading')}</option>}
      </select>
      <button type="button" style={ui.buttonPrimary} onClick={onRun} disabled={running || selected === undefined} title={t('toolbar.runHint')} data-dc-run="">{t('toolbar.run')}</button>
      <button type="button" style={ui.button} onClick={() => { void workbench.results.cancel() }} disabled={!running} data-dc-stop="">{t('toolbar.stop')}</button>
      <button type="button" style={ui.button} onClick={() => onExplain(false)} disabled={running || selected === undefined || sqlTab === undefined || sqlTab.text.trim() === '' || results.tabs.some((tab) => tab.kind === 'plan' && tab.loadingMore)} title={t('toolbar.explainHint')} data-dc-explain="">{t('toolbar.explain')}</button>
      <button type="button" style={ui.button} onClick={() => onExplain(true)} disabled={running || selected === undefined || sqlTab === undefined || sqlTab.text.trim() === '' || results.tabs.some((tab) => tab.kind === 'plan' && tab.loadingMore)} title={t('toolbar.analyzeHint')} data-dc-analyze="">{t('toolbar.analyze')}</button>
      {sqlTab !== undefined && (
        <>
          <span style={{ width: 1, alignSelf: 'stretch', background: 'var(--dsw-alias-border-l3)', margin: '2px 2px' }} />
          <button type="button" style={manual ? { ...ui.button, background: 'var(--dsw-alias-interactive-bg-active)', borderColor: 'var(--dsw-alias-state-business-primary)', fontWeight: 600 } : ui.button} onClick={() => { void toggleAutoCommit() }} disabled={txBusy}
            title={t('tx.autoCommitHint')} aria-pressed={manual} data-dc-auto-commit={manual ? 'manual' : 'auto'}>
            {manual ? t('tx.manual') : t('tx.autoCommit')}
          </button>
          <button type="button" style={ui.button} onClick={() => { void workbench.transactions.commit(sqlTab.id) }} disabled={tx === undefined || txBusy} title={t('tx.commitHint')} data-dc-tx-commit="">{t('tx.commit')}</button>
          <button type="button" style={ui.button} onClick={() => { void workbench.transactions.rollback(sqlTab.id) }} disabled={tx === undefined || txBusy} title={t('tx.rollbackHint')} data-dc-tx-rollback="">{t('tx.rollback')}</button>
        </>
      )}
      <span style={{ ...(linkError !== null ? ui.error : ui.muted), marginLeft: 'auto' }} data-dc-run-state="" data-dc-link-state={link?.state ?? 'disconnected'} title={linkError ?? undefined}>
        {status}
      </span>
      {txSegment !== null && (
        <span style={tx !== undefined ? { color: 'var(--dsw-alias-label-primary)', fontWeight: 500 } : ui.muted} data-dc-tx-state={tx === undefined ? 'none' : 'active'} data-dc-tx-statements={tx?.statements ?? 0}>
          {txSegment}
        </span>
      )}
    </div>
  )
}
