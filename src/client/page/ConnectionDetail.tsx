/**
 * A connection's contents tab (double-click on a connection, DBeaver-style): 库 on the left; 表 for the
 * selected database or 会话 on the right; clicking a table replaces the right side with its detail
 * (列 / 索引 / 外键 / DDL, page/TableDetail.tsx) until 「←」. Everything is read from the Host over the
 * browse connection (design §6 listDatabases / listTables / describeTable / getDdl / listDbSessions);
 * nothing here talks SQL. Lists load lazily, refresh on demand, and reload after a reconnect because
 * the cache is dropped with the connection.
 */
import { useEffect, useState, type ReactNode } from 'react'
import type { DbSessionInfo, TableObject } from '../../shared/index.ts'
import { EMPTY_BROWSE, errorText, tableKey, useStore, type ConnectionBrowse } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
import { TableDetail } from './TableDetail.tsx'
import { useWorkbench } from './context.tsx'

export function ConnectionDetail(props: { readonly t: Translate; readonly connectionId: string }): ReactNode {
  const { t, connectionId } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const browse = useStore(workbench.browse)
  const item = connections.items.find((candidate) => candidate.id === connectionId)
  const state = connections.browse[connectionId]?.state ?? 'disconnected'
  const info = connections.browse[connectionId]?.info
  const entry: ConnectionBrowse = browse[connectionId] ?? EMPTY_BROWSE
  const [selectedDatabase, setSelectedDatabase] = useState<string | null>(null)
  const [section, setSection] = useState<'tables' | 'sessions'>('tables')
  /** The table whose detail replaces the lists on the right; null while the lists show. */
  const [selectedTable, setSelectedTable] = useState<TableObject | null>(null)

  const connected = state === 'connected'
  useEffect(() => {
    if (connected && entry.databases === null && entry.databasesError === null && !entry.loadingDatabases) void workbench.browse.loadDatabases(connectionId)
  }, [connected, entry.databases, entry.databasesError, entry.loadingDatabases, workbench, connectionId])
  useEffect(() => {
    if (connected && section === 'sessions' && entry.sessions === null && entry.sessionsError === null && !entry.loadingSessions) {
      void workbench.browse.loadSessions(connectionId)
    }
  }, [connected, section, entry.sessions, entry.sessionsError, entry.loadingSessions, workbench, connectionId])
  const tables = selectedDatabase === null ? undefined : entry.tables[selectedDatabase]
  const tablesLoading = selectedDatabase === null ? false : entry.loadingTables[selectedDatabase] === true
  const tablesError = selectedDatabase === null ? undefined : entry.tablesErrors[selectedDatabase]
  useEffect(() => {
    if (connected && selectedDatabase !== null && tables === undefined && tablesError === undefined && !tablesLoading) {
      void workbench.browse.loadTables(connectionId, selectedDatabase)
    }
  }, [connected, selectedDatabase, tables, tablesError, tablesLoading, workbench, connectionId])

  const refresh = (): void => {
    void workbench.browse.loadDatabases(connectionId)
    if (selectedDatabase !== null) void workbench.browse.loadTables(connectionId, selectedDatabase)
    if (section === 'sessions') void workbench.browse.loadSessions(connectionId)
  }
  const toggle = (): void => {
    void (connected ? workbench.connections.disconnect(connectionId) : workbench.connections.connect(connectionId))
  }

  const heading = item === undefined ? connectionId : `${item.name} · ${item.host}:${item.port}${item.database === '' ? '' : `/${item.database}`}`
  return (
    <div style={{ ...ui.panel, flex: 1 }} data-dc-connection-detail={connectionId} data-dc-connection-state={state}>
      <div style={{ ...ui.header, flex: 'none' }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={heading}>{heading}</span>
        {info !== undefined && <span style={ui.muted}>{info.product} {info.version}</span>}
        <span style={{ flex: 1 }} />
        <span style={state === 'error' ? ui.error : ui.muted} data-dc-connection-state-label="">{t(`connections.state.${state}`)}</span>
        <button type="button" style={ui.button} onClick={refresh} disabled={!connected} title={t('connections.refresh')}>⟳</button>
        <button type="button" style={ui.button} onClick={toggle} disabled={state === 'connecting'} data-dc-connection-toggle="">
          {connected ? t('connections.disconnect') : t('connections.connect')}
        </button>
      </div>
      {state === 'error' && connections.browse[connectionId]?.error !== undefined && (
        <div style={{ ...ui.error, padding: '4px 10px', flex: 'none' }} data-dc-connection-error="">{errorText(connections.browse[connectionId].error)}</div>
      )}
      {!connected ? (
        <div style={{ ...ui.scroll, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dsw-alias-label-tertiary)' }}>
          {state === 'connecting' ? t('connections.connecting') : t('connections.disconnectedHint')}
        </div>
      ) : (
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <section style={{ width: 200, flex: 'none', borderRight: '1px solid var(--dsw-alias-border-l3)', display: 'flex', flexDirection: 'column', minHeight: 0 }} data-dc-databases="">
            <div style={{ ...ui.header, paddingBottom: 4, paddingTop: 6 }}>{t('connections.databases')}{entry.databases === null ? '' : ` (${entry.databases.length})`}</div>
            <div style={ui.scroll}>
              {entry.loadingDatabases && entry.databases === null && <div style={{ ...ui.muted, padding: '4px 10px' }}>{t('connections.loading')}</div>}
              {entry.databasesError !== null && (
                <div style={{ ...ui.error, padding: '4px 10px' }} data-dc-databases-error="">{errorText(entry.databasesError)}</div>
              )}
              {entry.databases?.map((database) => (
                <div key={database.name} data-dc-database={database.name} onMouseDown={() => { setSelectedDatabase(database.name); setSelectedTable(null); setSection('tables') }}
                  title={`${database.name} · ${database.defaultCharacterSet}`}
                  style={{ padding: '3px 10px', cursor: 'pointer', display: 'flex', gap: 6, alignItems: 'baseline', background: database.name === selectedDatabase ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent' }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{database.name}</span>
                </div>
              ))}
            </div>
          </section>
          <section style={{ ...ui.panel, flex: 1 }}>
            {selectedTable !== null && selectedDatabase !== null && (
              <TableDetail key={tableKey({ database: selectedDatabase, schema: selectedTable.schema, table: selectedTable.name })} t={t} connectionId={connectionId}
                database={selectedDatabase} schema={selectedTable.schema} table={selectedTable.name}
                onBack={() => setSelectedTable(null)} />
            )}
            {selectedTable === null && (
              <>
            <div style={{ display: 'flex', gap: 2, padding: '2px 6px 0', borderBottom: '1px solid var(--dsw-alias-border-l3)', flex: 'none' }}>
              {(['tables', 'sessions'] as const).map((id) => (
                <div key={id} onMouseDown={() => setSection(id)} data-dc-section={id}
                  style={{ padding: '3px 8px', cursor: 'pointer', fontSize: 12, borderRadius: '6px 6px 0 0', background: section === id ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', color: section === id ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)' }}>
                  {t(`connections.section.${id}`)}{id === 'tables' && selectedDatabase !== null ? ` · ${selectedDatabase}` : ''}
                </div>
              ))}
            </div>
            <div style={ui.scroll}>
              {section === 'tables' && (
                selectedDatabase === null
                  ? <div style={{ ...ui.muted, padding: 10 }}>{t('connections.pickDatabase')}</div>
                  : tablesLoading && tables === undefined
                    ? <div style={{ ...ui.muted, padding: 10 }}>{t('connections.loading')}</div>
                    : tablesError !== undefined
                      ? <div style={{ ...ui.error, padding: '4px 10px' }} data-dc-tables-error="">{errorText(tablesError)}</div>
                      : <TablesView t={t} tables={tables ?? []} onOpen={(table) => setSelectedTable(table)} />
              )}
              {section === 'sessions' && (
                entry.loadingSessions && entry.sessions === null
                  ? <div style={{ ...ui.muted, padding: 10 }}>{t('connections.loading')}</div>
                  : entry.sessionsError !== null
                    ? <div style={{ ...ui.error, padding: '4px 10px' }} data-dc-sessions-error="">{errorText(entry.sessionsError)}</div>
                    : <SessionsView t={t} sessions={entry.sessions ?? []} />
              )}
            </div>
              </>
            )}
          </section>
        </div>
      )}
    </div>
  )
}

const th = { textAlign: 'left', padding: '3px 8px', fontWeight: 500, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap', borderBottom: '1px solid var(--dsw-alias-border-l3)', position: 'sticky', top: 0, background: 'var(--dsw-alias-bg-base)' } as const
const td = { padding: '3px 8px', whiteSpace: 'nowrap', borderBottom: '1px solid var(--dsw-alias-border-l1)', verticalAlign: 'top' as const }
const ellipsis = { maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis' }

function TablesView(props: {
  readonly t: Translate
  readonly tables: readonly TableObject[]
  /** Opens the table's detail (列 / 索引 / 外键 / DDL) in place of the list. */
  readonly onOpen: (table: TableObject) => void
}): ReactNode {
  const { t } = props
  if (props.tables.length === 0) return <div style={{ ...ui.muted, padding: 10 }}>{t('connections.noTables')}</div>
  return (
    <table style={{ borderCollapse: 'collapse', fontSize: 12, width: '100%' }} data-dc-tables="">
      <thead><tr><th style={th}>{t('connections.table.name')}</th><th style={th}>{t('connections.table.kind')}</th><th style={th}>{t('connections.table.engine')}</th><th style={{ ...th, textAlign: 'right' }}>{t('connections.table.rows')}</th><th style={{ ...th, textAlign: 'right' }}>{t('connections.table.size')}</th><th style={th}>{t('connections.table.comment')}</th></tr></thead>
      <tbody>
        {props.tables.map((table) => (
          <tr key={`${table.schema ?? ''}:${table.kind}:${table.name}`} data-dc-table={table.name} data-dc-schema={table.schema ?? ''} data-dc-kind={table.kind}
            onMouseDown={() => props.onOpen(table)} style={{ cursor: 'pointer' }}>
            <td style={{ ...td, ...ui.monospace }}>{table.schema === undefined ? table.name : `${table.schema}.${table.name}`}</td>
            <td style={td}>{t(`connections.table.${table.kind}`)}</td>
            <td style={{ ...td, color: 'var(--dsw-alias-label-secondary)' }}>{table.engine ?? ''}</td>
            <td style={{ ...td, textAlign: 'right' }}>{table.rowsEstimate === undefined ? '' : `≈${table.rowsEstimate.toLocaleString()}`}</td>
            <td style={{ ...td, textAlign: 'right' }}>{formatBytes(bytesOf(table))}</td>
            <td style={{ ...td, ...ellipsis, color: 'var(--dsw-alias-label-secondary)' }} title={table.comment ?? ''}>{table.comment ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function SessionsView(props: { readonly t: Translate; readonly sessions: readonly DbSessionInfo[] }): ReactNode {
  const { t } = props
  if (props.sessions.length === 0) return <div style={{ ...ui.muted, padding: 10 }}>{t('connections.noSessions')}</div>
  return (
    <table style={{ borderCollapse: 'collapse', fontSize: 12, width: '100%' }} data-dc-sessions="">
      <thead><tr><th style={th}>Id</th><th style={th}>{t('connections.session.user')}</th><th style={th}>{t('connections.session.database')}</th><th style={th}>{t('connections.session.command')}</th><th style={{ ...th, textAlign: 'right' }}>{t('connections.session.time')}</th><th style={th}>{t('connections.session.state')}</th><th style={th}>{t('connections.session.statement')}</th></tr></thead>
      <tbody>
        {props.sessions.map((session) => (
          <tr key={session.id} data-dc-session={session.id}>
            <td style={{ ...td, ...ui.monospace }}>{session.id}</td>
            <td style={td}>{session.user}@{session.host}</td>
            <td style={{ ...td, ...ui.monospace }}>{session.database ?? ''}</td>
            <td style={td}>{session.command}</td>
            <td style={{ ...td, textAlign: 'right' }}>{t('connections.session.seconds', { n: session.timeSeconds })}</td>
            <td style={{ ...td, ...ellipsis, color: 'var(--dsw-alias-label-secondary)' }} title={session.state ?? ''}>{session.state ?? ''}</td>
            <td style={{ ...td, ...ellipsis, ...ui.monospace }} title={session.statement ?? ''}>{session.statement ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function bytesOf(table: TableObject): number | undefined {
  if (table.dataBytes === undefined && table.indexBytes === undefined) return undefined
  return (table.dataBytes ?? 0) + (table.indexBytes ?? 0)
}

/** 1536 → "1.5 KB"; counts are the server's estimates, so no false precision beyond one decimal. */
export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return ''
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1 }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`
}
