/** Connection manifest form (create / edit): fields, secrets and options all come from the product manifest; secrets go only through the dedicated save call. */
import { useEffect, useState, type ReactNode } from 'react'
import type { JsonObject, JsonValue, LocalizedText, ProductManifest, SecretSlotSpec } from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionColor, ConnectionId, ConnectionSaveInput, ConnectionTestResult, ConnectionView, DriverCatalogView, DriverPackView, DriverProductView } from '../../shared/types.ts'
import { toUiError, type UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { fieldVisible } from '../../shared/field-visibility.ts'
import { useWorkbench } from './bridge.ts'
import {
  defaultOptions, localized, manifestFieldIssues, manifestFor, planSecrets, secretSlotIssues, secretSourceOf,
  type SecretDraft, type SecretSource,
} from './helpers.ts'
import { EnvTag, errorText, Modal, ui } from './ui.tsx'

function colorOptions(): readonly { readonly id: ConnectionColor; readonly label: string; readonly title: string }[] {
  return [
    { id: 'business', label: t('蓝'), title: t('蓝') }, { id: 'success', label: t('绿'), title: t('绿') }, { id: 'warn', label: t('琥珀'), title: t('琥珀') },
    { id: 'error', label: t('红'), title: t('红') }, { id: 'neutral', label: t('无'), title: t('无') },
  ]
}

function fieldText(label: LocalizedText | undefined): string { return localized(label, 'zh') }

export interface ConnectionDraft {
  readonly id?: ConnectionId
  readonly name: string
  readonly driverId: string
  readonly productId: string
  readonly options: JsonObject
  readonly secrets: Record<string, string>
  readonly secretSource: Record<string, 'record' | 'env' | 'none'>
  readonly envRefs: Record<string, string>
  readonly readOnly: boolean
  readonly environment: string
  readonly color: ConnectionColor
}

function firstProduct(drivers: DriverCatalogView): { driverId: string; productId: string; manifest: ProductManifest } | undefined {
  for (const pack of drivers.packs) for (const product of pack.products) return { driverId: pack.id, productId: product.manifest.id, manifest: product.manifest }
  return undefined
}

/**
 * The product list grouped by database type (`familyId` is the product id: a JDBC pack built for a
 * built-in database carries the native pack's product id): the native connection first, then its
 * JDBC variants newest driver first; the catalog order otherwise.
 */
export function productOptions(drivers: DriverCatalogView): { readonly family: string; readonly label: LocalizedText; readonly entries: { readonly pack: DriverPackView; readonly product: DriverProductView }[] }[] {
  const groups = new Map<string, { family: string; label: LocalizedText; entries: { pack: DriverPackView; product: DriverProductView }[] }>()
  for (const pack of drivers.packs) {
    for (const product of pack.products) {
      const family = product.manifest.id
      const group = groups.get(family) ?? { family, label: product.manifest.label, entries: [] }
      // The native pack names the family (a JDBC pack's label says "(JDBC)").
      if (pack.source === undefined) group.label = product.manifest.label
      group.entries.push({ pack, product })
      groups.set(family, group)
    }
  }
  return [...groups.values()].map((group) => ({
    ...group,
    entries: [...group.entries].sort((a, b) => (a.pack.source === undefined ? -1 : b.pack.source === undefined ? 1 : b.pack.version.localeCompare(a.pack.version, undefined, { numeric: true }))),
  }))
}

export function blankDraft(drivers: DriverCatalogView): ConnectionDraft {
  const first = firstProduct(drivers)
  return { name: '', driverId: first?.driverId ?? '', productId: first?.productId ?? '', options: defaultOptions(first?.manifest), secrets: {}, secretSource: {}, envRefs: {}, readOnly: false, environment: '', color: 'neutral' }
}

function draftOf(connection: ConnectionView): ConnectionDraft {
  const secretSource: Record<string, 'record' | 'env' | 'none'> = {}
  for (const status of connection.secretStatus) secretSource[status.slot] = secretSourceOf(status)
  return {
    id: connection.id, name: connection.name, driverId: connection.driverId, productId: connection.productId, options: connection.options,
    secrets: {}, secretSource, envRefs: {}, readOnly: connection.readOnly, environment: connection.environment ?? '', color: connection.color,
  }
}

/** The form draft keeps 「无密码」 apart from the two bound sources; `SecretDraft` carries it as a flag map. */
function secretDraftOf(draft: ConnectionDraft): SecretDraft {
  const source: Record<string, SecretSource> = {}
  const none: Record<string, true> = {}
  for (const [slot, value] of Object.entries(draft.secretSource)) {
    if (value === 'none') none[slot] = true
    else source[slot] = value
  }
  return { source, values: draft.secrets, refs: draft.envRefs, none }
}

export function ManifestForm({ editing, onClose }: {
  readonly editing?: ConnectionView
  readonly onClose: () => void
}): ReactNode {
  const { commands, stores } = useWorkbench()
  const drivers = useStoreSelector(stores.connections.store, (state) => state.drivers)
  const [draft, setDraft] = useState<ConnectionDraft>(() => (editing === undefined ? blankDraft(drivers) : draftOf(editing)))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<UiError>()
  const [testResult, setTestResult] = useState<ConnectionTestResult>()
  const manifest = manifestFor(drivers, draft.driverId, draft.productId)
  const fieldIssues = manifest === undefined ? [] : manifestFieldIssues(manifest, draft.options)
  const issueOf = (key: string): string | undefined => fieldIssues.find((issue) => issue.field === key)?.message
  const secretDraft = secretDraftOf(draft)
  const fresh = editing === undefined
  const existingSecrets = editing?.secretStatus ?? []
  const endpointChanged = editing !== undefined && (
    editing.driverId !== draft.driverId || editing.productId !== draft.productId
    || JSON.stringify(editing.options) !== JSON.stringify(draft.options)
  )
  const secretPlan = manifest === undefined ? undefined : planSecrets(manifest.secretSlots, secretDraft, existingSecrets, fresh, endpointChanged)
  const secretIssues = manifest === undefined || secretPlan === undefined
    ? []
    : secretSlotIssues(manifest.secretSlots, secretDraft, existingSecrets, secretPlan, fresh, endpointChanged)
  const secretIssueOf = (key: string): string | undefined => secretIssues.find((issue) => issue.field === `secret:${key}`)?.message
  const driverMissing = editing !== undefined && editing.driverInstalled === false
  const selectableFields = manifest === undefined ? [] : manifest.fields.filter((field) => fieldVisible(manifest, field, draft.options))

  // The driver catalog can arrive after the form opens (bootstrap retry): pick the first product then.
  useEffect(() => {
    if (draft.driverId !== '' || draft.productId !== '') return
    const first = firstProduct(drivers)
    if (first !== undefined) setDraft({ ...draft, driverId: first.driverId, productId: first.productId, options: defaultOptions(first.manifest) })
  }, [drivers, draft])

  const patch = (next: Partial<ConnectionDraft>): void => { setError(undefined); setTestResult(undefined); setDraft({ ...draft, ...next }) }
  const selectProduct = (value: string): void => {
    const [driverId = '', productId = ''] = value.split('::')
    const next = manifestFor(drivers, driverId, productId)
    setError(undefined); setTestResult(undefined)
    setDraft({ ...draft, driverId, productId, options: defaultOptions(next), secrets: {}, secretSource: {}, envRefs: {} })
  }
  const setOption = (key: string, next: JsonValue | undefined): void => {
    const options = { ...draft.options }
    if (next === undefined) delete options[key]; else options[key] = next
    patch({ options })
  }

  const save = async (): Promise<void> => {
    if (secretIssues.length > 0) return
    setBusy(true); setError(undefined); setTestResult(undefined)
    try {
      const input: ConnectionSaveInput = {
        ...(draft.id === undefined ? {} : { id: draft.id }), name: draft.name.trim(), driverId: draft.driverId, productId: draft.productId,
        ...(editing === undefined ? {} : { expectedRevision: editing.revision }),
        options: draft.options, readOnly: draft.readOnly, ...(draft.environment.trim() === '' ? {} : { environment: draft.environment.trim() }), color: draft.color,
        ...(secretPlan === undefined || Object.keys(secretPlan.secrets).length === 0 ? {} : { secrets: secretPlan.secrets }),
        ...(secretPlan === undefined || secretPlan.clearSecrets.length === 0 ? {} : { clearSecrets: secretPlan.clearSecrets }),
        ...(secretPlan?.secretBindings === undefined ? {} : { secretBindings: secretPlan.secretBindings }),
      }
      await commands.connections.save(input)
      onClose()
    } catch (cause) { setError(toUiError(cause)) } finally { setBusy(false) }
  }

  const test = async (): Promise<void> => {
    setBusy(true); setError(undefined); setTestResult(undefined)
    try {
      const secrets: Record<string, string> = {}
      for (const slot of manifest?.secretSlots ?? []) if ((draft.secretSource[slot.key] ?? 'record') === 'record' && (draft.secrets[slot.key] ?? '') !== '') secrets[slot.key] = draft.secrets[slot.key]!
      const result = await commands.connections.test({ ...(draft.id === undefined ? {} : { id: draft.id }), driverId: draft.driverId, productId: draft.productId, options: draft.options, secrets, readOnly: draft.readOnly })
      setTestResult(result)
    } catch (cause) { setError(toUiError(cause)) } finally { setBusy(false) }
  }

  const fieldRow = (label: string, control: ReactNode, required = false, hint?: string, issue?: string): ReactNode => (
    <div key={label}>
      <div style={{ ...ui.row, alignItems: 'flex-start' }}>
        <span className="dc-label" style={{ width: 108, paddingTop: 6 }}>{label}{required && <span style={ui.required}> *</span>}</span>
        <div style={{ flex: 1, minWidth: 0 }}>{control}</div>
      </div>
      {hint !== undefined && hint !== '' && <div className="dc-muted" style={{ paddingLeft: 116 }}>{hint}</div>}
      {issue !== undefined && issue !== '' && <div className="dc-error" role="alert" style={{ paddingLeft: 116 }} data-dc-field-error="">{issue}</div>}
    </div>
  )

  return (
    <Modal title={editing === undefined ? t('新建连接') : t('编辑连接')} onClose={() => { if (!busy) onClose() }} wide>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {fieldRow(t('名称'), <input className="dc-input" data-dc-modal-autofocus="" aria-label={t('连接名称')} value={draft.name} onChange={(event) => patch({ name: event.target.value })} />, true)}
        {fieldRow(t('产品'), (
          <select className="dc-input" aria-label={t('数据库产品')} value={`${draft.driverId}::${draft.productId}`} disabled={editing !== undefined || drivers.packs.length === 0} onChange={(event) => selectProduct(event.target.value)}>
            {productOptions(drivers).map((group) => group.entries.length === 1 && group.entries[0]?.pack.source === undefined
              ? <option key={`${group.entries[0].pack.id}::${group.entries[0].product.manifest.id}`} value={`${group.entries[0].pack.id}::${group.entries[0].product.manifest.id}`}>{fieldText(group.entries[0].product.manifest.label)} · {group.entries[0].pack.id}/{group.entries[0].pack.version}</option>
              : (
                <optgroup key={group.family} label={`${fieldText(group.label)} (${group.family})`}>
                  {group.entries.map(({ pack, product }) => <option key={`${pack.id}::${product.manifest.id}`} value={`${pack.id}::${product.manifest.id}`} data-dc-product-option={pack.source?.kind ?? 'native'}>{fieldText(product.manifest.label)} · {pack.id}/{pack.version}</option>)}
                </optgroup>
              ))}
          </select>
        ), true)}
        {driverMissing && <div className="dc-error">{t('该连接引用的驱动未安装。可改名/删除/导出，但不能测试或打开；选项与凭据不能修改。')}</div>}
        {manifest === undefined && <div className="dc-muted">{t('没有可用的产品 manifest。')}</div>}
        {manifest !== undefined && (
          <>
            {selectableFields.map((field) => {
              const value = draft.options[field.key]
              const disabled = driverMissing === true
              const issue = issueOf(field.key)
              const common = { disabled, 'aria-label': fieldText(field.label), 'aria-invalid': issue !== undefined ? true : undefined }
              if (field.kind === 'enum') return fieldRow(fieldText(field.label), (
                <select className="dc-input" {...common} value={typeof value === 'string' ? value : ''} onChange={(event) => setOption(field.key, event.target.value)}>
                  {field.options?.map((option) => <option key={option.value} value={option.value}>{fieldText(option.label)}</option>)}
                </select>
              ), field.required === true, fieldText(field.help), issue)
              if (field.kind === 'boolean') return (
                <label key={field.key} style={{ ...ui.row, marginLeft: 116 }} className="dc-check">
                  <input type="checkbox" disabled={disabled} checked={value === true} onChange={(event) => setOption(field.key, event.target.checked)} />
                  <span>{fieldText(field.label)}</span>
                </label>
              )
              if (field.kind === 'integer') return fieldRow(fieldText(field.label), (
                <input className="dc-input" {...common} type="number" min={field.min} max={field.max} value={typeof value === 'number' ? value : ''} placeholder={field.placeholder} onChange={(event) => setOption(field.key, event.target.value === '' ? undefined : Number(event.target.value))} />
              ), field.required === true, fieldText(field.help), issue)
              if (field.kind === 'keyValue') return fieldRow(fieldText(field.label), (
                <input className="dc-input dc-mono" {...common} defaultValue={value === undefined ? '' : JSON.stringify(value)} placeholder={field.placeholder} onChange={(event) => { try { setOption(field.key, JSON.parse(event.target.value) as JsonValue) } catch { /* keep typing */ } }} />
              ), field.required === true, fieldText(field.help), issue)
              return fieldRow(fieldText(field.label), (
                <input className="dc-input" {...common} type={field.kind === 'url' ? 'url' : 'text'} value={typeof value === 'string' ? value : ''} placeholder={field.placeholder} onChange={(event) => setOption(field.key, event.target.value === '' ? undefined : event.target.value)} />
              ), field.required === true, fieldText(field.help), issue)
            })}
            {manifest.secretSlots.map((slot: SecretSlotSpec) => {
              const source = draft.secretSource[slot.key] ?? 'record'
              const status = editing?.secretStatus.find((candidate) => candidate.slot === slot.key)
              const issue = secretIssueOf(slot.key)
              return (
                <div key={`secret-${slot.key}`}>
                  <div style={{ ...ui.row, alignItems: 'flex-start' }}>
                    <span className="dc-label" style={{ width: 108, paddingTop: 6 }}>{fieldText(slot.label)}{slot.required && <span style={ui.required}> *</span>}</span>
                    <div style={{ flex: 1, minWidth: 0, display: 'flex', gap: 6 }}>
                      <select className="dc-input" style={{ width: 98, flex: 'none' }} disabled={driverMissing} aria-label={t('{label}来源', { label: fieldText(slot.label) })} aria-invalid={issue !== undefined ? true : undefined} value={source} onChange={(event) => patch({ secretSource: { ...draft.secretSource, [slot.key]: event.target.value as 'record' | 'env' | 'none' } })}>
                        <option value="record">{t('凭据保存')}</option><option value="env">{t('环境变量')}</option>{!slot.required && <option value="none">{t('无密码')}</option>}
                      </select>
                      {source === 'none' && <span className="dc-muted" style={{ alignSelf: 'center' }} data-dc-secret-none="">{t('不保存凭据（密码为空）')}</span>}
                      {source === 'none' ? null : source === 'record'
                        ? <input className="dc-input" style={{ flex: 1 }} disabled={driverMissing} type="password" autoComplete="new-password" aria-label={fieldText(slot.label)} aria-invalid={issue !== undefined ? true : undefined} placeholder={status?.configured === true && status.source === 'record' ? t('留空保留现有值，输入则替换') : t('输入凭据值')} value={draft.secrets[slot.key] ?? ''} onChange={(event) => patch({ secrets: { ...draft.secrets, [slot.key]: event.target.value } })} />
                        : <input className="dc-input" style={{ flex: 1 }} disabled={driverMissing} aria-label={t('{label}环境变量名', { label: fieldText(slot.label) })} aria-invalid={issue !== undefined ? true : undefined} placeholder={secretSourceOf(status) === 'env' ? (secretPlan?.lostEnvSlots.includes(slot.key) === true ? t('需重新填写现有环境变量名') : t('留空保留现有环境变量引用')) : t('环境变量名，如 DB_PASSWORD')} value={draft.envRefs[slot.key] ?? ''} onChange={(event) => patch({ envRefs: { ...draft.envRefs, [slot.key]: event.target.value } })} />}
                    </div>
                  </div>
                  <div className="dc-muted" style={{ paddingLeft: 116 }}>{status === undefined ? t('尚未配置凭据') : status.configured ? t('已配置（{source}）', { source: status.source === 'env' ? t('环境变量') : t('凭据记录') }) : t('未配置')}</div>
                  {issue !== undefined && issue !== '' && <div className="dc-error" role="alert" style={{ paddingLeft: 116 }} data-dc-field-error="">{issue}</div>}
                </div>
              )
            })}
          </>
        )}
        {fieldRow(t('环境'), <input className="dc-input" value={draft.environment} placeholder={t('如 prod / uat / dev，可留空')} maxLength={60} onChange={(event) => patch({ environment: event.target.value })} />, false, t('显示在连接列表、工具栏与 AI 面板'))}
        <div style={{ ...ui.row, alignItems: 'center' }}>
          <span className="dc-label" style={{ width: 108 }}>{t('颜色')}</span>
          <div role="radiogroup" aria-label={t('环境颜色')} style={{ display: 'flex', gap: 4 }} data-dc-color-picker="">
            {colorOptions().map((color) => <button key={color.id} type="button" role="radio" className="dc-env-dot" data-dc-color={color.id} aria-checked={draft.color === color.id} title={color.title} aria-label={color.label} onClick={() => patch({ color: color.id })} />)}
          </div>
          {draft.environment.trim() === '' ? <span className="dc-muted">{t('填了环境标签后显示')}</span> : <EnvTag environment={draft.environment.trim()} color={draft.color} />}
        </div>
        <label style={{ ...ui.row, paddingLeft: 108, gap: 6 }}><input type="checkbox" checked={draft.readOnly} onChange={(event) => patch({ readOnly: event.target.checked })} /><span className="dc-muted">{t('只读连接（Host 与 SQL 门禁都会拒绝写）')}</span></label>
        {testResult !== undefined && <div className="dc-ok" role="status" data-dc-test="ok">{t('连接正常 · 服务器 {version} · {probe} ms · 能力 {count} 项', { version: testResult.serverVersion, probe: testResult.probeMs, count: Object.values(testResult.effective.features).filter((feature) => feature.state === 'supported').length })}</div>}
        {error !== undefined && <div className="dc-error" role="alert" data-dc-form-error="">{errorText(error)}</div>}
        <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
          <button type="button" className="dc-btn" onClick={onClose} disabled={busy}>{t('取消')}</button>
          <button type="button" className="dc-btn" onClick={() => void test()} disabled={busy || manifest === undefined || driverMissing || fieldIssues.length > 0 || secretIssues.length > 0}>{t('测试')}</button>
          <button type="button" className="dc-btn dc-btn-primary" onClick={() => void save()} disabled={busy || draft.name.trim() === '' || fieldIssues.length > 0 || secretIssues.length > 0 || (manifest === undefined && editing === undefined)}>{busy ? t('处理中…') : editing === undefined ? t('保存') : t('保存修改')}</button>
        </div>
      </div>
    </Modal>
  )
}
