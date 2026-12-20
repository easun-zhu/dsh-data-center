/**
 * A connection's contents tab (double-click on a connection, DBeaver-style): 库 on the left; 表 / 过程 for the
 * selected database or 会话 on the right; clicking a table replaces the right side with its detail
 * (列 / 索引 / 外键 / DDL, page/TableDetail.tsx) until 「←」; clicking a routine shows its source the same
 * way (M3). Everything is read from the Host over the browse connection (design §6 listDatabases /
 * listTables / describeTable / getDdl / listProcedures / getRoutineSource / listDbSessions / killDbSession);
 * nothing here talks SQL. Lists load lazily, refresh on demand, and reload after a reconnect because
 * the cache is dropped with the connection.
 */
import { useEffect, useMemo, useState, type KeyboardEvent, type ReactNode } from 'react'
import { connectionTarget, type DbSessionInfo, type ErrorInfo, type RoutineObject, type TableObject } from '../../shared/index.ts'
import { EMPTY_BROWSE, errorText, routineKey, tableKey, useStore, type ConnectionBrowse } from '../stores/index.ts'
import { isPlainKey, rovingIndex, TabList, tabPanelProps, ui, VirtualTable, type Translate } from '../views/index.ts'
import { filterTables, TABLES_VIRTUAL_THRESHOLD } from './searchModel.ts'
import { ConfirmDialog, copyText } from '../views/index.ts'
import { TableDetail, type TableSection } from './TableDetail.tsx'
import { useWorkbench } from './context.tsx'

type Section = 'tables' | 'routines' | 'sessions'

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
  const [section, setSection] = useState<Section>('tables')
  /** The table whose detail replaces the lists on the right; null while the lists show. */
  const [selectedTable, setSelectedTable] = useState<TableObject | null>(null)
  /** The routine whose source replaces the lists on the right (M3). */
  const [selectedRoutine, setSelectedRoutine] = useState<RoutineObject | null>(null)
  /** The session the 结束 confirmation is about (M3). */
  const [killing, setKilling] = useState<DbSessionInfo | null>(null)
  /** The section a search hit asked the table detail to open on (D28); the detail's own default when undefined. */
  const [tableSection, setTableSection] = useState<TableSection | undefined>(undefined)

  // An object-search hit (M4 round 6, D28) names this connection's detail: apply it — whether the tab was just opened or has been open all along.
  const pendingDetail = useStore(workbench.detailRequests).pending
  useEffect(() => {
    if (pendingDetail === null || pendingDetail.connectionId !== connectionId) return
    workbench.detailRequests.consume()
    setSelectedDatabase(pendingDetail.database)
    if (pendingDetail.table !== undefined) {
      setSelectedRoutine(null)
      setSelectedTable({ name: pendingDetail.table.name, kind: pendingDetail.table.kind, ...(pendingDetail.schema === undefined ? {} : { schema: pendingDetail.schema }) })
    } else if (pendingDetail.routine !== undefined) {
      setSelectedTable(null)
      setSelectedRoutine({ name: pendingDetail.routine.name, kind: pendingDetail.routine.kind, ...(pendingDetail.schema === undefined ? {} : { schema: pendingDetail.schema }) })
    } else {
      setSelectedTable(null)
      setSelectedRoutine(null)
    }
    setTableSection(pendingDetail.section === undefined || (pendingDetail.section !== 'data' && pendingDetail.section !== 'columns' && pendingDetail.section !== 'indexes' && pendingDetail.section !== 'foreignKeys' && pendingDetail.section !== 'ddl') ? undefined : pendingDetail.section)
    // Back from the detail lands on the list the object came from.
    setSection(pendingDetail.routine !== undefined ? 'routines' : pendingDetail.table !== undefined || (pendingDetail.section !== 'routines' && pendingDetail.section !== 'sessions') ? 'tables' : pendingDetail.section)
  }, [pendingDetail, connectionId, workbench])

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
  const routines = selectedDatabase === null ? undefined : entry.routines[selectedDatabase]
  const routinesLoading = selectedDatabase === null ? false : entry.loadingRoutines[selectedDatabase] === true
  const routinesError = selectedDatabase === null ? undefined : entry.routinesErrors[selectedDatabase]
  useEffect(() => {
    if (connected && selectedDatabase !== null && section === 'routines' && routines === undefined && routinesError === undefined && !routinesLoading) {
      void workbench.browse.loadRoutines(connectionId, selectedDatabase)
    }
  }, [connected, section, selectedDatabase, routines, routinesError, routinesLoading, workbench, connectionId])

  const refresh = (): void => {
    void workbench.browse.loadDatabases(connectionId)
    if (selectedDatabase !== null) {
      void workbench.browse.loadTables(connectionId, selectedDatabase)
      if (routines !== undefined) void workbench.browse.loadRoutines(connectionId, selectedDatabase)
    }
    if (section === 'sessions') void workbench.browse.loadSessions(connectionId)
  }
  const toggle = (): void => {
    void (connected ? workbench.connections.disconnect(connectionId) : workbench.connections.connect(connectionId))
  }
  const pickDatabase = (name: string): void => {
    setSelectedDatabase(name)
    setSelectedTable(null)
    setSelectedRoutine(null)
    setSection('tables')
  }
  /** Arrow keys roam the database list (vertical, wrapping); Enter / Space on a row picks it (M4 round 9). */
  const databaseListKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (!isPlainKey(event)) return
    const options = [...event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]')]
    const index = options.indexOf(document.activeElement as HTMLElement)
    const next = rovingIndex(event.key, index, options.length, { axis: 'vertical', loop: true })
    if (next === null) return
    event.preventDefault()
    options[next]?.focus()
  }

  const heading = item === undefined ? connectionId : `${item.name} · ${connectionTarget(item)}`
  return (
    <div className="dc-panel" style={{ flex: 1 }} data-dc-connection-detail={connectionId} data-dc-connection-state={state}>
      <div className="dc-header" style={{ flex: 'none' }}>
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={heading}>{heading}</span>
        {info !== undefined && <span className="dc-muted">{info.product} {info.version}</span>}
        <span style={{ flex: 1 }} />
        <span className={state === 'error' ? 'dc-error' : 'dc-muted'} data-dc-connection-state-label="">{t(`connections.state.${state}`)}</span>
        <button type="button" className="dc-btn" onClick={refresh} disabled={!connected} title={t('connections.refresh')} aria-label={t('connections.refresh')}>⟳</button>
        <button type="button" className="dc-btn" onClick={toggle} disabled={state === 'connecting'} data-dc-connection-toggle="">
          {connected ? t('connections.disconnect') : t('connections.connect')}
        </button>
      </div>
      {state === 'error' && connections.browse[connectionId]?.error !== undefined && (
        <div className="dc-error" style={{ padding: '4px 10px', flex: 'none' }} data-dc-connection-error="">{errorText(connections.browse[connectionId].error)}</div>
      )}
      {!connected ? (
        <div style={{ ...ui.scroll, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--dsw-alias-label-tertiary)' }}>
          {state === 'connecting' ? t('connections.connecting') : t('connections.disconnectedHint')}
        </div>
      ) : (
        <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <section style={{ width: 200, flex: 'none', borderRight: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', display: 'flex', flexDirection: 'column', minHeight: 0 }} data-dc-databases="">
            <div className="dc-header" style={{ paddingBottom: 4, paddingTop: 6 }}>{t('connections.databases')}{entry.databases === null ? '' : ` (${entry.databases.length})`}</div>
            <div style={ui.scroll}>
              {entry.loadingDatabases && entry.databases === null && <div className="dc-muted" style={{ padding: '4px 10px' }}>{t('connections.loading')}</div>}
              {entry.databasesError !== null && (
                <div className="dc-error" style={{ padding: '4px 10px' }} data-dc-databases-error="">{errorText(entry.databasesError)}</div>
              )}
              <ul role="listbox" aria-label={t('connections.databasesLabel')} style={{ listStyle: 'none', margin: 0, padding: 0 }} data-dc-database-list=""
                onKeyDown={(event) => { databaseListKeyDown(event) }}>
              {entry.databases?.map((database, index) => {
                const selected = database.name === selectedDatabase
                // Roving tabindex (M4 round 9): the selected database is the stop, else the first one.
                const stop = selected || (selectedDatabase === null && index === 0) || (selectedDatabase !== null && !(entry.databases ?? []).some((item) => item.name === selectedDatabase) && index === 0)
                return (
                  <li key={database.name} role="option" aria-selected={selected} tabIndex={stop ? 0 : -1} data-dc-database={database.name}
                    onMouseDown={() => pickDatabase(database.name)}
                    onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); pickDatabase(database.name) } }}
                    title={`${database.name} · ${database.defaultCharacterSet}`}
                    style={{ padding: '3px 10px', cursor: 'pointer', display: 'flex', gap: 6, alignItems: 'baseline', background: selected ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{database.name}</span>
                  </li>
                )
              })}
              </ul>
            </div>
          </section>
          <section className="dc-panel" style={{ flex: 1 }}>
            {selectedTable !== null && selectedDatabase !== null && (
              <TableDetail key={tableKey({ database: selectedDatabase, schema: selectedTable.schema, table: selectedTable.name })} t={t} connectionId={connectionId}
                database={selectedDatabase} schema={selectedTable.schema} table={selectedTable.name} initialSection={tableSection}
                onBack={() => { setSelectedTable(null); setTableSection(undefined) }} />
            )}
            {selectedRoutine === null && selectedTable === null && (
              <>
            <TabList
              label={t('connections.sectionsLabel')}
              activeId={section}
              onSelect={(id) => setSection(id as Section)}
              style={{ display: 'flex', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}
              tabs={(['tables', 'routines', 'sessions'] as const).map((id) => ({
                id, label: <>{t(`connections.section.${id}`)}{id !== 'sessions' && selectedDatabase !== null ? ` · ${selectedDatabase}` : ''}</>, extra: { 'data-dc-section': id },
              }))}
            />
            <div {...tabPanelProps(section)} style={ui.scroll} data-dc-section-panel={section}>
              {section === 'tables' && (
                selectedDatabase === null
                  ? <div className="dc-muted" style={{ padding: 10 }}>{t('connections.pickDatabase')}</div>
                  : tablesLoading && tables === undefined
                    ? <div className="dc-muted" style={{ padding: 10 }}>{t('connections.loading')}</div>
                    : tablesError !== undefined
                      ? <div className="dc-error" style={{ padding: '4px 10px' }} data-dc-tables-error="">{errorText(tablesError)}</div>
                      : <TablesView t={t} tables={tables ?? []} onOpen={(table) => setSelectedTable(table)} />
              )}
              {section === 'routines' && (
                selectedDatabase === null
                  ? <div className="dc-muted" style={{ padding: 10 }}>{t('connections.pickDatabase')}</div>
                  : routinesLoading && routines === undefined
                    ? <div className="dc-muted" style={{ padding: 10 }}>{t('connections.loading')}</div>
                    : routinesError !== undefined
                      ? <div className="dc-error" style={{ padding: '4px 10px' }} data-dc-routines-error="">{errorText(routinesError)}</div>
                      : <RoutinesView t={t} routines={routines ?? []} onOpen={(routine) => setSelectedRoutine(routine)} />
              )}
              {section === 'sessions' && (
                entry.loadingSessions && entry.sessions === null
                  ? <div className="dc-muted" style={{ padding: 10 }}>{t('connections.loading')}</div>
                  : entry.sessionsError !== null
                    ? <div className="dc-error" style={{ padding: '4px 10px' }} data-dc-sessions-error="">{errorText(entry.sessionsError)}</div>
                    : <SessionsView t={t} sessions={entry.sessions ?? []} onKill={(session) => setKilling(session)} />
              )}
            </div>
              </>
            )}
            {selectedRoutine !== null && selectedDatabase !== null && (
              <RoutineDetail key={routineKey({ database: selectedDatabase, schema: selectedRoutine.schema, name: selectedRoutine.name, kind: selectedRoutine.kind })}
                t={t} connectionId={connectionId} database={selectedDatabase} routine={selectedRoutine} onBack={() => setSelectedRoutine(null)} />
            )}
          </section>
        </div>
      )}
      {killing !== null && (
        <KillSessionDialog t={t} session={killing} error={entry.sessionsError}
          onCancel={() => setKilling(null)}
          onConfirm={async (id) => {
            await workbench.browse.killSession(connectionId, id)
            // A refusal (own session, no privilege) keeps the question open with the reason inside (review P1-15).
            if (workbench.browse.getSnapshot()[connectionId]?.sessionsError === undefined || workbench.browse.getSnapshot()[connectionId]?.sessionsError === null) setKilling(null)
          }} />
      )}
    </div>
  )
}

/** The 结束会话 confirmation (M3): nothing runs until confirmed; a refusal (own session, no privilege) is shown inside. The dialog is the shared ConfirmDialog (review P2-13): Cancel is the first focus, Escape backs out. */
function KillSessionDialog(props: {
  readonly t: Translate
  readonly session: DbSessionInfo
  readonly error: ErrorInfo | null
  readonly onCancel: () => void
  readonly onConfirm: (sessionId: number) => Promise<void>
}): ReactNode {
  const { t, session } = props
  const [busy, setBusy] = useState(false)
  return (
    <ConfirmDialog title={t('connections.session.killTitle', { id: session.id })} confirmLabel={t('connections.session.kill')} cancelLabel={t('connections.cancel')} danger busy={busy}
      onConfirm={() => { setBusy(true); void props.onConfirm(session.id).finally(() => { setBusy(false) }) }} onCancel={props.onCancel}>
      <div data-dc-kill-body="">{t('connections.session.killBody', { id: session.id, user: session.user, host: session.host })}</div>
      {props.error !== null && <div className="dc-error" role="alert" data-dc-kill-error="">{errorText(props.error)}</div>}
    </ConfirmDialog>
  )
}

const ellipsis = { maxWidth: 420, overflow: 'hidden', textOverflow: 'ellipsis' }

/** Past this many tables the list renders through the virtualised grid (M4 round 10, D33): ten thousand DOM rows would freeze the page. */
function TablesView(props: {
  readonly t: Translate
  readonly tables: readonly TableObject[]
  /** Opens the table's detail (列 / 索引 / 外键 / DDL) in place of the list. */
  readonly onOpen: (table: TableObject) => void
}): ReactNode {
  const { t } = props
  const [query, setQuery] = useState('')
  const shown = useMemo(() => filterTables(props.tables, query), [props.tables, query])
  if (props.tables.length === 0) return <div className="dc-muted" style={{ padding: 10 }}>{t('connections.noTables')}</div>
  const open = (table: TableObject): void => { props.onOpen(table) }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', minHeight: 0, flex: 1 }} data-dc-tables-wrap="">
      <div style={{ padding: '4px 10px', display: 'flex', alignItems: 'center', gap: 8, flex: 'none' }} data-dc-tables-filterbar="">
        <input className="dc-input" type="search" value={query} placeholder={t('connections.table.filterHint')} aria-label={t('connections.table.filterHint')} data-dc-tables-filter=""
          onChange={(event) => { setQuery(event.target.value) }} style={{ width: 220 }} />
        <span className="dc-muted" data-dc-tables-shown="">{query.trim() === '' ? t('connections.table.count', { n: props.tables.length }) : t('connections.table.shown', { shown: shown.length, total: props.tables.length })}</span>
      </div>
      {shown.length === 0 && <div className="dc-muted" style={{ padding: 10 }}>{t('connections.table.noMatch')}</div>}
      {shown.length > 0 && (props.tables.length > TABLES_VIRTUAL_THRESHOLD ? (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-tables-virtual="">
          <VirtualTable
            label={t('connections.section.tables')} header="#"
            columns={[
              { name: t('connections.table.name') }, { name: t('connections.table.kind') }, { name: t('connections.table.engine') },
              { name: t('connections.table.rows') }, { name: t('connections.table.size') }, { name: t('connections.table.comment') },
            ]}
            rows={shown.map((table) => [
              table.schema === undefined ? table.name : `${table.schema}.${table.name}`,
              t(`connections.table.${table.kind}`), table.engine ?? '',
              table.rowsEstimate === undefined ? '' : `≈${table.rowsEstimate.toLocaleString()}`, formatBytes(bytesOf(table)), table.comment ?? '',
            ])}
            cellText={(cell) => String(cell)}
            rowProps={(rowNumber) => {
              const table = shown[rowNumber]
              if (table === undefined) return {}
              return { 'data-dc-table': table.name, 'data-dc-schema': table.schema ?? '', 'data-dc-kind': table.kind, onMouseDown: () => { open(table) }, style: { cursor: 'pointer' } }
            }}
            onCellDoubleClick={(rowIndex) => { const table = shown[rowIndex]; if (table !== undefined) open(table) }}
          />
        </div>
      ) : (
      <table className="dc-table" data-dc-tables="">
        <thead><tr><th className="dc-th">{t('connections.table.name')}</th><th className="dc-th">{t('connections.table.kind')}</th><th className="dc-th">{t('connections.table.engine')}</th><th className="dc-th" style={{ textAlign: 'right' }}>{t('connections.table.rows')}</th><th className="dc-th" style={{ textAlign: 'right' }}>{t('connections.table.size')}</th><th className="dc-th">{t('connections.table.comment')}</th></tr></thead>
        <tbody>
          {shown.map((table) => (
          <tr key={`${table.schema ?? ''}:${table.kind}:${table.name}`} data-dc-table={table.name} data-dc-schema={table.schema ?? ''} data-dc-kind={table.kind}
            onMouseDown={(event) => { if (event.button === 0) props.onOpen(table) }} style={{ cursor: 'pointer' }}>
            <td className="dc-mono dc-td"><button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 4px', margin: '0 -4px', fontWeight: 'inherit' }} onClick={() => props.onOpen(table)} aria-label={t('connections.table.openNamed', { table: table.name })} data-dc-table-open={table.name}>{table.schema === undefined ? table.name : `${table.schema}.${table.name}`}</button></td>
            <td className="dc-td">{t(`connections.table.${table.kind}`)}</td>
            <td className="dc-td" style={{ color: 'var(--dsw-alias-label-secondary)' }}>{table.engine ?? ''}</td>
            <td className="dc-td" style={{ textAlign: 'right' }}>{table.rowsEstimate === undefined ? '' : `≈${table.rowsEstimate.toLocaleString()}`}</td>
            <td className="dc-td" style={{ textAlign: 'right' }}>{formatBytes(bytesOf(table))}</td>
            <td className="dc-td" style={{ ...ellipsis, color: 'var(--dsw-alias-label-secondary)' }} title={table.comment ?? ''}>{table.comment ?? ''}</td>
          </tr>
          ))}
      </tbody>
      </table>
      ))}
    </div>
  )
}

function RoutinesView(props: {
  readonly t: Translate
  readonly routines: readonly RoutineObject[]
  /** Shows the routine's source in place of the list (M3). */
  readonly onOpen: (routine: RoutineObject) => void
}): ReactNode {
  const { t } = props
  if (props.routines.length === 0) return <div className="dc-muted" style={{ padding: 10 }}>{t('connections.noRoutines')}</div>
  return (
    <table className="dc-table" data-dc-routines="">
      <thead><tr><th className="dc-th">{t('connections.routine.name')}</th><th className="dc-th">{t('connections.routine.kind')}</th><th className="dc-th">{t('connections.routine.returns')}</th><th className="dc-th">{t('connections.routine.comment')}</th></tr></thead>
      <tbody>
        {props.routines.map((routine) => (
          <tr key={`${routine.schema ?? ''}:${routine.kind}:${routine.name}`} data-dc-routine={routine.name} data-dc-schema={routine.schema ?? ''} data-dc-routine-kind={routine.kind}
            onMouseDown={(event) => { if (event.button === 0) props.onOpen(routine) }} style={{ cursor: 'pointer' }}>
            <td className="dc-mono dc-td"><button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 4px', margin: '0 -4px', fontWeight: 'inherit' }} onClick={() => props.onOpen(routine)} aria-label={t('connections.routine.openNamed', { routine: routine.name })} data-dc-routine-open={routine.name}>{routine.schema === undefined ? routine.name : `${routine.schema}.${routine.name}`}</button></td>
            <td className="dc-td">{t(`connections.routine.${routine.kind}`)}</td>
            <td className="dc-mono dc-td" style={{ color: 'var(--dsw-alias-label-secondary)' }}>{routine.returns ?? ''}</td>
            <td className="dc-td" style={{ ...ellipsis, color: 'var(--dsw-alias-label-secondary)' }} title={routine.comment ?? ''}>{routine.comment ?? ''}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

/** One routine's source as the server prints it (M3 存储过程), with the same header / back / copy affordances as the DDL view. */
function RoutineDetail(props: {
  readonly t: Translate
  readonly connectionId: string
  readonly database: string
  readonly routine: RoutineObject
  readonly onBack: () => void
}): ReactNode {
  const { t, connectionId, database, routine } = props
  const workbench = useWorkbench()
  const browse = useStore(workbench.browse)
  const ref = { database, schema: routine.schema, name: routine.name, kind: routine.kind }
  const key = routineKey(ref)
  const entry: ConnectionBrowse = browse[connectionId] ?? EMPTY_BROWSE
  const source = entry.routineSources[key]
  const error = entry.routineSourceErrors[key]
  const loading = entry.loadingRoutineSource[key] === true
  useEffect(() => {
    if (source === undefined && error === undefined && !loading) void workbench.browse.loadRoutineSource(connectionId, ref)
  }, [source, error, loading, workbench, connectionId, database, routine.schema, routine.name, routine.kind])
  const [copied, setCopied] = useState(false)
  const copy = async (): Promise<void> => {
    if (source === undefined) return
    if (!(await copyText(source.source))) return
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }
  const title = routine.schema === undefined ? routine.name : `${routine.schema}.${routine.name}`
  return (
    <div className="dc-panel" style={{ flex: 1 }} data-dc-routine-detail={routine.name}>
      <div className="dc-header" style={{ flex: 'none', gap: 6 }}>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={props.onBack} data-dc-routine-back="">{t('connections.routine.back')}</button>
        <span className="dc-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={title}>{title}</span>
        <span className="dc-muted">{t(`connections.routine.${routine.kind}`)}{source?.language === undefined ? '' : ` · ${source.language}`}</span>
        <span style={{ flex: 1 }} />
        {source !== undefined && <span className="dc-muted">{t('connections.table.ddlChars', { n: source.source.length })}</span>}
        <button type="button" className="dc-btn" onClick={() => { void copy() }} disabled={source === undefined} data-dc-routine-copy="">{copied ? t('connections.table.copied') : t('connections.table.copyDdl')}</button>
      </div>
      <div style={ui.scroll}>
        {loading && source === undefined && <div className="dc-muted" style={{ padding: 10 }}>{t('connections.loading')}</div>}
        {error !== undefined && <div className="dc-error" style={{ padding: '4px 10px' }} data-dc-routine-source-error="">{errorText(error)}</div>}
        {source !== undefined && <pre className="dc-pre" data-dc-routine-source="">{source.source}</pre>}
      </div>
    </div>
  )
}

function SessionsView(props: {
  readonly t: Translate
  readonly sessions: readonly DbSessionInfo[]
  /** Asks to end the session (confirmation follows; M3 会话管理). */
  readonly onKill: (session: DbSessionInfo) => void
}): ReactNode {
  const { t } = props
  if (props.sessions.length === 0) return <div className="dc-muted" style={{ padding: 10 }}>{t('connections.noSessions')}</div>
  return (
    <table className="dc-table" data-dc-sessions="">
      <thead><tr><th className="dc-th">Id</th><th className="dc-th">{t('connections.session.user')}</th><th className="dc-th">{t('connections.session.database')}</th><th className="dc-th">{t('connections.session.command')}</th><th className="dc-th" style={{ textAlign: 'right' }}>{t('connections.session.time')}</th><th className="dc-th">{t('connections.session.state')}</th><th className="dc-th">{t('connections.session.statement')}</th><th className="dc-th" /></tr></thead>
      <tbody>
        {props.sessions.map((session) => (
          <tr key={session.id} data-dc-session={session.id} data-dc-session-self={session.self === true ? '' : undefined}>
            <td className="dc-mono dc-td">{session.id}</td>
            <td className="dc-td">{session.user}@{session.host}</td>
            <td className="dc-mono dc-td">{session.database ?? ''}</td>
            <td className="dc-td">{session.command}</td>
            <td className="dc-td" style={{ textAlign: 'right' }}>{t('connections.session.seconds', { n: session.timeSeconds })}</td>
            <td className="dc-td" style={{ ...ellipsis, color: 'var(--dsw-alias-label-secondary)' }} title={session.state ?? ''}>{session.state ?? ''}</td>
            <td className="dc-mono dc-td" style={{ ...ellipsis }} title={session.statement ?? ''}>{session.statement ?? ''}</td>
            <td className="dc-td">
              <button type="button" className="dc-btn dc-btn-danger" onClick={() => props.onKill(session)} disabled={session.self === true}
                title={session.self === true ? t('connections.session.selfHint') : t('connections.session.killHint')} data-dc-session-kill={session.id}>
                {t('connections.session.kill')}
              </button>
            </td>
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
