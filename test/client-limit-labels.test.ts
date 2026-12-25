import test from 'node:test'
import assert from 'node:assert/strict'
import { CONFIG_RANGES } from '../packages/data-center/src/host/config.ts'
import { EN_TEXT_A } from '../packages/data-center/src/client/i18n-text-a.ts'
import { EN_TEXT_B } from '../packages/data-center/src/client/i18n-text-b.ts'
import { LIMIT_KEYS, formatLimitMs, formatLimitValue, groupLimits, limitMeta } from '../packages/data-center/src/client/workbench/limit-labels.ts'

const ENGLISH: Readonly<Record<string, string>> = { ...EN_TEXT_A, ...EN_TEXT_B }
const RANGE_KEYS = Object.keys(CONFIG_RANGES)

test('limit labels: every deployment limit has a name, a one-sentence hint and a unit, in CONFIG_RANGES order', () => {
  assert.deepEqual([...LIMIT_KEYS], RANGE_KEYS, 'a new CONFIG_RANGES entry needs a description here')
  for (const key of RANGE_KEYS) {
    const meta = limitMeta(key)
    assert.equal(meta.group, key.slice(0, key.indexOf('.')), key)
    assert.ok(meta.label.length > 0 && meta.label !== key, `${key} needs a readable label`)
    assert.ok(meta.hint.endsWith('。'), `${key} needs a hint sentence`)
    assert.ok(['ms', 'mb', 'bytes', 'count', 'boolean', 'text'].includes(meta.unit), `${key} unit`)
    // The unit is spelled out wherever the raw number is not a plain count.
    if (meta.unit === 'ms') assert.match(meta.label, /（毫秒）$/, key)
    if (meta.unit === 'mb') assert.match(meta.label, /（MB）$/, key)
    if (meta.unit === 'bytes') assert.match(meta.label, /（字节）$/, key)
    // A switch or text has no range: its hint says what it changes and names the default.
    if (meta.unit === 'boolean') assert.match(meta.hint, /导出 CSV/, key)
    if (meta.unit === 'text') assert.match(meta.hint, /留空/, key)
  }
})

test('limit labels: every label, hint and group title has an English entry', () => {
  for (const key of RANGE_KEYS) {
    for (const text of [limitMeta(key).label, limitMeta(key).hint]) {
      assert.ok(ENGLISH[text] !== undefined && ENGLISH[text] !== text, `missing English for ${text}`)
    }
  }
  const groups = new Set(groupLimits(Object.fromEntries(RANGE_KEYS.map((key) => [key, 1]))).map((group) => group.label))
  assert.deepEqual([...groups].sort(), ['事务', '后台任务', '数据浏览', '目录缓存', '导出', '查询执行', '结果集', '数据库连接'].sort())
  for (const label of groups) assert.ok(ENGLISH[label] !== undefined && ENGLISH[label] !== label, `missing English for ${label}`)
  for (const unit of ['{count} 天', '{count} 小时', '{count} 分钟', '{count} 秒', '{count} 毫秒', '{count} GB', '{count} MB', '{count} KiB', '{count} MiB', '{count} 字节']) {
    assert.ok(ENGLISH[unit] !== undefined, `missing English for ${unit}`)
  }
})

test('limit labels: rows are grouped by their key prefix in declaration order; unknown keys fall back to their own name', () => {
  const groups = groupLimits(Object.fromEntries(RANGE_KEYS.map((key, index) => [key, index])))
  assert.deepEqual(groups.map((group) => group.group), ['connections', 'query', 'browse', 'transactions', 'results', 'catalog', 'tasks', 'exports'])
  assert.deepEqual(groups[1]!.rows.map((row) => row.key), RANGE_KEYS.filter((key) => key.startsWith('query.')), 'a group keeps every row of its prefix')
  assert.equal(groups[1]!.label, '查询执行')

  const mixed = groupLimits({ 'query.a': 1, 'tasks.zzz': 2, 'query.b': 3, 'solo': 4 })
  assert.deepEqual(mixed.map((group) => [group.group, group.label]), [['query', '查询执行'], ['tasks', '后台任务'], ['query', '查询执行'], ['solo', 'solo']], 'consecutive runs only; an unknown prefix is its own title')
  const unknown = limitMeta('tasks.zzz')
  assert.deepEqual(unknown, { group: 'tasks', label: 'tasks.zzz', hint: '', unit: 'count' })
  assert.equal(limitMeta('solo').group, 'solo')
})

test('limit labels: values read in the unit their label names', () => {
  assert.equal(formatLimitMs(60_000), '60 秒')
  assert.equal(formatLimitMs(90_000), '90 秒')
  assert.equal(formatLimitMs(300_000), '5 分钟')
  assert.equal(formatLimitMs(3_600_000), '1 小时')
  assert.equal(formatLimitMs(86_400_000), '1 天')
  assert.equal(formatLimitMs(604_800_000), '7 天')
  assert.equal(formatLimitMs(1_234_567), '1,234,567 毫秒')
  assert.equal(formatLimitMs(0), '0 秒')
  assert.equal(formatLimitValue('ms', 15_000), '15 秒')

  assert.equal(formatLimitValue('mb', 1_024), '1 GB')
  assert.equal(formatLimitValue('mb', 65_536), '64 GB')
  assert.equal(formatLimitValue('mb', 1_025), '1,025 MB')
  assert.equal(formatLimitValue('mb', 32), '32 MB')

  assert.equal(formatLimitValue('bytes', 4_194_304), '4 MiB')
  assert.equal(formatLimitValue('bytes', 262_144), '256 KiB')
  assert.equal(formatLimitValue('bytes', 100_000), '100,000 字节')

  assert.equal(formatLimitValue('count', 16_384), '16,384')
  assert.equal(formatLimitValue('count', 4), '4')

  assert.equal(formatLimitValue('boolean', true), '开')
  assert.equal(formatLimitValue('boolean', false), '关')
  assert.equal(formatLimitValue('text', ''), '（空）')
  assert.equal(formatLimitValue('text', 'NULL'), 'NULL')
})
