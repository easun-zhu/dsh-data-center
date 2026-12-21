/**
 * Connection management pane (design §4 连接管理区): list, connect/disconnect, create/edit/delete, test.
 *  - right-click on a row opens the shared context menu (连接 / 断开连接 / 编辑 / 删除; page/contextMenu.ts);
 *  - double-click connects (when needed) and opens the connection's detail tab (库 / 表 / 会话), the way
 *    DBeaver opens a database's contents — connect / edit / delete live in that menu (and in the detail
 *    tab's own header), so the pane has no footer buttons (M3 round 11);
 *  - a click on a row chooses the connection and opens it when it is not open (M3 round 12: choosing is
 *    connecting, the same rule as the toolbar's picker); a right-click only highlights;
 *  - deleting asks first (ConfirmDialog); the typed password goes with the record unless another
 *    connection still names the same credential reference (Host rule, mirrored in the dialog text);
 *  - the pane drags wider and narrower on its right edge, and the footer's button collapses it to a rail
 *    and back (M4 round 13), the way the AI pane does; the geometry lives in the layout store.
 * The create/edit form is a modal portalled to document.body; secrets go straight to the Host. 导出 writes
 * every definition (references, never passwords) to a JSON file; 导入 reads one back through the shared
 * parser and shows 新增 / 覆盖同名 / 无效 per entry before saving (page/ImportDialog.tsx).
 *
 * Validation: the shared rules (src/shared/connection-rules.ts) run locally once the user has pressed
 * Test or Save, for `*` marks and inline errors in the user's language; the Host re-checks everything
 * and an `invalid-request` that names a field is shown under that field instead of in the footer.
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import {
  CONNECTION_COLORS, CONNECTION_FIELDS, ENVIRONMENT_MAX_LENGTH, connectionIssues, requiredConnectionFields, serializeConnections, toConnectionInput,
  type ConnectionColor, type ConnectionField, type ConnectionInput, type ConnectionIssue, type ConnectionView, type Engine, type Flavor, type ObjectHit, type TlsMode,
} from '../../shared/index.ts'
// `connectionTarget` is the context menu's target here; the shared address helper goes by another name.
import { connectionTarget as targetText } from '../../shared/index.ts'
import { CONNECTIONS_RAIL_WIDTH, errorText, filterConnections, toErrorInfo, useStore } from '../stores/index.ts'
import { ui, EnvTag, type Translate } from '../views/index.ts'
import {
  fallbackContextMenu, type OpenContextMenu, type UseContextMenuLike,
} from './contextMenu.ts'
import { ConnectionList } from './ConnectionList.tsx'
import { ObjectSearchResults } from './ObjectSearch.tsx'
import { useWorkbench } from './context.tsx'
import { ImportDialog } from './ImportDialog.tsx'
import { ConfirmDialog, Modal } from '../views/index.ts'
import { SPLITTER_STEP, Splitter } from './Splitter.tsx'

interface FormState {
  name: string; engine: Engine; flavor: Flavor; host: string; port: string; user: string; password: string; database: string; passwordRef: string; tls: TlsMode; readOnly: boolean
  /** M4 round 13: the server needs no password (auth `none`); the credential reference is then not read. */
  noPassword: boolean
  /** M4 round 5 (D27): the environment label ('' = none) and its tint. */
  environment: string; color: ConnectionColor
}

const EMPTY: FormState = { name: '', engine: 'mysql', flavor: 'native', host: '127.0.0.1', port: '3306', user: 'root', password: '', database: '', passwordRef: '', tls: 'unverified', readOnly: false, noPassword: false, environment: '', color: 'neutral' }

/** The well-known port per product, so switching the product in the form moves the port along with it. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = { 'mysql+native': '3306', 'mysql+oceanbase': '2881', 'postgres+native': '5432', 'sqlite+native': '', 'oracle+native': '1521', 'oracle+oceanbase': '2883' }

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
    // The reference is derived from the name and shown read-only (M4 round 13); a record that still carries a
    // hand-written or imported one keeps it. 「无密码」 replaces the old "empty reference" way to say auth none.
    auth: sqlite || form.noPassword ? { kind: 'none' } : { kind: 'env', passwordRef: form.passwordRef.trim() === '' ? refFor(form.name) : form.passwordRef.trim() },
    tls: sqlite ? 'disabled' : form.tls, readOnly: form.readOnly,
    // D27: a blank label is "no environment"; the tint always travels (neutral = none).
    ...(form.environment.trim() === '' ? {} : { environment: form.environment.trim() }),
    color: form.color,
  }
}

function refFor(name: string): string {
  const base = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return `DC_DB_${base || 'CONNECTION'}_PASSWORD`
}

function fromConnection(item: ConnectionView): FormState {
  return {
    ...EMPTY, name: item.name, engine: item.engine, flavor: item.flavor, host: item.host, port: String(item.port), user: item.user, database: item.database,
    passwordRef: item.auth.kind === 'env' ? item.auth.passwordRef : '', noPassword: item.auth.kind !== 'env', tls: item.tls, readOnly: item.readOnly,
    environment: item.environment, color: item.color,
  }
}

/** Locale keys of the labels a field is shown with; rules without one read fine on their own. */
const LABEL_KEYS: Partial<Record<ConnectionField, string>> = {
  name: 'connections.name', engine: 'connections.engine', host: 'connections.host', port: 'connections.port', user: 'connections.user',
  database: 'connections.database', 'auth.passwordRef': 'connections.passwordRef', tls: 'connections.tls', environment: 'connections.environment', color: 'connections.color',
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

  /** The DOM ids that tie a control to its label and its error text (M4 round 9: real `<label for>`, `aria-describedby`, `role="alert"`). */
  const fieldId = (key: ConnectionField | 'password'): string => `dc-field-${key.replace('.', '-')}`
  const errorNodes = (keys: readonly (ConnectionField | 'password')[]): readonly { readonly key: ConnectionField | 'password'; readonly text: string }[] => keys.flatMap((key) => {
    if (hostIssue?.field === key) return [{ key, text: hostIssue.text }]
    const issue = issues.find((candidate) => candidate.field === key)
    return issue === undefined ? [] : [{ key, text: connectionIssueText(t, issue) }]
  })
  const errorsOf = (keys: readonly (ConnectionField | 'password')[]): ReactNode => errorNodes(keys).map((error) => (
    <div key={error.key} id={`${fieldId(error.key)}-error`} role="alert" className="dc-error" style={{ ...ui.fieldError }} data-dc-field-error={error.key}>{error.text}</div>
  ))
  /** One form row: label (with `*` for required fields, tied to the first key's control), control, then the inline errors of `keys` under it. */
  const field = (keys: readonly (ConnectionField | 'password')[], label: string, node: ReactNode): ReactNode => {
    return (
      <div>
        <div style={ui.row}>
          <label className="dc-label" htmlFor={fieldId(keys[0]!)}>{label}{star(keys)}</label>
          {node}
        </div>
        {errorsOf(keys)}
      </div>
    )
  }
  const required = (key: ConnectionField | 'password'): boolean => (requiredConnectionFields(form.engine) as readonly string[]).includes(key)
  const star = (keys: readonly (ConnectionField | 'password')[]): ReactNode => (keys.some(required) ? <span style={ui.required} aria-hidden="true"> *</span> : null)
  const inputProps = (key: ConnectionField | 'password') => ({
    id: fieldId(key),
    'data-dc-field': key,
    'aria-required': required(key),
    'aria-invalid': errorNodes([key]).length > 0,
    'aria-describedby': errorNodes([key]).length === 0 ? undefined : `${fieldId(key)}-error`,
  })

  return (
    <Modal title={editingId === undefined ? t('connections.newTitle') : t('connections.editTitle')} onClose={onClose}>
      <div ref={formRef} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {field(['name'], t('connections.name'), <input className="dc-input" value={form.name} data-dc-modal-autofocus="" {...inputProps('name')}
          onChange={(e) => patch({ name: e.target.value, passwordRef: form.passwordRef === '' || form.passwordRef === refFor(form.name) ? refFor(e.target.value) : form.passwordRef })} />)}
        {field(['engine'], t('connections.engine'), (
          <select className="dc-input" value={`${form.engine}+${form.flavor}`} data-dc-engine="" onChange={(e) => {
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
            <option value="oracle+oceanbase">OceanBase (Oracle)</option>
          </select>
        ))}
        {form.engine === 'oracle' && form.flavor === 'oceanbase' && (
          /* M4 round 13: how an OceanBase Oracle-mode tenant is addressed; the OBProxy port is the default. */
          <div className="dc-muted" style={{ padding: '0 0 2px' }} data-dc-ob-oracle-note="">{t('connections.obOracleHint')}</div>
        )}
        {form.engine === 'sqlite' ? (
          /* SQLite: the database file is the whole target (DBeaver's model); no host, port, user, password or TLS. */
          field(['database'], t('connections.databaseFile'), <input className="dc-input dc-mono" value={form.database} placeholder={t('connections.databaseFileHint')} onChange={(e) => patch({ database: e.target.value })} {...inputProps('database')} data-dc-sqlite-path="" />)
        ) : (
          <>
        {/* Host and port share one row; the port box is a fixed 88px so five digits always show (M0 UI round 3). */}
        {field(['host', 'port'], t('connections.host'), (
          <div style={{ display: 'flex', flex: 1, minWidth: 0, alignItems: 'center', gap: 8 }}>
            <input className="dc-input" value={form.host} onChange={(e) => patch({ host: e.target.value })} {...inputProps('host')} />
            <label className="dc-label" style={{ width: 'auto' }} htmlFor={fieldId('port')}>{t('connections.port')}{star(['port'])}</label>
            <input className="dc-input" style={{ flex: 'none', width: 88 }} value={form.port} inputMode="numeric" maxLength={5}
              onChange={(e) => patch({ port: e.target.value.replace(/\D/g, '').slice(0, 5) })} {...inputProps('port')} />
          </div>
        ))}
        {field(['user'], t('connections.user'), <input className="dc-input" value={form.user} onChange={(e) => patch({ user: e.target.value })} {...inputProps('user')} />)}
        {field(['password', 'auth.passwordRef'], t('connections.password'), (
          <div style={{ display: 'flex', flex: 1, minWidth: 0, alignItems: 'center', gap: 8 }}>
            <input className="dc-input" type="password" style={{ flex: 1, minWidth: 0 }} value={form.password} autoComplete="off" disabled={form.noPassword}
              placeholder={editingId === undefined ? t('connections.passwordHint', { ref: form.passwordRef.trim() === '' ? 'DC_DB_…_PASSWORD' : form.passwordRef.trim() }) : t('connections.passwordKeep')}
              onChange={(e) => patch({ password: e.target.value, ...(e.target.value === '' ? {} : { noPassword: false }) })} {...inputProps('password')} />
            {/* M4 round 13: a server that needs no password — the one thing the hidden reference used to express by being empty. */}
            <label className="dc-grid-check" style={{ flex: 'none' }} title={t('connections.noPasswordHint')} data-dc-no-password-label="">
              <input type="checkbox" checked={form.noPassword} onChange={(e) => patch({ noPassword: e.target.checked, ...(e.target.checked ? { password: '' } : {}) })} data-dc-no-password="" />
              {t('connections.noPassword')}
            </label>
          </div>
        ))}
        {field(['database'], form.engine === 'oracle' ? t('connections.service') : t('connections.database'), <input className="dc-input" value={form.database} placeholder={form.engine === 'oracle' ? t('connections.serviceHint') : t('connections.databaseHint')} onChange={(e) => patch({ database: e.target.value })} {...inputProps('database')} data-dc-database-field="" />)}
        {/* The reference is information, not a field (M4 round 13): derived from the name, the password follows it on a rename (Host). */}
        <div style={ui.row}>
          <span className="dc-label">{t('connections.passwordRef')}</span>
          <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
            <code className="dc-mono dc-sm" style={{ overflowWrap: 'anywhere' }} data-dc-field="auth.passwordRef" data-dc-password-ref="">{form.passwordRef.trim() === '' ? refFor(form.name) : form.passwordRef.trim()}</code>
            <span className="dc-muted">{t('connections.passwordRefHint')}</span>
          </div>
        </div>
        {field(['tls'], t('connections.tls'), (
          <select className="dc-input" value={form.tls} onChange={(e) => patch({ tls: e.target.value as TlsMode })}>
            <option value="unverified">{t('connections.tls.unverified')}</option>
            <option value="verified">{t('connections.tls.verified')}</option>
            <option value="disabled">{t('connections.tls.disabled')}</option>
          </select>
        ))}
          </>
        )}
        {/* D27: the environment label and its tint — shown on the list row, toolbar, AI panel, tool card and approval summary. */}
        {field(['environment'], t('connections.environment'), <input className="dc-input" value={form.environment} placeholder={t('connections.environmentHint')} maxLength={ENVIRONMENT_MAX_LENGTH}
          onChange={(e) => patch({ environment: e.target.value })} {...inputProps('environment')} data-dc-environment="" />)}
        <div>
          <div style={{ ...ui.row, alignItems: 'center' }}>
            <span className="dc-label">{t('connections.color')}</span>
            <div role="radiogroup" aria-label={t('connections.color')} style={{ display: 'flex', gap: 4 }} data-dc-color-picker="">
              {CONNECTION_COLORS.map((color) => (
                <button key={color} type="button" role="radio" className="dc-env-dot" data-dc-color={color} aria-checked={form.color === color}
                  title={t(`connections.color.${color}`)} aria-label={t(`connections.color.${color}`)} onClick={() => patch({ color })} />
              ))}
            </div>
            {form.environment.trim() === '' ? <span className="dc-muted">{t('connections.colorNeedsEnvironment')}</span> : <EnvTag environment={form.environment.trim()} color={form.color} />}
          </div>
          {errorsOf(['color'])}
        </div>
        <label style={ui.row}><input type="checkbox" checked={form.readOnly} onChange={(e) => patch({ readOnly: e.target.checked })} /><span className="dc-muted">{t('connections.readOnly')}</span></label>
        {connections.test.state === 'running' && <div className="dc-muted">{t('connections.testing')}</div>}
        {connections.test.state === 'ok' && (
          <div className="dc-ok" role="status" data-dc-test="ok">
            {connections.test.info.product} {connections.test.info.version}
            {connections.test.info.supported ? '' : ` · ${t('connections.belowFloor', { min: connections.test.info.minimumVersion })}`}
            {' · '}{t('connections.escapes', { mode: connections.test.info.stringEscapes })}
          </div>
        )}
        {connections.test.state === 'error' && (
          <div className="dc-error" role="alert" data-dc-test="error">
            {errorText(connections.test.error)}
            {typeof connections.test.error.details.passwordRef === 'string'
              ? ` — ${t('connections.credentialMissingForm', { ref: connections.test.error.details.passwordRef })}`
              : connections.test.error.code === 'database/auth-failed' ? ` — ${t('connections.authHint')}` : ''}
          </div>
        )}
        {formError !== null && <div className="dc-error" data-dc-form-error="">{formError}</div>}
        <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
          <button type="button" className="dc-btn" onClick={onClose}>{t('connections.cancel')}</button>
          <button type="button" className="dc-btn" onClick={() => { void submit(false) }} disabled={connections.test.state === 'running'}>{t('connections.test')}</button>
          <button type="button" className="dc-btn dc-btn-primary" onClick={() => { void submit(true) }} disabled={connections.saving || connections.test.state === 'running'}>{t('connections.save')}</button>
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
  const layout = useStore(workbench.layout)
  /** The width a drag starts from (M4 round 13): the splitter reports travel since the press. */
  const dragStart = useRef(0)
  // The service hands out a hook-shaped function; call it once, then bind each row with the factory.
  const menu = props.useContextMenu?.() ?? fallbackContextMenu(props.openContextMenu)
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
      workbench.detailNav.forget(deleting.id)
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
  // The search box (D27): filters the rows; ↑ / ↓ move a cursor among them, Enter picks and connects, Esc clears.
  const searching = state.query.trim() !== ''
  const rows = useMemo(() => filterConnections(state.items, state.query), [state.items, state.query])
  const [cursor, setCursor] = useState(0)
  useEffect(() => { setCursor((current) => Math.min(current, Math.max(0, rows.length - 1))) }, [rows])
  // Object search (M4 round 6, D28): the same box, two characters or more, against the working connection; 300 ms after the last keystroke.
  const browseState = useStore(workbench.browse)
  const working = state.items.find((item) => item.id === state.selectedId)
  const workingId = working?.id
  const objectQuery = state.query.trim()
  const objectSearch = workingId === undefined ? null : browseState[workingId]?.search ?? null
  useEffect(() => {
    if (workingId === undefined || objectQuery.length < 2) {
      if (workingId !== undefined) workbench.browse.clearSearch(workingId)
      return
    }
    const timer = setTimeout(() => { void workbench.browse.searchObjects(workingId, objectQuery) }, 300)
    return () => { clearTimeout(timer) }
  }, [workingId, objectQuery, workbench])
  /** A hit opens in its connection's detail tab: plain = the structure, Alt / ⌘ = the data section. The position is store state (detail-nav), so it lands whether the tab is mounted or not. */
  const openHit = (hit: ObjectHit, event: { readonly altKey: boolean; readonly metaKey: boolean }): void => {
    if (workingId === undefined) return
    workbench.detailNav.showObject(workingId, hit, event.altKey || event.metaKey ? 'data' : 'columns')
    void workbench.openConnection(workingId)
  }
  /** ↑ on the first object hit comes back here; ↓ past the last connection row goes there. */
  const searchRef = useRef<HTMLInputElement>(null)
  const firstObjectStop = (): HTMLElement | null => searchRef.current?.closest('[data-dc-connections]')?.querySelector<HTMLElement>('[data-dc-object-search] [role="option"]') ?? null
  const searchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (event.key === 'ArrowDown' && (rows.length === 0 || cursor >= rows.length - 1)) {
        const stop = firstObjectStop()
        if (stop !== null) { stop.tabIndex = 0; stop.focus(); return }
      }
      if (rows.length === 0) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      setCursor((current) => (current + step + rows.length) % rows.length)
    } else if (event.key === 'Enter') {
      event.preventDefault()
      const hit = rows[cursor]
      if (hit !== undefined) void workbench.connections.activate(hit.id)
    } else if (event.key === 'Escape') {
      event.preventDefault()
      if (state.query !== '') workbench.connections.setQuery('')
      else event.currentTarget.blur()
    }
  }

  const collapsed = layout.connectionsCollapsed
  const expand = (): void => workbench.layout.setConnectionsCollapsed(false)
  return (
    <div className="dc-panel" style={{ width: collapsed ? CONNECTIONS_RAIL_WIDTH : layout.connectionsWidth, flex: 'none', position: 'relative' }} data-dc-connections="" data-dc-connections-collapsed={collapsed ? '' : undefined}>
      {collapsed ? (
        /* The rail (like the AI pane's): the pane's name, and the same button at the bottom to open it again. */
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'space-between', padding: '8px 0 6px', minHeight: 0 }}>
          <button type="button" className="dc-btn dc-btn-ghost" style={{ writingMode: 'vertical-rl', padding: '8px 2px' }} onClick={expand} title={t('connections.expand')} aria-label={t('connections.expand')} data-dc-connections-expand="">{t('connections.title')}</button>
          <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={expand} title={t('connections.expand')} aria-label={t('connections.expand')} data-dc-connections-toggle="">›</button>
        </div>
      ) : (
        <>
      <div className="dc-header" style={{ flexWrap: 'wrap' }}>
        <span style={{ flex: 1 }}>{t('connections.title')}</span>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => setImporting(true)} title={t('connections.import')} data-dc-import-open="">{t('connections.import')}</button>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={exportAll} disabled={state.items.length === 0} title={t('connections.export')} data-dc-export="">{t('connections.export')}</button>
        <button type="button" className="dc-btn dc-btn-ghost" onClick={() => { void workbench.connections.load() }} title={t('connections.reload')} aria-label={t('connections.reload')}>⟳</button>
        <button type="button" className="dc-btn dc-btn-primary" onClick={() => workbench.connections.requestCreate()}>{t('connections.new')}</button>
      </div>
      <div style={{ padding: '6px 10px 0' }}>
        <input
          ref={searchRef} className="dc-input" type="search" value={state.query} placeholder={t('connections.search.placeholder')} aria-label={t('connections.search.placeholder')}
          onChange={(e) => workbench.connections.setQuery(e.target.value)} onKeyDown={searchKeyDown} data-dc-connection-search=""
          style={{ width: '100%', boxSizing: 'border-box' }}
        />
      </div>
      <div style={ui.scroll}>
        {state.phase === 'error' && state.error !== null && <div className="dc-error" style={{ padding: '4px 10px' }} data-dc-connections-error="">{errorText(state.error)}</div>}
        {state.phase === 'ready' && state.items.length === 0 && <div className="dc-muted" style={{ padding: '6px 10px' }}>{t('connections.empty')}</div>}
        {searching && rows.length === 0 && <div className="dc-muted" style={{ padding: '6px 10px' }}>{t('connections.search.none')}</div>}
        <ConnectionList
          t={t} items={rows} selectedId={state.selectedId} cursorId={searching ? rows[cursor]?.id ?? null : null} browse={state.browse}
          triggerProps={menu.getTriggerProps}
          onActivate={(id) => { void workbench.connections.activate(id) }}
          onSelect={(id) => { void workbench.connections.select(id) }}
          onOpen={(id) => { const hit = state.items.find((item) => item.id === id); if (hit !== undefined) void openConnection(hit) }}
        />
        {objectQuery.length >= 2 && workingId !== undefined && (
          objectSearch === null
            ? <div className="dc-muted" style={{ padding: '6px 10px' }} data-dc-object-search-pending="">{t('search.objectsPending', { text: objectQuery })}</div>
            : <ObjectSearchResults t={t} search={objectSearch} connectionId={workingId} engine={working?.engine ?? 'mysql'} onOpen={openHit}
                onBackToSearch={() => { searchRef.current?.focus() }} />
        )}
        {objectQuery.length >= 2 && workingId === undefined && (
          <div className="dc-muted" style={{ padding: '6px 10px' }} data-dc-object-search-noconnection="">{t('search.noConnection')}</div>
        )}
      </div>
      <div style={{ flex: 'none', display: 'flex', justifyContent: 'flex-end', padding: '2px 6px', borderTop: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-connections-footer="">
        <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => workbench.layout.setConnectionsCollapsed(true)} title={t('connections.collapse')} aria-label={t('connections.collapse')} data-dc-connections-toggle="">‹</button>
      </div>
      {/* The right edge drags the width (M4 round 13); the work area's border beside it is the line the pointer follows. */}
      <Splitter orientation="vertical" label={t('connections.resize')} testId="data-dc-connections-splitter"
        style={{ position: 'absolute', top: 0, bottom: 0, right: 0, width: 6, zIndex: 2 }}
        onDragStart={() => { dragStart.current = layout.connectionsWidth }}
        onDrag={(dx) => workbench.layout.setConnectionsWidth(dragStart.current + dx)}
        onStep={(direction) => workbench.layout.setConnectionsWidth(layout.connectionsWidth + direction * SPLITTER_STEP)} />
        </>
      )}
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
          <div className="dc-muted">{credentialNote(deleting)}</div>
          {deleteError !== null && <div className="dc-error" data-dc-delete-error="">{deleteError}</div>}
        </ConfirmDialog>
      )}
      {importing && <ImportDialog t={t} onClose={() => setImporting(false)} />}
    </div>
  )
}
