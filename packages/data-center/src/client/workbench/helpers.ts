/** Small pure helpers shared by the v2 workbench views. No DOM access, no Node builtins. */
import { displayValue } from '@dsh-data-center/driver-sdk/cells'
import type {
  CellValue, ColumnMetadata, EffectiveCapabilities, FeatureState, JsonObject, JsonValue, LocalizedText, ObjectInfo, ObjectKind,
  PlanTree, ProductManifest, SecretSlotSpec, SessionKillMode,
} from '@dsh-data-center/driver-sdk/wire'
import type { ConnectionView, DriverCatalogView as CatalogView, EditorTabRecord, SecretBinding, SecretStatus, TargetRequest, TransactionView } from '../../shared/types.ts'
import type { CoreFeatureId } from '../../shared/features.ts'
import type { UiError } from '../api.ts'
import { t } from '../i18n.ts'
import { connectionStateOf, type ConnectionsState } from '../store/connectionsStore.ts'
import { fieldVisible, resolvedFieldValue } from '../../shared/field-visibility.ts'
import { addressSummary } from './connection-address.ts'

/** Hard character cap for generated SQL tab titles; the editor strip also caps their rendered width. */
export const SQL_TAB_TITLE_MAX_CHARS = 24

/** Tab title from the first non-empty SQL line, capped without splitting surrogate pairs. */
export function titleOf(text: string, fallback: string): string {
  const line = text.split('\n').find((candidate) => candidate.trim() !== '')?.trim() ?? ''
  return line === '' ? fallback : Array.from(line).slice(0, SQL_TAB_TITLE_MAX_CHARS).join('')
}

/** The real leaf file name of a folder-rooted script path. */
export function scriptNameOf(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash === -1 ? path : path.slice(slash + 1)
}

/** Base tab caption: a bound file always reads as its real file name, never as SQL text. */
export function editorTabName(tab: Pick<EditorTabRecord, 'title' | 'scriptPath'>): string {
  return tab.scriptPath === undefined ? tab.title : scriptNameOf(tab.scriptPath)
}

/** Caption including the save marker; also used for the tab tooltip. */
export function editorTabLabel(tab: Pick<EditorTabRecord, 'title' | 'scriptPath' | 'dirty'>): string {
  const name = editorTabName(tab)
  return tab.dirty === true ? `${name}*` : name
}

/** The SDK's `localized()` lives in the runtime wire module; the browser only imports wire types. */
export function localized(text: LocalizedText | undefined, language = 'zh'): string {
  if (text === undefined) return ''
  if (typeof text === 'string') return text
  return text[language] ?? text.zh ?? text.en ?? Object.values(text)[0] ?? ''
}

export function manifestFor(drivers: CatalogView, driverId: string, productId: string): ProductManifest | undefined {
  const pack = drivers.packs.find((candidate) => candidate.id === driverId)
  const product = pack?.products.find((candidate) => candidate.manifest.id === productId)
  return product?.manifest
}

export function productLabelOf(drivers: CatalogView, driverId: string, productId: string): string {
  const manifest = manifestFor(drivers, driverId, productId)
  if (manifest !== undefined) return localized(manifest.label)
  return `${driverId} / ${productId}`
}

/** The product's manifest icon (inline SVG), when its DriverPack declares one. */
export function productIconOf(drivers: CatalogView, driverId: string, productId: string): string | undefined {
  return manifestFor(drivers, driverId, productId)?.icon
}

/** Mirrors the SDK's registration-time rule, so a stray manifest icon can never become active content in the Client either. */
const UNSAFE_SVG = /<script|\son[a-z]+\s*=|javascript:|<foreignObject|<iframe|<link\b/i

/**
 * The `viewBox` and inner markup of a manifest icon, for the Client to rebuild in its own `<svg>`
 * element (the manifest never sets the size). `undefined` when the markup is unsafe, cannot be
 * parsed, or there is no DOM (tests): the generic database glyph is drawn then.
 */
export function parseIconSvg(svg: string): { readonly viewBox: string; readonly body: string } | undefined {
  if (UNSAFE_SVG.test(svg) || typeof DOMParser === 'undefined') return undefined
  const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml')
  const root = parsed.documentElement
  if (root === null || root.nodeName.toLowerCase() !== 'svg' || parsed.getElementsByTagName('parsererror').length > 0) return undefined
  return { viewBox: root.getAttribute('viewBox') ?? '0 0 16 16', body: root.innerHTML }
}

export function defaultOptions(manifest: ProductManifest | undefined): JsonObject {
  if (manifest === undefined) return {}
  const out: JsonObject = { ...(manifest.defaultOptions ?? {}) }
  for (const field of manifest.fields) {
    if (out[field.key] === undefined && field.default !== undefined) out[field.key] = field.default
  }
  return out
}

/** The namespace a target starts with: the first manifest namespace level read from the connection's options. */
export function namespaceOf(connection: Pick<ConnectionView, 'options'>, manifest: ProductManifest | undefined): string[] {
  const level = manifest?.namespaces[0]
  if (level === undefined) return []
  const value = connection.options[level.key]
  return typeof value === 'string' && value !== '' ? [value] : []
}

/**
 * True when a SQL tab has no namespace to run in while its product requires one. Only products that
 * mark their first namespace level `required` hit this (MySQL / OceanBase MySQL: their `database`
 * option is optional). An empty namespace stays the product default for every other driver. Without
 * this check the statement reaches MySQL with no default database and the server answers
 * ER_NO_DB_ERROR ("No database selected").
 */
export function missingRequiredNamespace(target: TargetRequest | undefined, connection: ConnectionView | undefined, manifest: ProductManifest | undefined): boolean {
  if (target === undefined || connection === undefined || manifest === undefined) return false
  if (manifest.namespaces[0]?.required !== true) return false
  const selected = target.namespace?.[0]
  return (selected === undefined || selected === '') && namespaceOf(connection, manifest).length === 0
}

export function targetKey(target: TargetRequest): string {
  return JSON.stringify([target.connectionId, target.expectedRevision ?? null, target.namespace ?? []])
}

export function targetFromConnection(connection: ConnectionView, drivers: CatalogView): TargetRequest {
  const manifest = manifestFor(drivers, connection.driverId, connection.productId)
  const namespace = namespaceOf(connection, manifest)
  return {
    connectionId: connection.id,
    expectedRevision: connection.revision,
    ...(namespace.length > 0 ? { namespace } : {}),
  }
}

/**
 * The error of the connection's default-target snapshot, but only while the connection itself is
 * connected. A failed catalog read is a warning about the target, never a "connection failed":
 * the row dot keeps the session state and this error is shown beside it.
 */
export function catalogProblemOf(
  connection: ConnectionView, state: Pick<ConnectionsState, 'sessions' | 'connecting' | 'errors'>,
  snapshotErrors: Readonly<Record<string, UiError>>, drivers: CatalogView,
): UiError | undefined {
  if (connectionStateOf(connection, state) !== 'connected') return undefined
  return snapshotErrors[targetKey(targetFromConnection(connection, drivers))]
}

/** One address line for a connection (sidebar rows, status bar, detail headers): manifest roles first, product label last. */
export function connectionAddress(connection: Pick<ConnectionView, 'options' | 'driverId' | 'productId' | 'productLabel'>, drivers: CatalogView): string {
  const manifest = manifestFor(drivers, connection.driverId, connection.productId)
  const fallback = connection.productLabel ?? productLabelOf(drivers, connection.driverId, connection.productId)
  return addressSummary(connection.options, manifest, fallback)
}

export function isSupported(capabilities: EffectiveCapabilities | undefined, id: CoreFeatureId): boolean {
  return capabilities?.features[id]?.state === 'supported'
}

function reasonLabel(reason: string): string {
  switch (reason) {
    case 'unsupported': return t('不支持')
    case 'version': return t('服务器版本不支持')
    case 'privilege': return t('权限不足')
    case 'configuration': return t('未配置')
    case 'probe-failed': return t('能力探测失败')
    default: return reason
  }
}

/** A short Chinese reason for a non-supported feature (undefined when supported). */
export function featureReason(feature: FeatureState | undefined, language = 'zh'): string | undefined {
  if (feature === undefined) return t('尚未探测能力')
  if (feature.state === 'supported') return undefined
  if (feature.state === 'unknown') return t('能力未知（尚未探测）')
  const message = localized(feature.message, language)
  const base = reasonLabel(feature.reason)
  return message === '' || message === base ? base : t('{base}：{message}', { base, message })
}

/**
 * Every catalog object kind in the SDK's declaration order (a local mirror of `OBJECT_KINDS`: the
 * Client imports the wire module as types only, so its value export is not available here).
 */
export const OBJECT_KIND_ORDER: readonly ObjectKind[] = ['table', 'view', 'materialized-view', 'foreign-table', 'sequence', 'trigger', 'type', 'synonym',
  'procedure', 'function', 'package', 'package-body', 'other']

/** Chinese labels for catalog object kinds; unknown kinds keep their raw name. */
export function objectKindLabel(kind: string): string {
  switch (kind) {
    case 'table': return t('表')
    case 'view': return t('视图')
    case 'materialized-view': return t('物化视图')
    case 'foreign-table': return t('外部表')
    case 'sequence': return t('序列')
    case 'trigger': return t('触发器')
    case 'type': return t('类型')
    case 'synonym': return t('同义词')
    case 'procedure': return t('存储过程')
    case 'function': return t('函数')
    case 'package': return t('包')
    case 'package-body': return t('包体')
    case 'other': return t('其他')
    default: return kind
  }
}

/** One-letter glyph for compact object lists (search hits); one distinct letter per kind. */
export function objectKindGlyph(kind: string): string {
  switch (kind) {
    case 'table': return 'T'
    case 'view': return 'V'
    case 'materialized-view': return 'M'
    case 'foreign-table': return 'X'
    case 'sequence': return 'S'
    case 'trigger': return 'G'
    case 'type': return 'Y'
    case 'synonym': return 'N'
    case 'procedure': return 'P'
    case 'function': return 'F'
    case 'package': return 'K'
    case 'package-body': return 'B'
    case 'other': return 'O'
    default: return '?'
  }
}

/** Kinds whose description carries columns (tables and views): data browsing and SQL skeletons apply to them only. */
export function objectKindHasColumns(kind: string): boolean {
  return kind === 'table' || kind === 'view' || kind === 'materialized-view' || kind === 'foreign-table'
}

/** The kinds present in a listing, in declaration order (a kind outside the catalog vocabulary goes last, in arrival order). */
export function objectKindsIn(objects: readonly ObjectInfo[]): readonly string[] {
  const present = new Set(objects.map((object) => object.kind))
  const known = OBJECT_KIND_ORDER.filter((kind) => present.has(kind))
  const extra = [...present].filter((kind) => !(OBJECT_KIND_ORDER as readonly string[]).includes(kind))
  return [...known, ...extra]
}

/* ------------------------------ object facts (driver `details`) ------------------------------ */

function recordOf(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined
}

/** A `details` scalar as display text: non-empty strings and finite numbers (a number stays as the server spelled it). */
function factText(value: JsonValue | undefined): string | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined
  if (typeof value === 'string') return value.trim() === '' ? undefined : value
  return undefined
}

/** `start 1 · step 1 · min 1 · max 999 · cycle`: the facts a sequence's `details` carries (start only where the product reports one). */
function sequenceFact(details: JsonObject): string | undefined {
  const parts: string[] = []
  const start = factText(details.start)
  if (start !== undefined) parts.push(`start ${start}`)
  const step = factText(details.increment) ?? factText(details.incrementBy)
  if (step !== undefined) parts.push(`step ${step}`)
  const min = factText(details.minValue)
  if (min !== undefined) parts.push(`min ${min}`)
  const max = factText(details.maxValue)
  if (max !== undefined) parts.push(`max ${max}`)
  if (typeof details.cycle === 'boolean') parts.push(details.cycle ? 'cycle' : 'nocycle')
  return parts.length === 0 ? undefined : parts.join(' · ')
}

/** `BEFORE INSERT ON t`: timing and event where the product reports them, then the table (a trigger without them reads `ON t`). */
function triggerFact(details: JsonObject): string | undefined {
  const head = [factText(details.timing), factText(details.event)].filter((part): part is string => part !== undefined).join(' ')
  const table = factText(details.table)
  const parts = head === '' ? [] : [head]
  if (table !== undefined) parts.push(`ON ${table}`)
  return parts.length === 0 ? undefined : parts.join(' ')
}

function synonymTargetOf(synonym: Pick<ObjectInfo, 'details'>): { readonly schema?: string; readonly name: string; readonly dbLink?: string } | undefined {
  const target = recordOf(recordOf(synonym.details)?.target)
  const name = factText(target?.name)
  if (target === undefined || name === undefined) return undefined
  const schema = factText(target.schema)
  const dbLink = factText(target.dbLink)
  return { name, ...(schema === undefined ? {} : { schema }), ...(dbLink === undefined ? {} : { dbLink }) }
}

/** `→ SCHEMA.NAME`, with `@dbLink` appended when the synonym points over a database link. */
function synonymFact(synonym: Pick<ObjectInfo, 'details'>): string | undefined {
  const target = synonymTargetOf(synonym)
  if (target === undefined) return undefined
  return `→ ${target.schema === undefined ? target.name : `${target.schema}.${target.name}`}${target.dbLink === undefined ? '' : `@${target.dbLink}`}`
}

/**
 * The one-line fact for an object list row, built only from what the driver put in `details`:
 * sequences (`start · step · min · max · cycle`), triggers (`BEFORE INSERT ON t`), synonyms (`→ SCHEMA.NAME`).
 * undefined for everything else (tables have their comment and row estimate in their own columns).
 */
export function objectFactText(object: Pick<ObjectInfo, 'kind' | 'details'>): string | undefined {
  const details = recordOf(object.details)
  if (details === undefined) return undefined
  switch (object.kind) {
    case 'sequence': return sequenceFact(details)
    case 'trigger': return triggerFact(details)
    case 'synonym': return synonymFact(object)
    default: return undefined
  }
}

/** Where a synonym row leads: the listed object it points to (its real kind), a table reference to describe, or nowhere over a database link. */
export type SynonymJump =
  | { readonly kind: 'object'; readonly object: ObjectInfo }
  | { readonly kind: 'dblink' }

/**
 * The object a click on `synonym` opens. The target is matched against the current listing by name
 * and schema (case-insensitive: products with synonyms fold identifiers) so the real kind is kept;
 * a target in another schema is described as a table reference. A synonym over a database link
 * cannot be jumped to (the product does not describe remote objects).
 */
export function synonymJumpOf(synonym: Pick<ObjectInfo, 'kind' | 'details'>, items: readonly ObjectInfo[]): SynonymJump | undefined {
  if (synonym.kind !== 'synonym') return undefined
  const target = synonymTargetOf(synonym)
  if (target === undefined) return undefined
  if (target.dbLink !== undefined) return { kind: 'dblink' }
  const fold = (text: string | undefined): string => (text ?? '').toLowerCase()
  const listed = items.find((item) => fold(item.name) === target.name.toLowerCase() && fold(item.schema) === fold(target.schema))
  if (listed !== undefined) return { kind: 'object', object: listed }
  return { kind: 'object', object: { kind: 'table', name: target.name, ...(target.schema === undefined ? {} : { schema: target.schema }) } }
}

/** Stable identity of a catalog object reference inside one namespace listing. */
export function objectInfoKey(kind: ObjectKind | string, schema: string | undefined, name: string): string {
  return `${kind}.${schema ?? ''}.${name}`
}

export function formatClock(value: number): string {
  try {
    const date = new Date(value)
    const pad = (n: number): string => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  } catch {
    return String(value)
  }
}

export function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—'
  if (ms < 1000) return `${Math.round(ms)} ms`
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function shortId(id: string, length = 8): string {
  return id.length <= length ? id : `${id.slice(0, length)}…`
}

export function newId(prefix: string): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  const random = cryptoLike?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  return `${prefix}-${random}`
}

/* ------------------------------ table data editor ------------------------------ */

/** Delete on a focused cell: text columns become an empty string (a value of its own), every other type NULL. */
export function clearedCell(column: Pick<ColumnMetadata, 'logicalType'>): CellValue | undefined {
  if (column.logicalType === 'unknown') return undefined
  return column.logicalType === 'text' ? { kind: 'text', value: '' } : { kind: 'null' }
}

/** Why a column cannot be edited (the 🔒 title); undefined for an editable column. */
export function columnLockReason(column: Pick<ColumnMetadata, 'name' | 'editable' | 'generated' | 'identity' | 'logicalType'>, context: {
  /** Columns that locate the row (primary key / rowid / the confirmed unique key). */
  readonly identityColumns: readonly string[]
  /** False until the row identity is settled (a unique key still has to be confirmed). */
  readonly unlocked: boolean
}): string | undefined {
  if (column.generated) return t('生成列：值由数据库计算，不能修改')
  if (column.identity) return t('标识列（自增）：值由数据库生成，不能修改')
  if (context.identityColumns.includes(column.name)) return t('键列：用于定位行，不能修改')
  if (column.logicalType === 'unknown') return t('列类型未知，无法安全编辑')
  if (!column.editable) return t('该列不可编辑（连接只读、对象为视图，或驱动未开放写入）')
  if (!context.unlocked) return t('请先选择用于定位行的唯一键，确认后才能编辑')
  return undefined
}

/** Host edit failures in the user's words; undefined when the raw message is shown as is. */
export function editErrorText(error: { readonly code: string; readonly message: string }): string | undefined {
  const code = error.code
  if (code.endsWith('edit-conflict')) return t('行已被他人修改或删除，本次更改未应用。请点「刷新数据」查看最新行后重试；当前修改仍保留，可重新预览或放弃。')
  if (code.endsWith('approval-stale') || code.endsWith('approval-required')) return t('预览已失效，请重新预览。')
  if (code.endsWith('row-key-required')) return t('请先选择用于定位行的唯一键。')
  if (code.endsWith('row-key-invalid')) return t('所选唯一键已不可用，请重新选择用于定位行的唯一键。')
  if (code.endsWith('policy-denied')) return t('该连接是只读的，不能编辑表数据。')
  if (code.endsWith('table-not-editable')) return t('该对象不可编辑，只能查看。')
  return undefined
}

export type GridKey = 'ArrowLeft' | 'ArrowRight' | 'ArrowUp' | 'ArrowDown' | 'Tab'
export interface GridPosition { readonly row: number; readonly column: number }

/**
 * The cell a navigation key moves to. `stops[row][column]` marks the editable cells of the visible
 * rows. Left / Right stay inside the row; Up / Down keep the column; Tab walks the editable cells in
 * reading order across rows (wrapping at both ends). undefined = stay where you are.
 */
export function moveCell(stops: readonly (readonly boolean[])[], row: number, column: number, key: GridKey, backwards = false): GridPosition | undefined {
  if (stops.length === 0) return undefined
  const inRow = (r: number, from: number, step: 1 | -1): number | undefined => {
    const cells = stops[r] ?? []
    for (let index = from; index >= 0 && index < cells.length; index += step) if (cells[index] === true) return index
    return undefined
  }
  const firstOf = (r: number): number | undefined => inRow(r, 0, 1)
  const lastOf = (r: number): number | undefined => inRow(r, (stops[r]?.length ?? 1) - 1, -1)
  switch (key) {
    case 'ArrowLeft': { const target = inRow(row, column - 1, -1); return target === undefined ? undefined : { row, column: target } }
    case 'ArrowRight': { const target = inRow(row, column + 1, 1); return target === undefined ? undefined : { row, column: target } }
    case 'ArrowUp': { for (let r = row - 1; r >= 0; r -= 1) if (stops[r]?.[column] === true) return { row: r, column }; return undefined }
    case 'ArrowDown': { for (let r = row + 1; r < stops.length; r += 1) if (stops[r]?.[column] === true) return { row: r, column }; return undefined }
    case 'Tab': {
      const step = backwards ? -1 : 1
      const next = inRow(row, column + step, step)
      if (next !== undefined) return { row, column: next }
      for (let offset = 1; offset <= stops.length; offset += 1) {
        const r = (row + step * offset + stops.length * Math.ceil(Math.abs(step * offset) / stops.length + 1)) % stops.length
        const target = backwards ? lastOf(r) : firstOf(r)
        if (target !== undefined) return { row: r, column: target }
      }
      return undefined
    }
  }
}

/** Text-contains filter over the loaded rows (display text, NULL included as the word "NULL"); an empty needle matches all. */
export function rowMatchesFilter(values: readonly (CellValue | undefined)[], needle: string): boolean {
  if (needle === '') return true
  return values.some((cell) => cellTextOf(cell).toLowerCase().includes(needle))
}

export function cellTextOf(cell: CellValue | undefined): string {
  return cell === undefined ? '' : displayValue(cell)
}

/* ------------------------------ object search / list ------------------------------ */

/** Hits grouped by namespace (schema) in arrival order; the Host sorts by name inside a namespace. */
export function groupObjectHits(hits: readonly ObjectInfo[]): readonly { readonly namespace: string; readonly hits: readonly ObjectInfo[] }[] {
  const out: { namespace: string; hits: ObjectInfo[] }[] = []
  for (const hit of hits) {
    const namespace = hit.schema ?? ''
    const group = out.find((candidate) => candidate.namespace === namespace)
    if (group === undefined) out.push({ namespace, hits: [hit] })
    else group.hits.push(hit)
  }
  return out
}

/**
 * The objects a quick filter leaves (name / namespace / kind, words AND, case-insensitive); an
 * empty query leaves the list as it is. `kinds` (when non-empty) keeps only those kinds first, so
 * the type chips and the text filter stack.
 */
export function filterObjects(objects: readonly ObjectInfo[], query: string, kinds?: readonly string[]): readonly ObjectInfo[] {
  const byKind = kinds === undefined || kinds.length === 0 ? objects : objects.filter((object) => kinds.includes(object.kind))
  const words = query.trim().toLowerCase().split(/\s+/).filter((word) => word !== '')
  if (words.length === 0) return byKind
  return byKind.filter((object) => {
    const haystack = `${object.schema ?? ''}.${object.name} ${object.kind} ${objectKindLabel(object.kind)}`.toLowerCase()
    return words.every((word) => haystack.includes(word))
  })
}

/**
 * Which `session.kill` modes the product supports: the legal entries of `limits.modes` of a
 * supported feature. undefined means unknown (feature not supported, not probed, or `limits`
 * without a modes array) — the panel then offers only the mode every product has, `terminate`.
 */
export function sessionKillModesOf(feature: FeatureState | undefined): readonly SessionKillMode[] | undefined {
  if (feature?.state !== 'supported') return undefined
  const limits = feature.limits
  if (limits === null || limits === undefined || typeof limits !== 'object' || Array.isArray(limits)) return undefined
  const modes = (limits as JsonObject).modes
  if (!Array.isArray(modes)) return undefined
  const legal = modes.filter((mode): mode is SessionKillMode => mode === 'cancel' || mode === 'terminate')
  return legal.length === 0 ? undefined : legal
}

/** A database held only in memory (options `path` / `file` = `:memory:`): its data goes away when the session ends. */
export function isMemoryDatabase(options: JsonObject | undefined): boolean {
  if (options === undefined) return false
  return ['path', 'file'].some((key) => {
    const value = options[key]
    return typeof value === 'string' && value.trim() === ':memory:'
  })
}

/* ------------------------------ status bar ------------------------------ */

/** The active tab's transaction that carries a Host error (the active one first, else any of its transactions). */
export function transactionErrorForTab(transactions: readonly TransactionView[], tabId: string | undefined): TransactionView | undefined {
  if (tabId === undefined) return undefined
  const owned = transactions.filter((candidate) => candidate.owner.kind === 'tab' && candidate.owner.id === tabId && candidate.error !== undefined)
  return owned.find((candidate) => candidate.state === 'active') ?? owned[0]
}

/* ------------------------------ connection detail navigation ------------------------------ */

export type DetailSection = 'tables' | 'routines' | 'sessions'
export interface DetailNav {
  readonly namespace: string
  readonly section: DetailSection
  /** The object card shown instead of the list. */
  readonly object?: { readonly kind: string; readonly schema?: string; readonly name: string }
  /** The object's sub tab (columns / indexes / foreignKeys / ddl / data). */
  readonly objectSection?: string
}

/** Layout key remembering where a connection's detail tab was left (namespace, section, object card, sub tab). */
export function detailNavLayoutKey(connectionId: string): string {
  return `detail.nav.${connectionId}`
}

const DETAIL_SECTIONS: readonly string[] = ['tables', 'routines', 'sessions']

export function parseDetailNav(raw: string | undefined): DetailNav | undefined {
  if (raw === undefined || raw === '') return undefined
  try {
    const value = JSON.parse(raw) as Partial<DetailNav> | null
    if (value === null || typeof value !== 'object' || typeof value.namespace !== 'string') return undefined
    const section = DETAIL_SECTIONS.includes(value.section as string) ? value.section as DetailSection : 'tables'
    const object = value.object
    const named = object !== null && typeof object === 'object' && typeof object.name === 'string' && object.name !== '' && typeof object.kind === 'string'
      ? { kind: object.kind, name: object.name, ...(typeof object.schema === 'string' && object.schema !== '' ? { schema: object.schema } : {}) }
      : undefined
    return {
      namespace: value.namespace, section,
      ...(named === undefined ? {} : { object: named }),
      ...(typeof value.objectSection === 'string' && value.objectSection !== '' ? { objectSection: value.objectSection } : {}),
    }
  } catch {
    return undefined
  }
}

export function serializeDetailNav(nav: DetailNav): string {
  return JSON.stringify(nav)
}

/* ------------------------------ connection form ------------------------------ */

export interface FieldIssue { readonly field: string; readonly label: string; readonly message: string }

/**
 * Client mirror of the Host's manifest field validation (`required` / `min` / `max` / `pattern` / `enum`
 * / `kind`), in Chinese for inline errors. `drafts` carries the text of `keyValue` fields the user is
 * still typing, so invalid JSON is reported instead of silently ignored.
 */
export function manifestFieldIssues(manifest: ProductManifest, options: JsonObject, drafts: Readonly<Record<string, string>> = {}): readonly FieldIssue[] {
  const issues: FieldIssue[] = []
  for (const field of manifest.fields) {
    if (!fieldVisible(manifest, field, options)) continue
    const label = localized(field.label)
    const value = resolvedFieldValue(manifest, field, options)
    if (value === undefined || value === null) {
      if (field.required === true) issues.push({ field: field.key, label, message: t('{label}为必填项', { label }) })
      continue
    }
    switch (field.kind) {
      case 'integer':
        if (typeof value !== 'number' || !Number.isInteger(value)) { issues.push({ field: field.key, label, message: t('{label}必须是整数', { label }) }); continue }
        break
      case 'boolean':
        if (typeof value !== 'boolean') { issues.push({ field: field.key, label, message: t('{label}必须是布尔值', { label }) }); continue }
        break
      case 'enum': {
        if (typeof value !== 'string' || field.options?.some((option) => option.value === value) !== true) {
          const options_ = (field.options ?? []).map((option) => localized(option.label)).join(t('、'))
          issues.push({ field: field.key, label, message: t('{label}必须是以下选项之一：{options}', { label, options: options_ }) })
          continue
        }
        break
      }
      case 'keyValue': {
        const draft = drafts[field.key]
        if (draft !== undefined && draft.trim() !== '') {
          let parsed: unknown
          try { parsed = JSON.parse(draft) } catch { issues.push({ field: field.key, label, message: t('{label}不是合法的 JSON', { label }) }); continue }
          if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { issues.push({ field: field.key, label, message: t('{label}必须是 JSON 对象（键值对）', { label }) }); continue }
        } else if (typeof value !== 'object' || Array.isArray(value)) {
          issues.push({ field: field.key, label, message: t('{label}必须是 JSON 对象（键值对）', { label }) })
          continue
        }
        break
      }
      default:
        if (typeof value !== 'string') { issues.push({ field: field.key, label, message: t('{label}必须是文本', { label }) }); continue }
    }
    if (typeof value === 'number') {
      if (field.min !== undefined && value < field.min) issues.push({ field: field.key, label, message: t('{label}不能小于 {min}', { label, min: field.min }) })
      if (field.max !== undefined && value > field.max) issues.push({ field: field.key, label, message: t('{label}不能大于 {max}', { label, max: field.max }) })
    }
    if (typeof value === 'string' && field.pattern !== undefined && field.pattern !== '') {
      let matched = true
      try { matched = new RegExp(field.pattern).test(value) } catch { matched = true }
      if (!matched) issues.push({ field: field.key, label, message: field.placeholder === undefined ? t('{label}格式不正确', { label }) : t('{label}格式不正确，示例：{example}', { label, example: field.placeholder }) })
    }
  }
  return issues
}

export type SecretSource = 'record' | 'env'
/** The form's secret slot state (see `ConnectionDraft`). */
export interface SecretDraft {
  readonly source: Readonly<Record<string, SecretSource>>
  readonly values: Readonly<Record<string, string>>
  readonly refs: Readonly<Record<string, string>>
  /** Slots switched to 「无密码」: neither read nor saved. */
  readonly none: Readonly<Record<string, true>>
}

export interface SecretPlan {
  /** Typed values for the dedicated save call; the Host stores them as credential records. */
  readonly secrets: Readonly<Record<string, string>>
  /** Slots whose binding and credential record are removed (switched to 「无密码」, or an env binding switched to an empty record). */
  readonly clearSecrets: readonly string[]
  /** Sent only when a binding must change wholesale; otherwise the Host keeps the stored bindings. */
  readonly secretBindings?: Readonly<Record<string, SecretBinding>>
  /** Existing env bindings that cannot be re-sent (the Host never echoes the reference) while a wholesale replace is needed. */
  readonly lostEnvSlots: readonly string[]
}

export function secretSourceOf(status: SecretStatus | undefined): SecretSource {
  // A missing value on a non-writable slot is an unresolved env binding: the Host never echoes
  // the reference, but the binding still exists and must stay selectable as env.
  return status?.source === 'env' || (status?.source === 'missing' && status.writable === false) ? 'env' : 'record'
}

function currentSecretSource(status: SecretStatus | undefined): 'none' | SecretSource {
  if (status === undefined) return 'none'
  if (status.source === 'record') return 'record'
  return secretSourceOf(status) === 'env' ? 'env' : 'none'
}

/**
 * What the save call carries for the secret slots. Typed record values and 「无密码」 removals go
 * through `secrets` / `clearSecrets` (merged by the Host); `secretBindings` replaces every binding at
 * once, so it is only sent when an env binding is new or changed.
 */
export function planSecrets(
  slots: readonly SecretSlotSpec[], draft: SecretDraft, existing: readonly SecretStatus[], fresh: boolean, endpointChanged = false,
): SecretPlan {
  const secrets: Record<string, string> = {}
  const clearSecrets: string[] = []
  const lostEnvSlots: string[] = []
  const desiredOf = (slot: SecretSlotSpec): 'none' | SecretSource => (draft.none[slot.key] === true ? 'none' : (draft.source[slot.key] ?? 'record'))
  const currentOf = (slot: SecretSlotSpec): 'none' | SecretSource => currentSecretSource(existing.find((candidate) => candidate.slot === slot.key))
  for (const slot of slots) {
    const desired = desiredOf(slot)
    if (desired === 'none') { if (!endpointChanged && currentOf(slot) !== 'none') clearSecrets.push(slot.key); continue }
    if (desired === 'record') {
      const value = draft.values[slot.key] ?? ''
      if (value !== '') secrets[slot.key] = value
      // Switching away from an env binding without typing a value still has to drop that binding;
      // `secrets` alone cannot do it, and a missing binding behaves like an empty record anyway.
      else if (!endpointChanged && currentOf(slot) === 'env') clearSecrets.push(slot.key)
    }
  }
  const needsBindings = slots.some((slot) => desiredOf(slot) === 'env' && (
    fresh || endpointChanged || (draft.refs[slot.key] ?? '').trim() !== '' || currentOf(slot) !== 'env'
  ))
  let secretBindings: Record<string, SecretBinding> | undefined
  if (needsBindings) {
    secretBindings = {}
    for (const slot of slots) {
      const desired = desiredOf(slot)
      const current = currentOf(slot)
      if (desired === 'none') continue
      if (desired === 'env') {
        const ref = (draft.refs[slot.key] ?? '').trim()
        if (ref !== '') secretBindings[slot.key] = { kind: 'env', ref }
        else if (current === 'env') lostEnvSlots.push(slot.key)
      } else if ((draft.values[slot.key] ?? '') !== '' || (!endpointChanged && current === 'record')) {
        secretBindings[slot.key] = { kind: 'record' }
      }
    }
  }
  return { secrets, clearSecrets, ...(secretBindings === undefined ? {} : { secretBindings }), lostEnvSlots }
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Inline issues of the secret slots: a required credential still missing, an env reference to fill in, or one that would be lost. */
export function secretSlotIssues(
  slots: readonly SecretSlotSpec[], draft: SecretDraft, existing: readonly SecretStatus[], plan: SecretPlan, fresh: boolean, endpointChanged = false,
): readonly FieldIssue[] {
  const issues: FieldIssue[] = []
  for (const slot of slots) {
    const label = localized(slot.label)
    const status = existing.find((candidate) => candidate.slot === slot.key)
    const current = currentSecretSource(status)
    const desired = draft.none[slot.key] === true ? 'none' : (draft.source[slot.key] ?? 'record')
    if (desired === 'none') {
      if (slot.required) issues.push({ field: `secret:${slot.key}`, label, message: t('{label}为必填项，不能选择「无密码」', { label }) })
      continue
    }
    if (desired === 'env') {
      const ref = (draft.refs[slot.key] ?? '').trim()
      if (ref === '') {
        if (plan.lostEnvSlots.includes(slot.key)) issues.push({ field: `secret:${slot.key}`, label, message: t('{label}：更改其他凭据设置时需要重新填写环境变量名，否则现有引用会丢失', { label }) })
        else if (fresh || current !== 'env') issues.push({ field: `secret:${slot.key}`, label, message: t('请填写{label}的环境变量名', { label }) })
      } else if (!ENV_NAME.test(ref)) issues.push({ field: `secret:${slot.key}`, label, message: t('{label}的环境变量名只能包含字母、数字、下划线，且不以数字开头', { label }) })
      continue
    }
    const value = draft.values[slot.key] ?? ''
    const reusableRecord = !endpointChanged && status?.configured === true && current === 'record'
    if (value === '' && slot.required && (fresh || !reusableRecord)) {
      issues.push({ field: `secret:${slot.key}`, label, message: t('请输入{label}，或改用环境变量', { label }) })
    }
  }
  return issues
}

/* ------------------------------ plan → AI ------------------------------ */

/** What a plan tab quotes into the AI draft: the statement, the compact tree, then the server's text (capped so the draft stays editable). */
export function planQuoteText(sql: string, analyze: boolean, tree: PlanTree | undefined, raw: string, cap = 8000): string {
  const nodes = tree?.nodes ?? []
  const lines = nodes.map((node) => {
    const rows = node.actualRows ?? node.estimatedRows
    return `${'  '.repeat(node.depth)}${node.operation}${node.table === undefined ? '' : ` on ${node.table}`}${node.index === undefined ? '' : ` (${node.index})`}${rows === undefined ? '' : ` (rows=${rows})`}`
  })
  const statement = sql.trim()
  const body = raw.length > cap ? `${raw.slice(0, cap)}\n…` : raw
  return [analyze ? t('实际执行计划') : t('估计执行计划'), statement === '' ? '' : t('SQL：{sql}', { sql: statement }), lines.length === 0 ? '' : t('计划树：\n{lines}', { lines: lines.join('\n') }), t('服务器原文：\n{text}', { text: body })]
    .filter((part) => part !== '')
    .join('\n\n')
}

/* ------------------------------ error boundary ------------------------------ */

/** A copyable summary of a render error: the stack (it starts with the message) or `name: message`, clipped. */
export function errorSummary(name: string, message: string, stack: string | undefined, max = 1500): string {
  const full = stack !== undefined && stack.trim() !== '' ? stack : `${name}: ${message}`
  return full.length > max ? `${full.slice(0, max)}\n…` : full
}

/** The text reported for a render error: the summary plus the React component stack, both clipped. */
export function errorReportText(summary: string, componentStack: string | undefined, max = 1500): string {
  const stack = componentStack ?? ''
  return `${summary}\n${stack.length > max ? `${stack.slice(0, max)}\n…` : stack}`.trimEnd()
}

/** Keyboard step of the sidebar's horizontal splitter: ArrowDown moves the splitter down one notch. */
export const SCRIPTS_RATIO_STEP = 0.05

/**
 * Scripts-area share after dragging the sidebar's horizontal splitter. The script tree sits *below*
 * the splitter, so dragging down (`dy > 0`) must shrink it and dragging up grow it — the ratio follows
 * the connection list, not the pointer.
 */
export function scriptsRatioAfterDrag(start: number, dy: number, bodyHeight: number): number {
  return start - dy / Math.max(1, bodyHeight)
}

/** Scripts-area share after one keyboard step: ArrowDown (`1`) moves the splitter down and shrinks the area below it. */
export function scriptsRatioAfterStep(ratio: number, direction: 1 | -1): number {
  return ratio - direction * SCRIPTS_RATIO_STEP
}
