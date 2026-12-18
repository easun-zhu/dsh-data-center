/**
 * Workspace toolbar (design §4): data source · database · run · stop. EXPLAIN/format/export arrive with later milestones.
 * The database picker (M3 round 1) belongs to the active SQL tab: it lists the connection's databases, the
 * connection's configured database is the default, and a connection without one leaves the pick to the
 * user — the run is refused until a database is chosen, never silently run without one.
 */
import { useEffect, type ReactNode } from 'react'
import { useStore } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'

/** The database the active SQL tab runs in on `connectionId`: the tab's pick, else the connection's configured default. */
export function tabDatabaseOf(tab: { kind: string; database?: { connectionId: string; name: string } | null } | undefined, connectionId: string, configured: string): string | null {
  if (tab?.kind === 'sql' && tab.database !== null && tab.database !== undefined && tab.database.connectionId === connectionId) return tab.database.name
  return configured === '' ? null : configured
}

export function Toolbar(props: { readonly t: Translate; readonly onRun: () => void }): ReactNode {
  const { t, onRun } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const results = useStore(workbench.results)
  const editor = useStore(workbench.editor)
  const browse = useStore(workbench.browse)
  const running = results.running
  const selected = connections.items.find((item) => item.id === connections.selectedId)
  const connectionId = selected?.id
  useEffect(() => { if (connectionId !== undefined) void workbench.browse.ensureDatabases(connectionId) }, [connectionId, workbench])
  const active = editor.tabs.find((tab) => tab.id === editor.activeId) ?? editor.tabs[0]
  const entry = connectionId === undefined ? undefined : browse[connectionId]
  const databases = entry?.databases ?? []
  const database = selected === undefined ? null : tabDatabaseOf(active, selected.id, selected.database)
  const pickDatabase = (name: string): void => {
    if (selected === undefined || active === undefined || active.kind !== 'sql') return
    workbench.editor.setDatabase(active.id, selected.id, name === '' ? null : name)
  }
  return (
    <div style={{ ...ui.header, borderBottom: '1px solid var(--dsw-alias-border-l3)', flex: 'none', gap: 6 }} data-dc-toolbar="">
      <select style={{ ...ui.input, width: 200 }} value={connections.selectedId ?? ''} onChange={(e) => { void workbench.connections.select(e.target.value === '' ? null : e.target.value) }} disabled={connections.phase !== 'ready'}>
        {connections.items.length === 0 && <option value="">{t('connections.empty')}</option>}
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
      <span style={{ ...ui.muted, marginLeft: 'auto' }} data-dc-run-state="">{running ? t('status.running') : selected === undefined ? t('connections.noneSelected') : database === null ? t('editor.pickDatabase') : t('status.ready')}</span>
    </div>
  )
}
