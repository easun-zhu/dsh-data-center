/**
 * Connection management pane (design §4 连接管理区): list, connect/disconnect, create/edit/delete, test.
 *  - right-click on a row opens the shared context menu (连接 / 断开连接 / 编辑 / 删除; page/contextMenu.ts);
 *  - double-click connects (when needed) and opens the connection's detail tab (库 / 表 / 会话), the way
 *    DBeaver opens a database's contents — connect / edit / delete live in that menu (and in the detail
 *    tab's own header), so the pane has no footer buttons (M3 round 11);
 *  - a click on a row chooses the connection and opens it when it is not open (M3 round 12: choosing is
 *    connecting, the same rule as the toolbar's picker); a right-click only highlights;
 *  - deleting asks first (ConfirmDialog); the typed password goes with the record unless another
 *    connection still names the same credential reference (Host rule, mirrored in the dialog text).
 * The create/edit form is a modal portalled to document.body; secrets go straight to the Host. 导出 writes
 * every definition (references, never passwords) to a JSON file; 导入 reads one back through the shared
 * parser and shows 新增 / 覆盖同名 / 无效 per entry before saving (page/ImportDialog.tsx).
 *
 * Validation: the shared rules (src/shared/connection-rules.ts) run locally once the user has pressed
 * Test or Save, for `*` marks and inline errors in the user's language; the Host re-checks everything
 * and an `invalid-request` that names a field is shown under that field instead of in the footer.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import {
  CONNECTION_FIELDS, connectionIssues, requiredConnectionFields, serializeConnections, toConnectionInput,
  type ConnectionField, type ConnectionInput, type ConnectionIssue, type ConnectionView, type Engine, type Flavor, type TlsMode,
} from '../../shared/index.ts'
// `connectionTarget` is the context menu's target here; the shared address helper goes by another name.
import { connectionTarget as targetText } from '../../shared/index.ts'
import { errorText, toErrorInfo, useStore } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'
import {
  connectionTarget, fallbackContextMenu, type ConnectionMenuTarget, type OpenContextMenu, type UseContextMenuLike,
} from './contextMenu.ts'
import { useWorkbench } from './context.tsx'
import { ImportDialog } from './ImportDialog.tsx'
import { ConfirmDialog, Modal } from './Modal.tsx'

interface FormState {
  name: string; engine: Engine; flavor: Flavor; host: string; port: string; user: string; password: string; database: string; passwordRef: string; tls: TlsMode; readOnly: boolean
}

const EMPTY: FormState = { name: '', engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: '3306', user: 'root', password: '', database: '', passwordRef: '', tls: 'unverified', readOnly: false }

/** The well-known port per product, so switching the product in the form moves the port along with it. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = { 'mysql+native': '3306', 'mysql+oceanbase': '2881', 'postgres+native': '5432', 'sqlite+native': '', 'oracle+native': '1521' }

/** Port text as typed → wire number. An empty field becomes NaN so the shared rules report it as missing, not out of range. */
function portNumber(text: string): number {
  return text.trim() === '' ? Number.NaN : Number(text)
}

function toInput(form: FormState, id?: string): ConnectionInput {
  // SQLite has no server: host / port / user carry nothing and the database field is the file.
  const sqlite = form.engine === 'sqlite'
  return {
    ...(id === undefined ? {} : { id }),
    name: form.name, engine: form.engine, flavor: form.flavor, host: sqlite ? '' : form.host, port: sqlite ? 0 : portNumber(form.port), user: sqlite ? '' : form.user,
    ...(form.database.trim() === '' ? {} : { database: form.database.trim() }),
    auth: sqlite || form.passwordRef.trim() === '' ? { kind: 'none' } : { kind: 'env', passwordRef: form.passwordRef.trim() },
    tls: sqlite ? 'disabled' : form.tls, readOnly: form.readOnly,
  }
}

function refFor(name: string): string {
  const base = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return `DC_DB_${base || 'CONNECTION'}_PASSWORD`
}

function fromConnection(item: ConnectionView): FormState {
  return {
    ...EMPTY, name: item.name, engine: item.engine, flavor: item.flavor, host: item.host, port: String(item.port), user: item.user, database: item.database,
    passwordRef: item.auth.kind === 'env' ? item.auth.passwordRef : '', tls: item.tls, readOnly: item.readOnly,
  }
}

/** Locale keys of the labels a field is shown with; rules without one read fine on their own. */
const LABEL_KEYS: Partial<Record<ConnectionField, string>> = {
  name: 'connections.name', engine: 'connections.engine', host: 'connections.host', port: 'connections.port', user: 'connections.user',
  database: 'connections.database', 'auth.passwordRef': 'connections.passwordRef', tls: 'connections.tls',
}

function isField(value: unknown): value is ConnectionField {
  return typeof value === 'string' && (CONNECTION_FIELDS as readonly string[]).includes(value)
}

/** The shared rule's wording in the user's language: "主机为必填项", "端口必须是 1–65535 之间的整数"… */
export function connectionIssueText(t: Translate, issue: ConnectionIssue): string {
  if (issue.rule !== 'required') return t(`connections.validation.${issue.rule}`)
  const labelKey = LABEL_KEYS[issue.field]
  return t('connections.validation.required', { field: labelKey === undefined ? '' : t(labelKey) })
}

/** `dsh-data-center-connections-2026-12-18.json`; the browser saves it through a temporary object URL. */
function downloadConnections(inputs: readonly ConnectionInput[]): void {
  const blob = new Blob([serializeConnections(inputs)], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = `dsh-data-center-connections-${new Date().toISOString().slice(0, 10)}.json`
  anchor.click()
  URL.revokeObjectURL(url)
}

interface FormProps {
  readonly t: Translate
  readonly initial: FormState
  readonly editingId: string | undefined
  readonly onClose: () => void
}

function ConnectionForm(props: FormProps): ReactNode {
  const { t, initial, editingId, onClose } = props
  const workbench = useWorkbench()
  const connections = useStore(workbench.connections)
  const [form, setForm] = useState<FormState>(initial)
  const [formError, setFormError] = useState<string | null>(null)
  /** Inline checks start only after the first Test/Save press; before that an empty form shows no errors. */
  const [attempted, setAttempted] = useState(false)
  /** An `invalid-request` the Host raised for a named field (a rule the form does not know yet), or the missing credential under `password`. */
  const [hostIssue, setHostIssue] = useState<{ readonly field: ConnectionField | 'password'; readonly text: string } | null>(null)
  const formRef = useRef<HTMLDivElement>(null)
  const patch = (next: Partial<FormState>): void => {
    setFormError(null)
    setHostIssue(null)
    workbench.connections.resetTest()
    setForm((current) => ({ ...current, ...next }))
  }

  useEffect(() => { workbench.connections.resetTest() }, [workbench])

  const password = form.password === '' ? undefined : form.password
  const issues = useMemo<readonly ConnectionIssue[]>(
    () => (attempted ? connectionIssues(toInput(form, editingId), password) : []),
    [attempted, form, editingId, password],
  )

  const focusField = (key: ConnectionField | 'password'): void => {
    formRef.current?.querySelector<HTMLElement>(`[data-dc-field="${key}"]`)?.focus()
  }

  const submit = async (saveOnly: boolean): Promise<void> => {
    const input = toInput(form, editingId)
    // Test dials with the typed password as-is; only Save needs a reference to store it under (Host semantics).
    const blocking = connectionIssues(input, password).filter((issue) => saveOnly || issue.rule !== 'password-needs-ref')
    setAttempted(true)
    setHostIssue(null)
    if (blocking.length > 0) {
      const first = blocking[0]
      if (first !== undefined) focusField(first.field)
      return
    }
    try {
      if (saveOnly) {
        await workbench.connections.save(input, password)
        onClose()
      } else {
        await workbench.connections.test(input, password)
      }
      setFormError(null)
    } catch (error) {
      const info = toErrorInfo(error)
      const field = info.details.field
      if (info.code === 'database/auth-failed' && typeof info.details.passwordRef === 'string') {
        // No password typed and the reference has no value: say so under the password, not "check host and port".
        setHostIssue({ field: 'password', text: t('connections.credentialMissingForm', { ref: info.details.passwordRef }) })
        focusField('password')
      } else if (info.code === 'database/invalid-request' && isField(field)) {
        setHostIssue({ field, text: info.message })
        focusField(field)
      } else {
        setFormError(errorText(info))
      }
    }
  }

  /** One form row: label (with `*` for required fields), control, then the inline errors of `keys` under it. */
  const field = (keys: readonly (ConnectionField | 'password')[], label: string, node: ReactNode): ReactNode => {
    const errors = keys.flatMap((key) => {
      if (hostIssue?.field === key) return [{ key, text: hostIssue.text }]
      const issue = issues.find((candidate) => candidate.field === key)
      return issue === undefined ? [] : [{ key, text: connectionIssueText(t, issue) }]
    })
    return (
      <div>
        <div style={ui.row}>
          <span style={ui.label}>{label}{star(keys)}</span>
          {node}
        </div>
        {errors.map((error) => <div key={error.key} style={{ ...ui.error, ...ui.fieldError }} data-dc-field-error={error.key}>{error.text}</div>)}
      </div>
    )
  }
  const required = (key: ConnectionField | 'password'): boolean => (requiredConnectionFields(form.engine) as readonly string[]).includes(key)
  const star = (keys: readonly (ConnectionField | 'password')[]): ReactNode => (keys.some(required) ? <span style={ui.required} aria-hidden="true"> *</span> : null)
  const inputProps = (key: ConnectionField | 'password') => ({
    'data-dc-field': key,
    'aria-required': required(key),
    'aria-invalid': issues.some((issue) => issue.field === key) || hostIssue?.field === key,
  })

  return (
    <Modal title={editingId === undefined ? t('connections.newTitle') : t('connections.editTitle')} onClose={onClose}>
      <div ref={formRef} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {field(['name'], t('connections.name'), <input style={ui.input} value={form.name} autoFocus {...inputProps('name')}
          onChange={(e) => patch({ name: e.target.value, passwordRef: form.passwordRef === '' || form.passwordRef === refFor(form.name) ? refFor(e.target.value) : form.passwordRef })} />)}
        {field(['engine'], t('connections.engine'), (
          <select style={ui.input} value={`${form.engine}+${form.flavor}`} data-dc-engine="" onChange={(e) => {
            const [engine, flavor] = e.target.value.split('+') as [Engine, Flavor]
            const current = `${form.engine}+${form.flavor}`
            // A port the user did not change from the previous product's default follows the product.
            const port = DEFAULT_PORTS[current] !== undefined && form.port === DEFAULT_PORTS[current] ? (DEFAULT_PORTS[e.target.value] ?? form.port) : form.port
            patch({ engine, flavor, port })
          }}>
            <option value="mysql+native">MySQL</option>
            <option value="mysql+oceanbase">OceanBase (MySQL)</option>
            <option value="postgres+native">PostgreSQL</option>
            <option value="sqlite+native">SQLite</option>
            <option value="oracle+native">Oracle</option>
          </select>
        ))}
        {form.engine === 'sqlite' ? (
          /* SQLite: the database file is the whole target (DBeaver's model); no host, port, user, password or TLS. */
          field(['database'], t('connections.databaseFile'), <input style={{ ...ui.input, ...ui.monospace }} value={form.database} placeholder={t('connections.databaseFileHint')} onChange={(e) => patch({ database: e.target.value })} {...inputProps('database')} data-dc-sqlite-path="" />)
        ) : (
          <>
        {/* Host and port share one row; the port box is a fixed 88px so five digits always show (M0 UI round 3). */}
        {field(['host', 'port'], t('connections.host'), (
          <div style={{ display: 'flex', flex: 1, minWidth: 0, alignItems: 'center', gap: 8 }}>
            <input style={ui.input} value={form.host} onChange={(e) => patch({ host: e.target.value })} {...inputProps('host')} />
            <span style={{ ...ui.label, width: 'auto' }}>{t('connections.port')}{star(['port'])}</span>
            <input style={{ ...ui.input, flex: 'none', width: 88 }} value={form.port} inputMode="numeric" maxLength={5}
              onChange={(e) => patch({ port: e.target.value.replace(/\D/g, '').slice(0, 5) })} {...inputProps('port')} />
          </div>
        ))}
        {field(['user'], t('connections.user'), <input style={ui.input} value={form.user} onChange={(e) => patch({ user: e.target.value })} {...inputProps('user')} />)}
        {field(['password'], t('connections.password'), <input style={ui.input} type="password" value={form.password} autoComplete="off"
          placeholder={editingId === undefined ? t('connections.passwordHint', { ref: form.passwordRef.trim() === '' ? 'DC_DB_…_PASSWORD' : form.passwordRef.trim() }) : t('connections.passwordKeep')}
          onChange={(e) => patch({ password: e.target.value })} {...inputProps('password')} />)}
        {field(['database'], form.engine === 'oracle' ? t('connections.service') : t('connections.database'), <input style={ui.input} value={form.database} placeholder={form.engine === 'oracle' ? t('connections.serviceHint') : t('connections.databaseHint')} onChange={(e) => patch({ database: e.target.value })} {...inputProps('database')} data-dc-database-field="" />)}
        {field(['auth.passwordRef'], t('connections.passwordRef'), <input style={ui.input} value={form.passwordRef} spellCheck={false} onChange={(e) => patch({ passwordRef: e.target.value })} {...inputProps('auth.passwordRef')} />)}
        {field(['tls'], t('connections.tls'), (
          <select style={ui.input} value={form.tls} onChange={(e) => patch({ tls: e.target.value as TlsMode })}>
            <option value="unverified">{t('connections.tls.unverified')}</option>
            <option value="verified">{t('connections.tls.verified')}</option>
            <option value="disabled">{t('connections.tls.disabled')}</option>
          </select>
        ))}
          </>
        )}
        <label style={ui.row}><input type="checkbox" checked={form.readOnly} onChange={(e) => patch({ readOnly: e.target.checked })} /><span style={ui.muted}>{t('connections.readOnly')}</span></label>
        {connections.test.state === 'running' && <div style={ui.muted}>{t('connections.testing')}</div>}
        {connections.test.state === 'ok' && (
          <div style={ui.ok} data-dc-test="ok">
            {connections.test.info.product} {connections.test.info.version}
            {connections.test.info.supported ? '' : ` · ${t('connections.belowFloor', { min: connections.test.info.minimumVersion })}`}
            {' · '}{t('connections.escapes', { mode: connections.test.info.stringEscapes })}
          </div>
        )}
        {connections.test.state === 'error' && (
          <div style={ui.error} data-dc-test="error">
            {errorText(connections.test.error)}
            {typeof connections.test.error.details.passwordRef === 'string'
              ? ` — ${t('connections.credentialMissingForm', { ref: connections.test.error.details.passwordRef })}`
              : connections.test.error.code === 'database/auth-failed' ? ` — ${t('connections.authHint')}` : ''}
          </div>
        )}
        {formError !== null && <div style={ui.error} data-dc-form-error="">{formError}</div>}
        <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
          <button type="button" style={ui.button} onClick={onClose}>{t('connections.cancel')}</button>
          <button type="button" style={ui.button} onClick={() => { void submit(false) }} disabled={connections.test.state === 'running'}>{t('connections.test')}</button>
          <button type="button" style={ui.buttonPrimary} onClick={() => { void submit(true) }} disabled={connections.saving || connections.test.state === 'running'}>{t('connections.save')}</button>
        </div>
      </div>
    </Modal>
  )
}

export interface ConnectionPanelProps {
  readonly t: Translate
  /** Injected into every Slot scope by the context-menu service (`useContextMenu()` → bindings); absent when it is not mounted. */
  readonly useContextMenu?: UseContextMenuLike
  /** Opens the shared popup through the entry's `ctx.contextMenus`; absent when the service is missing. */
  readonly openContextMenu?: OpenContextMenu
}

export function ConnectionPanel(props: ConnectionPanelProps): ReactNode {
  const { t } = props
  const workbench = useWorkbench()
  const state = useStore(workbench.connections)
  // The service hands out a hook-shaped function; call it once, then bind each row with the factory.
  const menu = props.useContextMenu?.() ?? fallbackContextMenu(props.openContextMenu)
  const selected = state.items.find((item) => item.id === state.selectedId)
  const editingId = state.formRequest?.kind === 'edit' ? state.formRequest.id : undefined
  const editing = editingId === undefined ? undefined : state.items.find((item) => item.id === editingId)
  const deleting = state.deleteRequest === null ? undefined : state.items.find((item) => item.id === state.deleteRequest)
  const [deleteBusy, setDeleteBusy] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [importing, setImporting] = useState(false)
  useEffect(() => { if (state.deleteRequest === null) { setDeleteBusy(false); setDeleteError(null) } }, [state.deleteRequest])

  /** DBeaver's double-click: make sure it is connected, then open its contents (库 / 表 / 会话) as a tab. */
  const openConnection = async (item: ConnectionView): Promise<void> => {
    await workbench.openConnection(item.id)
  }
  const confirmDelete = async (): Promise<void> => {
    if (deleting === undefined) return
    setDeleteBusy(true)
    setDeleteError(null)
    try {
      await workbench.connections.remove(deleting.id)
      workbench.editor.closeConnectionTabs(deleting.id)
      workbench.connections.clearRequests()
    } catch (error) {
      setDeleteError(errorText(toErrorInfo(error)))
      setDeleteBusy(false)
    }
  }
  const credentialNote = (item: ConnectionView): string => {
    if (item.auth.kind !== 'env') return t('connections.delete.noSecret')
    if (!item.credentialConfigured) return t('connections.delete.noSecret')
    const ref = item.auth.passwordRef
    const shared = state.items.some((other) => other.id !== item.id && other.auth.kind === 'env' && other.auth.passwordRef === ref)
    return shared ? t('connections.delete.sharedSecret', { ref }) : t('connections.delete.secret', { ref })
  }
  /** Every definition without ids or runtime fields; the shared serializer drops a stray password too. */
  const exportAll = (): void => {
    const inputs = state.items.flatMap((item) => { const input = toConnectionInput(item); return input === undefined ? [] : [input] })
    if (inputs.length > 0) downloadConnections(inputs)
  }

  return (
    <div style={{ ...ui.panel, ...ui.border, width: 240, flex: 'none' }} data-dc-connections="">
      <div style={ui.header}>
        <span style={{ flex: 1 }}>{t('connections.title')}</span>
        <button type="button" style={ui.buttonGhost} onClick={() => setImporting(true)} title={t('connections.import')} data-dc-import-open="">{t('connections.import')}</button>
        <button type="button" style={ui.buttonGhost} onClick={exportAll} disabled={state.items.length === 0} title={t('connections.export')} data-dc-export="">{t('connections.export')}</button>
        <button type="button" style={ui.buttonGhost} onClick={() => { void workbench.connections.load() }} title={t('connections.reload')}>⟳</button>
        <button type="button" style={ui.buttonPrimary} onClick={() => workbench.connections.requestCreate()}>{t('connections.new')}</button>
      </div>
      <div style={ui.scroll}>
        {state.phase === 'error' && state.error !== null && <div style={{ ...ui.error, padding: '4px 10px' }} data-dc-connections-error="">{errorText(state.error)}</div>}
        {state.phase === 'ready' && state.items.length === 0 && <div style={{ ...ui.muted, padding: '6px 10px' }}>{t('connections.empty')}</div>}
        {state.items.map((item) => {
          const target: ConnectionMenuTarget = connectionTarget(item.id, item.name)
          const status = state.browse[item.id]?.state ?? 'disconnected'
          return (
            <div key={item.id} data-dc-connection={item.id} data-dc-connection-state={status}
              {...menu.getTriggerProps(target)}
              onMouseDown={(e) => { void (e.button === 0 ? workbench.connections.activate(item.id) : workbench.connections.select(item.id)) }} onDoubleClick={() => { void openConnection(item) }}
              style={{ padding: '6px 10px', cursor: 'pointer', background: item.id === selected?.id ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', display: 'flex', alignItems: 'flex-start', gap: 6 }}>
              <span data-dc-connection-dot="" style={{ flex: 'none', marginTop: 4, width: 8, height: 8, borderRadius: '50%', ...dotStyle(status) }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {item.name}
                  {item.auth.kind === 'env' && !item.credentialConfigured && <span style={ui.error} title={t('connections.credentialMissing')}> ●</span>}
                  {item.readOnly ? <span style={ui.muted}> · {t('connections.readOnlyShort')}</span> : ''}
                </div>
                <div style={{ ...ui.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {targetText(item)}{status === 'connected' ? ` · ${state.browse[item.id]?.info?.version ?? ''}` : ''}
                </div>
              </div>
            </div>
          )
        })}
      </div>
      {editing !== undefined && (
        <ConnectionForm t={t} initial={fromConnection(editing)} editingId={editing.id} onClose={() => workbench.connections.clearRequests()} />
      )}
      {state.formRequest?.kind === 'create' && (
        <ConnectionForm t={t} initial={EMPTY} editingId={undefined} onClose={() => workbench.connections.clearRequests()} />
      )}
      {deleting !== undefined && (
        <ConfirmDialog title={t('connections.deleteTitle')} confirmLabel={t('connections.delete')} cancelLabel={t('connections.cancel')}
          danger busy={deleteBusy} onConfirm={() => { void confirmDelete() }} onCancel={() => workbench.connections.clearRequests()}>
          <div>{t('connections.deleteBody', { name: deleting.name, target: targetText(deleting) })}</div>
          <div style={ui.muted}>{credentialNote(deleting)}</div>
          {deleteError !== null && <div style={ui.error} data-dc-delete-error="">{deleteError}</div>}
        </ConfirmDialog>
      )}
      {importing && <ImportDialog t={t} onClose={() => setImporting(false)} />}
    </div>
  )
}

function dotStyle(status: string): CSSProperties {
  switch (status) {
    case 'connected': return { background: 'var(--dsw-alias-state-success-primary)' }
    case 'connecting': return { background: 'var(--dsw-alias-label-tertiary)' }
    case 'error': return { background: 'var(--dsw-alias-state-error-primary)' }
    default: return { border: '1px solid var(--dsw-alias-border-l3)' }
  }
}
