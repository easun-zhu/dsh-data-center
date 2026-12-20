/**
 * One table's detail (design §4 详情 tab → 表详情): 数据 (the editing grid, M3) / 列 / 索引 / 外键 / DDL,
 * read over the browse connection through describeTable / getDdl (design §6). Nothing here talks SQL
 * itself: 「查看数据」 runs `SELECT * … LIMIT n` through the only road (workbench.runSql → Host runManual)
 * so it lands in a result tab like any query, and the grid's reads and edits go through the Host's
 * readTableRows / previewTableEdit / applyTableEdit (design D17). The parent mounts it with a `key` per
 * table, so switching tables resets the view.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { tableRowsSql, type ColumnObject, type TableDescription, type TableRef } from '../../shared/index.ts'
import { EMPTY_BROWSE, errorText, tableKey, useStore, type ConnectionBrowse } from '../stores/index.ts'
import { copyText, TabList, tabPanelProps, ui, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'
import { GENERATED_KINDS, generateSql, type GeneratedKind } from '../../shared/index.ts'
import { TableDataView } from './TableDataView.tsx'

export type TableSection = 'data' | 'columns' | 'indexes' | 'foreignKeys' | 'ddl'
type Section = TableSection
const TABLE_SECTIONS: readonly Section[] = ['data', 'columns', 'indexes', 'foreignKeys', 'ddl']
const VIEW_SECTIONS: readonly Section[] = ['columns', 'ddl']
const PREVIEW_ROWS = 200

const ellipsis = { maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis' }

export function TableDetail(props: {
  readonly t: Translate
  readonly connectionId: string
  readonly database: string
  /** Schema (PostgreSQL); absent for engines without one. */
  readonly schema?: string
  readonly table: string
  readonly onBack: () => void
  /** The section to open on (an object-search hit, D28): the structure for a plain click, 数据 for Alt / ⌘; the default is 数据. */
  readonly initialSection?: Section
}): ReactNode {
  const { t, connectionId, database, schema, table, onBack, initialSection } = props
  const ref = useMemo<TableRef>(() => ({ database, ...(schema === undefined ? {} : { schema }), table }), [database, schema, table])
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const browse = useStore(workbench.browse)
  const entry: ConnectionBrowse = browse[connectionId] ?? EMPTY_BROWSE
  const key = tableKey(ref)
  const description = entry.descriptions[key]
  const descriptionError = entry.descriptionErrors[key]
  const loadingDescription = entry.loadingDescriptions[key] === true
  const ddl = entry.ddls[key]
  const ddlError = entry.ddlErrors[key]
  const loadingDdl = entry.loadingDdl[key] === true
  const [section, setSection] = useState<Section>(initialSection ?? 'data')
  const [copied, setCopied] = useState(false)
  // A hit that names the table already open (same key, so no remount) moves the section explicitly.
  useEffect(() => { if (initialSection !== undefined) setSection(initialSection) }, [initialSection])

  useEffect(() => {
    if (description === undefined && descriptionError === undefined && !loadingDescription) {
      void workbench.browse.loadDescription(connectionId, ref)
    }
  }, [description, descriptionError, loadingDescription, workbench, connectionId, ref])
  useEffect(() => {
    if (section === 'ddl' && ddl === undefined && ddlError === undefined && !loadingDdl) {
      void workbench.browse.loadDdl(connectionId, ref)
    }
  }, [section, ddl, ddlError, loadingDdl, workbench, connectionId, ref])

  const refresh = (): void => {
    void workbench.browse.loadDescription(connectionId, ref)
    if (section === 'ddl') void workbench.browse.loadDdl(connectionId, ref)
  }
  const showData = (): void => {
    const engine = connections.items.find((item) => item.id === connectionId)?.engine ?? 'mysql'
    // MySQL-style engines qualify by database; PostgreSQL and the others run on a connection opened in it (shared tableRowsSql).
    void workbench.runSql(connectionId, tableRowsSql(engine, ref, PREVIEW_ROWS), undefined, engine === 'mysql' ? undefined : database)
  }
  const [copyFailed, setCopyFailed] = useState(false)
  const copy = async (): Promise<void> => {
    if (ddl === undefined) return
    const ok = await copyText(ddl)
    if (ok) { setCopied(true); setTimeout(() => { setCopied(false) }, 1500) } else { setCopyFailed(true); setTimeout(() => { setCopyFailed(false) }, 6000) }
  }

  const sections: readonly Section[] = description?.kind === 'view' ? VIEW_SECTIONS : TABLE_SECTIONS
  const count = (id: Section): string => {
    if (description === undefined) return ''
    const n = id === 'columns' ? description.columns.length : id === 'indexes' ? description.indexes.length : id === 'foreignKeys' ? description.foreignKeys.length : undefined
    return n === undefined ? '' : ` (${n})`
  }

  const title = `${database}.${schema === undefined ? '' : `${schema}.`}${table}`
  return (
    <div className="dc-panel" style={{ flex: 1 }} data-dc-table-detail="" data-dc-database={database} data-dc-schema={schema ?? ''} data-dc-table={table}>
      <div className="dc-header" style={{ paddingBottom: 4, paddingTop: 6, gap: 6 }}>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={onBack} title={t('connections.table.back')} aria-label={t('connections.table.back')} data-dc-table-back="">←</button>
        <span className="dc-mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={title}>{title}</span>
        {description !== undefined && <span className="dc-muted">{t(`connections.table.${description.kind}`)}</span>}
        {description?.kind === 'table' && <span className="dc-muted" data-dc-row-identity={description.rowIdentity}>{t(`connections.table.identity.${description.rowIdentity}`)}</span>}
        <span style={{ flex: 1 }} />
        <button type="button" className="dc-btn" onClick={showData} data-dc-table-data="">{t('connections.table.data')}</button>
        {description !== undefined && (
          <select value="" className="dc-input" style={{ width: 'auto', padding: '0 6px' }} title={t('generate.hint')} data-dc-generate=""
            onChange={(event) => {
              const kind = event.target.value as GeneratedKind | ''
              if (kind === '') return
              const engine = connections.items.find((item) => item.id === connectionId)?.engine ?? 'mysql'
              try {
                workbench.editor.openSql(generateSql(kind, engine, description))
              } catch (error) {
                workbench.results.reportError({ code: 'database/invalid-request', message: error instanceof Error ? error.message : String(error), details: {} })
              }
            }}>
            <option value="">{t('generate.label')}</option>
            {GENERATED_KINDS.filter((kind) => description.kind === 'table' || kind === 'select').map((kind) => <option key={kind} value={kind}>{t(`generate.${kind}`)}</option>)}
          </select>
        )}
        <button type="button" className="dc-btn" onClick={refresh} title={t('connections.refresh')} aria-label={t('connections.refresh')}>⟳</button>
      </div>
      {descriptionError !== undefined && description === undefined && (
        <div className="dc-error" style={{ padding: '4px 10px', flex: 'none' }} data-dc-table-error="">{errorText(descriptionError)}</div>
      )}
      {description === undefined && descriptionError === undefined && (
        <div className="dc-muted" style={{ padding: 10, flex: 'none' }}>{t('connections.loading')}</div>
      )}
      {description !== undefined && (
        <>
          <TabList
            label={t('connections.table.sectionsLabel', { table })}
            activeId={section}
            onSelect={(id) => setSection(id as Section)}
            style={{ display: 'flex', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}
            tabs={sections.map((id) => ({ id, label: <>{t(`connections.section.${id}`)}{count(id)}</>, extra: { 'data-dc-section': id } }))}
          />
          <div {...tabPanelProps(section)} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }} data-dc-section-panel={section}>
          {section === 'data' && description.kind === 'table' && (
            <TableDataView t={t} connectionId={connectionId} database={database} schema={schema} table={table} description={description} />
          )}
          {!(section === 'data' && description.kind === 'table') && (
          <div style={ui.scroll}>
            {section === 'columns' && <ColumnsView t={t} description={description} />}
            {section === 'indexes' && (description.indexes.length === 0
              ? <div className="dc-muted" style={{ padding: 10 }}>{t('connections.table.noIndexes')}</div>
              : <IndexesView t={t} description={description} />)}
            {section === 'foreignKeys' && (description.foreignKeys.length === 0
              ? <div className="dc-muted" style={{ padding: 10 }}>{t('connections.table.noForeignKeys')}</div>
              : <ForeignKeysView t={t} description={description} />)}
            {section === 'ddl' && (ddl === undefined
              ? ddlError !== undefined
                ? <div className="dc-error" style={{ padding: '4px 10px' }} data-dc-ddl-error="">{errorText(ddlError)}</div>
                : <div className="dc-muted" style={{ padding: 10 }}>{t('connections.loading')}</div>
              : (
                <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px', flex: 'none' }}>
                    <span className="dc-muted">{t('connections.table.ddlChars', { n: ddl.length })}</span>
                    <button type="button" className="dc-btn" onClick={() => { void copy() }} data-dc-ddl-copy="">{copied ? t('connections.table.copied') : t('connections.table.copyDdl')}</button>
                    {copyFailed && <span className="dc-error" role="alert" data-dc-ddl-copy-failed="">{t('grid.copyFailed', { message: '' })}</span>}
                  </div>
                  <pre data-dc-ddl="" className="dc-pre" style={{ ...ui.scroll, padding: '0 10px 10px', lineHeight: 1.45 }}>{ddl}</pre>
                </div>
              ))}
          </div>
          )}
          </div>
        </>
      )}
    </div>
  )
}

/** MySQL's own COLUMN_KEY words: PRI inside the primary key, UNI first in a unique index, MUL first in any other. */
function keyLabel(description: TableDescription, column: ColumnObject): string {
  if (column.primaryKeyPosition !== undefined) return 'PRI'
  const leading = description.indexes.filter((index) => index.columns[0] === column.name)
  if (leading.some((index) => index.kind === 'unique')) return 'UNI'
  return leading.length > 0 ? 'MUL' : ''
}

function ColumnsView(props: { readonly t: Translate; readonly description: TableDescription }): ReactNode {
  const { t, description } = props
  return (
    <table className="dc-table" data-dc-columns="">
      <thead><tr>
        <th className="dc-th">#</th><th className="dc-th">{t('connections.column.name')}</th><th className="dc-th">{t('connections.column.type')}</th>
        <th className="dc-th">{t('connections.column.nullable')}</th><th className="dc-th">{t('connections.column.key')}</th><th className="dc-th">{t('connections.column.default')}</th>
        <th className="dc-th">{t('connections.column.extra')}</th><th className="dc-th">{t('connections.column.comment')}</th>
      </tr></thead>
      <tbody>
        {description.columns.map((column) => (
          <tr key={column.name} data-dc-column={column.name}>
            <td className="dc-td" style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{column.ordinal}</td>
            <td className="dc-mono dc-td">{column.name}</td>
            <td className="dc-mono dc-td">{column.type}</td>
            <td className="dc-td">{column.nullable ? t('connections.column.yes') : t('connections.column.no')}</td>
            <td className="dc-mono dc-td">{keyLabel(description, column)}</td>
            <td className="dc-mono dc-td" style={{ color: 'var(--dsw-alias-label-secondary)' }} title={column.defaultValue ?? ''}>{column.defaultValue ?? ''}</td>
            <td className="dc-td" style={{ color: 'var(--dsw-alias-label-secondary)' }}>{column.extra}</td>
            <td className="dc-td" style={{ ...ellipsis, color: 'var(--dsw-alias-label-secondary)' }} title={column.comment}>{column.comment}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function IndexesView(props: { readonly t: Translate; readonly description: TableDescription }): ReactNode {
  const { t, description } = props
  return (
    <table className="dc-table" data-dc-indexes="">
      <thead><tr>
        <th className="dc-th">{t('connections.index.name')}</th><th className="dc-th">{t('connections.index.kind')}</th><th className="dc-th">{t('connections.index.method')}</th>
        <th className="dc-th">{t('connections.index.columns')}</th><th className="dc-th">{t('connections.index.comment')}</th>
      </tr></thead>
      <tbody>
        {description.indexes.map((index) => (
          <tr key={index.name} data-dc-index={index.name}>
            <td className="dc-mono dc-td">{index.name}</td>
            <td className="dc-td">{t(`connections.index.${index.kind}`)}</td>
            <td className="dc-td">{index.method}</td>
            <td className="dc-mono dc-td">{index.columns.join(', ')}</td>
            <td className="dc-td" style={{ ...ellipsis, color: 'var(--dsw-alias-label-secondary)' }} title={index.comment}>{index.comment}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function ForeignKeysView(props: { readonly t: Translate; readonly description: TableDescription }): ReactNode {
  const { t, description } = props
  return (
    <table className="dc-table" data-dc-foreign-keys="">
      <thead><tr>
        <th className="dc-th">{t('connections.foreignKey.name')}</th><th className="dc-th">{t('connections.foreignKey.columns')}</th><th className="dc-th">{t('connections.foreignKey.references')}</th>
      </tr></thead>
      <tbody>
        {description.foreignKeys.map((key) => (
          <tr key={key.name} data-dc-foreign-key={key.name}>
            <td className="dc-mono dc-td">{key.name}</td>
            <td className="dc-mono dc-td">{key.columns.join(', ')}</td>
            <td className="dc-mono dc-td">{key.referencesDatabase}.{key.referencesTable} ({key.referencedColumns.join(', ')})</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
