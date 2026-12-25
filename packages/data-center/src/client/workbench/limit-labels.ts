/**
 * Plain-language descriptions for the deployment limits the settings page lists under
 * "全部限制项（N）". The `group.field` key is what the profile's cordis.patch.yml stores, so it
 * stays on screen in small print under the description for anyone editing that file by hand.
 *
 * Every key of `host/config.ts` `CONFIG_RANGES` must have an entry here (test/client-limit-labels
 * guards both directions). Chinese source strings are the i18n keys; the English lives in
 * `i18n-text-b.ts`. Translations are read at call time, so a language switch re-renders the table.
 */
import { t } from '../i18n.ts'

/** What the raw value is: durations and sizes get a readable form next to the input; switches and short texts are settings, not numbers. */
export type LimitUnit = 'ms' | 'mb' | 'bytes' | 'count' | 'boolean' | 'text'

export interface LimitMeta {
  /** The key's `group` prefix, e.g. `query`; the table groups rows under it. */
  readonly group: string
  /** Short name; the unit is spelled out in parentheses wherever the raw number is not a count. */
  readonly label: string
  /** One sentence: what the limit governs and what happens past it. */
  readonly hint: string
  readonly unit: LimitUnit
}

type MetaTuple = readonly [label: string, hint: string, unit: LimitUnit]

/** In `CONFIG_RANGES` order, so the grouped table lists the limits the way the config declares them. */
const META: Readonly<Record<string, MetaTuple>> = {
  'connections.connectTimeoutMs': ['建立连接超时（毫秒）', '打开数据库连接时最多等待多久，超过后报连接超时。', 'ms'],
  'connections.closeTimeoutMs': ['关闭连接超时（毫秒）', '关闭连接时最多等待多久，超过后不再等待，由后台再清理。', 'ms'],
  'query.statementTimeoutMs': ['单条语句超时（毫秒）', '一条 SQL 最长允许运行的时间，超过后自动取消并报超时。', 'ms'],
  'query.runTimeoutMs': ['整次运行超时（毫秒）', '一次执行（可含多条语句）的总时长上限，超过后不再执行后续语句。', 'ms'],
  'query.cancelGraceMs': ['取消宽限期（毫秒）', '发出取消或超时后，等待数据库确认已停止的时间，超过后强制断开会话。', 'ms'],
  'query.maxActiveRuns': ['同时执行的运行数', '最多同时运行多少次执行，超出的进入排队或直接拒绝。', 'count'],
  'query.maxQueuedRuns': ['等待排队的运行数', '超出同时执行数后，最多允许多少次执行排队等待，0 表示直接拒绝。', 'count'],
  'query.queueWaitTimeoutMs': ['排队等待超时（毫秒）', '排队中的执行最多等待多久，超过后按「忙」失败。', 'ms'],
  'query.maxSessionsPerConnection': ['每个连接的会话数', '每个连接最多同时打开多少个数据库会话（执行、事务、浏览各占一个）。', 'count'],
  'query.maxOpenSessions': ['全部连接的会话总数', '所有连接合计最多同时打开多少个数据库会话。', 'count'],
  'query.eventLogEntries': ['每次执行的事件记录条数', '每次执行最多保留多少条进度事件，超过后淘汰最早的。', 'count'],
  'query.eventLogTtlMs': ['事件记录保留时长（毫秒）', '执行结束后，它的事件记录再保留多久。', 'ms'],
  'browse.idleMs': ['浏览会话空闲回收（毫秒）', '保持连接的浏览会话空闲多久后自动关闭，下次浏览时重新打开。', 'ms'],
  'browse.maxPinned': ['保持连接的浏览会话数', '连接页点「连接」保持的浏览会话，所有连接合计最多多少个。', 'count'],
  'transactions.idleMs': ['事务空闲超时（毫秒）', '打开的事务空闲多久后自动回滚。', 'ms'],
  'results.ttlMs': ['结果保留时长（毫秒）', '查询结果保留多久供翻页和继续取回，过后释放。', 'ms'],
  'results.sourceIdleMs': ['结果数据源空闲超时（毫秒）', '继续取行用的数据源空闲多久后关闭；已取回的行仍可查看。', 'ms'],
  'results.maxTotalMb': ['结果总内存上限（MB）', '所有结果合计最多占用多少内存，满了以后新取回的行会被截断。', 'mb'],
  'catalog.listCacheTtlMs': ['库表列表缓存时长（毫秒）', '库、表、列列表缓存多久后重新读取，0 表示不缓存。', 'ms'],
  'tasks.maxConcurrent': ['同时运行的任务数', '最多同时运行多少个后台任务（如导出），超出的进入排队或直接拒绝。', 'count'],
  'tasks.queueMax': ['等待排队的任务数', '超出同时运行数后，最多允许多少个任务排队等待，0 表示直接拒绝。', 'count'],
  'tasks.queueWaitTimeoutMs': ['任务排队等待超时（毫秒）', '排队中的任务最多等待多久，超过后按「忙」失败。', 'ms'],
  'tasks.logBytes': ['每个任务的日志大小（字节）', '每个任务最多保留多少日志，超过后最早的日志被淘汰。', 'bytes'],
  'tasks.artifactTtlMs': ['任务产物保留时长（毫秒）', '导出文件等任务产物生成后保留多久，过期后不能再下载。', 'ms'],
  'tasks.artifactMaxMb': ['单个产物大小上限（MB）', '单个导出文件最大多少，超过后任务失败并删除半成品。', 'mb'],
  'tasks.artifactTotalMb': ['任务产物总容量（MB）', '全部任务产物合计最多占用多少磁盘，满了以后拒绝新任务。', 'mb'],
  'exports.csvFormulaGuard': ['CSV 公式注入防护', '导出 CSV 时，以 =、+、-、@、制表符或回车开头的文本前置单引号，避免表格软件把它当公式执行；数字不受影响。', 'boolean'],
  'exports.csvNullText': ['CSV 的 NULL 标记', '导出 CSV / Markdown 时 NULL 单元格写入的文本，留空则保持空单元格。', 'text'],
}

/** Section titles for the table, by key prefix. */
const GROUP_LABELS: Readonly<Record<string, string>> = {
  connections: '数据库连接', query: '查询执行', browse: '数据浏览', transactions: '事务', results: '结果集', catalog: '目录缓存', tasks: '后台任务', exports: '导出',
}

/** Deployment defaults of the non-numeric settings, for the settings page's reset action. */
export const RUNTIME_SETTING_DEFAULTS: Readonly<Record<string, boolean | string>> = Object.freeze({
  'exports.csvFormulaGuard': true,
  'exports.csvNullText': '',
})

/** Section title of a settings group (the same labels the numeric table uses). */
export function limitGroupLabel(group: string): string {
  return GROUP_LABELS[group] ?? group
}

/** `query.statementTimeoutMs` → `query`; a key without a dot is its own group. */
const groupOf = (key: string): string => {
  const dot = key.indexOf('.')
  return dot < 0 ? key : key.slice(0, dot)
}

const known = new Map<string, LimitMeta>()

/** A known limit gets its description; an unknown key (a newer Host, an older client) still lists under its own name. */
export function limitMeta(key: string): LimitMeta {
  const tuple = META[key]
  if (tuple === undefined) return Object.freeze({ group: groupOf(key), label: key, hint: '', unit: 'count' })
  let meta = known.get(key)
  if (meta === undefined) {
    meta = Object.freeze({ group: groupOf(key), label: tuple[0], hint: tuple[1], unit: tuple[2] })
    known.set(key, meta)
  }
  return meta
}

/** The described limits in declaration order; a test keeps this equal to `CONFIG_RANGES`. */
export const LIMIT_KEYS: readonly string[] = Object.freeze(Object.keys(META))

export interface LimitRow { readonly key: string; readonly meta: LimitMeta }
export interface LimitGroup { readonly group: string; readonly label: string; readonly rows: readonly LimitRow[] }

/** Every limit in `limits` order, split into consecutive runs that share a `group` prefix. */
export function groupLimits(limits: Readonly<Record<string, number>>): LimitGroup[] {
  const groups: Array<{ group: string; label: string; rows: LimitRow[] }> = []
  for (const key of Object.keys(limits)) {
    const meta = limitMeta(key)
    let current = groups[groups.length - 1]
    if (current === undefined || current.group !== meta.group) {
      current = { group: meta.group, label: GROUP_LABELS[meta.group] ?? meta.group, rows: [] }
      groups.push(current)
    }
    current.rows.push({ key, meta })
  }
  return groups
}

const thousands = (value: number): string => value.toLocaleString('en-US')

/** Days and hours when they divide exactly, minutes from two minutes up, seconds below, raw milliseconds otherwise. */
export function formatLimitMs(ms: number): string {
  if (ms >= 86_400_000 && ms % 86_400_000 === 0) return t('{count} 天', { count: ms / 86_400_000 })
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return t('{count} 小时', { count: ms / 3_600_000 })
  if (ms >= 120_000 && ms % 60_000 === 0) return t('{count} 分钟', { count: ms / 60_000 })
  if (ms % 1_000 === 0) return t('{count} 秒', { count: thousands(ms / 1_000) })
  return t('{count} 毫秒', { count: thousands(ms) })
}

/** A limit value in the unit its label names: durations as "15 分钟", sizes as "256 KiB" / "1 GB", counts grouped by thousands, switches as 开 / 关, texts verbatim. */
export function formatLimitValue(unit: LimitUnit, value: number | boolean | string): string {
  if (unit === 'boolean') return value === true ? t('开') : t('关')
  if (unit === 'text') return value === '' ? t('（空）') : String(value)
  const count = value as number
  if (unit === 'ms') return formatLimitMs(count)
  if (unit === 'mb') return count >= 1024 && count % 1024 === 0 ? t('{count} GB', { count: count / 1024 }) : t('{count} MB', { count: thousands(count) })
  if (unit === 'bytes') {
    if (count >= 1_048_576 && count % 1_048_576 === 0) return t('{count} MiB', { count: count / 1_048_576 })
    if (count % 1024 === 0) return t('{count} KiB', { count: thousands(count / 1024) })
    return t('{count} 字节', { count: thousands(count) })
  }
  return thousands(count)
}
