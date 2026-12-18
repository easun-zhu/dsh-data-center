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
import { ui, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'
import { TableDataView } from './TableDataView.tsx'

type Section = 'data' | 'columns' | 'indexes' | 'foreignKeys' | 'ddl'
const TABLE_SECTIONS: readonly Section[] = ['data', 'columns', 'indexes', 'foreignKeys', 'ddl']
const VIEW_SECTIONS: readonly Section[] = ['columns', 'ddl']
const PREVIEW_ROWS = 200

const th = { textAlign: 'left', padding: '3px 8px', fontWeight: 500, fontSize: 12, color: 'var(--dsw-alias-label-secondary)', whiteSpace: 'nowrap', borderBottom: '1px solid var(--dsw-alias-border-l3)', position: 'sticky', top: 0, background: 'var(--dsw-alias-bg-base)' } as const
const td = { padding: '3px 8px', whiteSpace: 'nowrap', borderBottom: '1px solid var(--dsw-alias-border-l1)', verticalAlign: 'top' as const }
const ellipsis = { maxWidth: 360, overflow: 'hidden', textOverflow: 'ellipsis' }
const tableStyle = { borderCollapse: 'collapse', fontSize: 12, width: '100%' } as const

export function TableDetail(props: {
  readonly t: Translate
  readonly connectionId: string
  readonly database: string
  /** Schema (PostgreSQL); absent for engines without one. */
  readonly schema?: string
  readonly table: string
  readonly onBack: () => void
}): ReactNode {
  const { t, connectionId, database, schema, table, onBack } = props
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
  const [section, setSection] = useState<Section>('data')
  const [copied, setCopied] = useState(false)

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
  const copy = async (): Promise<void> => {
    if (ddl === undefined) return
    await navigator.clipboard?.writeText(ddl)
    setCopied(true)
    setTimeout(() => { setCopied(false) }, 1500)
  }

  const sections: readonly Section[] = description?.kind === 'view' ? VIEW_SECTIONS : TABLE_SECTIONS
  const count = (id: Section): string => {
    if (description === undefined) return ''
    const n = id === 'columns' ? description.columns.length : id === 'indexes' ? description.indexes.length : id === 'foreignKeys' ? description.foreignKeys.length : undefined
    return n === undefined ? '' : ` (${n})`
  }

  const title = `${database}.${schema === undefined ? '' : `${schema}.`}${table}`
  return (
    <div style={{ ...ui.panel, flex: 1 }} data-dc-table-detail="" data-dc-database={database} data-dc-schema={schema ?? ''} data-dc-table={table}>
      <div style={{ ...ui.header, paddingBottom: 4, paddingTop: 6, gap: 6 }}>
        <button type="button" style={ui.buttonGhost} onClick={onBack} title={t('connections.table.back')} data-dc-table-back="">←</button>
        <span style={{ ...ui.monospace, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={title}>{title}</span>
        {description !== undefined && <span style={ui.muted}>{t(`connections.table.${description.kind}`)}</span>}
        {description?.kind === 'table' && <span style={ui.muted} data-dc-row-identity={description.rowIdentity}>{t(`connections.table.identity.${description.rowIdentity}`)}</span>}
        <span style={{ flex: 1 }} />
        <button type="button" style={ui.button} onClick={showData} data-dc-table-data="">{t('connections.table.data')}</button>
        <button type="button" style={ui.button} onClick={refresh} title={t('connections.refresh')}>⟳</button>
      </div>
      {descriptionError !== undefined && description === undefined && (
        <div style={{ ...ui.error, padding: '4px 10px', flex: 'none' }} data-dc-table-error="">{errorText(descriptionError)}</div>
      )}
      {description === undefined && descriptionError === undefined && (
        <div style={{ ...ui.muted, padding: 10, flex: 'none' }}>{t('connections.loading')}</div>
      )}
      {description !== undefined && (
        <>
          <div style={{ display: 'flex', gap: 2, padding: '2px 6px 0', borderBottom: '1px solid var(--dsw-alias-border-l3)', flex: 'none' }}>
            {sections.map((id) => (
              <div key={id} onMouseDown={() => setSection(id)} data-dc-section={id}
                style={{ padding: '3px 8px', cursor: 'pointer', fontSize: 12, borderRadius: '6px 6px 0 0', background: section === id ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', color: section === id ? 'var(--dsw-alias-label-primary)' : 'var(--dsw-alias-label-secondary)' }}>
                {t(`connections.section.${id}`)}{count(id)}
              </div>
            ))}
          </div>
          {section === 'data' && description.kind === 'table' && (
            <TableDataView t={t} connectionId={connectionId} database={database} schema={schema} table={table} description={description} />
          )}
          {!(section === 'data' && description.kind === 'table') && (
          <div style={ui.scroll}>
            {section === 'columns' && <ColumnsView t={t} description={description} />}
            {section === 'indexes' && (description.indexes.length === 0
              ? <div style={{ ...ui.muted, padding: 10 }}>{t('connections.table.noIndexes')}</div>
              : <IndexesView t={t} description={description} />)}
            {section === 'foreignKeys' && (description.foreignKeys.length === 0
              ? <div style={{ ...ui.muted, padding: 10 }}>{t('connections.table.noForeignKeys')}</div>
              : <ForeignKeysView t={t} description={description} />)}
            {section === 'ddl' && (ddl === undefined
              ? ddlError !== undefined
                ? <div style={{ ...ui.error, padding: '4px 10px' }} data-dc-ddl-error="">{errorText(ddlError)}</div>
                : <div style={{ ...ui.muted, padding: 10 }}>{t('connections.loading')}</div>
              : (
                <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 10px', flex: 'none' }}>
                    <span style={ui.muted}>{t('connections.table.ddlChars', { n: ddl.length })}</span>
                    <button type="button" style={ui.button} onClick={() => { void copy() }} data-dc-ddl-copy="">{copied ? t('connections.table.copied') : t('connections.table.copyDdl')}</button>
                  </div>
                  <pre data-dc-ddl="" style={{ ...ui.scroll, ...ui.monospace, margin: 0, padding: '0 10px 10px', fontSize: 12, lineHeight: 1.45, whiteSpace: 'pre' }}>{ddl}</pre>
                </div>
              ))}
          </div>
          )}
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
    <table style={tableStyle} data-dc-columns="">
      <thead><tr>
        <th style={th}>#</th><th style={th}>{t('connections.column.name')}</th><th style={th}>{t('connections.column.type')}</th>
        <th style={th}>{t('connections.column.nullable')}</th><th style={th}>{t('connections.column.key')}</th><th style={th}>{t('connections.column.default')}</th>
        <th style={th}>{t('connections.column.extra')}</th><th style={th}>{t('connections.column.comment')}</th>
      </tr></thead>
      <tbody>
        {description.columns.map((column) => (
          <tr key={column.name} data-dc-column={column.name}>
            <td style={{ ...td, color: 'var(--dsw-alias-label-tertiary)' }}>{column.ordinal}</td>
            <td style={{ ...td, ...ui.monospace }}>{column.name}</td>
            <td style={{ ...td, ...ui.monospace }}>{column.type}</td>
            <td style={td}>{column.nullable ? t('connections.column.yes') : t('connections.column.no')}</td>
            <td style={{ ...td, ...ui.monospace }}>{keyLabel(description, column)}</td>
            <td style={{ ...td, ...ui.monospace, color: 'var(--dsw-alias-label-secondary)' }} title={column.defaultValue ?? ''}>{column.defaultValue ?? ''}</td>
            <td style={{ ...td, color: 'var(--dsw-alias-label-secondary)' }}>{column.extra}</td>
            <td style={{ ...td, ...ellipsis, color: 'var(--dsw-alias-label-secondary)' }} title={column.comment}>{column.comment}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function IndexesView(props: { readonly t: Translate; readonly description: TableDescription }): ReactNode {
  const { t, description } = props
  return (
    <table style={tableStyle} data-dc-indexes="">
      <thead><tr>
        <th style={th}>{t('connections.index.name')}</th><th style={th}>{t('connections.index.kind')}</th><th style={th}>{t('connections.index.method')}</th>
        <th style={th}>{t('connections.index.columns')}</th><th style={th}>{t('connections.index.comment')}</th>
      </tr></thead>
      <tbody>
        {description.indexes.map((index) => (
          <tr key={index.name} data-dc-index={index.name}>
            <td style={{ ...td, ...ui.monospace }}>{index.name}</td>
            <td style={td}>{t(`connections.index.${index.kind}`)}</td>
            <td style={td}>{index.method}</td>
            <td style={{ ...td, ...ui.monospace }}>{index.columns.join(', ')}</td>
            <td style={{ ...td, ...ellipsis, color: 'var(--dsw-alias-label-secondary)' }} title={index.comment}>{index.comment}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function ForeignKeysView(props: { readonly t: Translate; readonly description: TableDescription }): ReactNode {
  const { t, description } = props
  return (
    <table style={tableStyle} data-dc-foreign-keys="">
      <thead><tr>
        <th style={th}>{t('connections.foreignKey.name')}</th><th style={th}>{t('connections.foreignKey.columns')}</th><th style={th}>{t('connections.foreignKey.references')}</th>
      </tr></thead>
      <tbody>
        {description.foreignKeys.map((key) => (
          <tr key={key.name} data-dc-foreign-key={key.name}>
            <td style={{ ...td, ...ui.monospace }}>{key.name}</td>
            <td style={{ ...td, ...ui.monospace }}>{key.columns.join(', ')}</td>
            <td style={{ ...td, ...ui.monospace }}>{key.referencesDatabase}.{key.referencesTable} ({key.referencedColumns.join(', ')})</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}
