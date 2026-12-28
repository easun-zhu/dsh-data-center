import test from 'node:test'
import assert from 'node:assert/strict'
import { iconSvgSchema, productBadgeIcon } from '../packages/driver-sdk/src/wire.ts'
import { manifest as mysqlManifest } from '../packages/driver-mysql/src/manifest.ts'
import { manifest as oceanbaseManifest } from '../packages/driver-oceanbase/src/manifest.ts'
import { manifest as postgresManifest } from '../packages/driver-postgres/src/manifest.ts'
import { oracleManifest } from '../packages/driver-oracle/src/manifest.ts'
import { manifest as sqliteManifest } from '../packages/driver-sqlite/src/manifest.ts'
import { parseIconSvg, productIconOf } from '../packages/data-center/src/client/workbench/helpers.ts'

test('icon schema: accepts one inline <svg> and refuses scripts, handlers, foreign content and non-svg markup', () => {
  assert.equal(iconSvgSchema.safeParse(productBadgeIcon('MY', '#00758F')).success, true)
  assert.equal(iconSvgSchema.safeParse(productBadgeIcon('OB', '#0A6EBD', { ring: true })).success, true)
  assert.equal(iconSvgSchema.safeParse('<svg viewBox="0 0 16 16"><path d="M1 1h2"/></svg>').success, true)
  for (const bad of [
    '<svg><script>alert(1)</script></svg>',
    '<svg onload="alert(1)"></svg>',
    '<svg><a href="javascript:alert(1)"><path d="M1 1"/></a></svg>',
    '<svg><foreignObject/></svg>',
    '<svg><iframe src="x"/></svg>',
    '<img src="x">',
    'plain text',
  ]) {
    assert.equal(iconSvgSchema.safeParse(bad).success, false, bad)
  }
})

test('productBadgeIcon: validates the code and colour and keeps the text legible per code length', () => {
  assert.throws(() => productBadgeIcon('mysql', '#00758F'), /1-3 upper-case/)
  assert.throws(() => productBadgeIcon('MYSQL', '#00758F'), /1-3 upper-case/)
  assert.throws(() => productBadgeIcon('MY', 'blue'), /#rrggbb/)
  const two = productBadgeIcon('MY', '#00758F')
  assert.match(two, /font-size="8"/)
  assert.match(productBadgeIcon('M', '#00758F'), /font-size="10"/)
  assert.match(productBadgeIcon('SQL', '#00758F'), /font-size="6.5"/)
  assert.match(productBadgeIcon('OB', '#0A6EBD', { ring: true }), /<rect x="2.5" y="4"/)
  assert.doesNotMatch(two, /<rect x="2.5"/, 'no ring unless asked for')
})

test('every shipped product declares a distinct icon that passes the schema', () => {
  const icons = new Map<string, string>()
  for (const pack of [mysqlManifest, oceanbaseManifest, postgresManifest, oracleManifest, sqliteManifest]) {
    for (const product of pack.products) {
      assert.ok(product.icon !== undefined, `${pack.id}/${product.id} declares no icon`)
      assert.equal(iconSvgSchema.safeParse(product.icon).success, true, `${pack.id}/${product.id} icon is invalid`)
      icons.set(product.id, product.icon)
    }
  }
  assert.deepEqual([...icons.keys()].sort(), ['mysql', 'oceanbase-mysql', 'oracle', 'postgres', 'sqlite'])
  assert.equal(new Set(icons.values()).size, icons.size, 'each product has its own icon')
})

test('client: productIconOf reads the manifest icon and parseIconSvg falls back without a DOM or for unsafe markup', () => {
  const svg = productBadgeIcon('PG', '#336791')
  const drivers = { apiVersion: 3 as const, packs: [{ id: 'drv', version: '1', label: { zh: 'd', en: 'd' }, products: [{ manifest: { id: 'pg', label: { zh: 'p', en: 'p' }, icon: svg } }] }] }
  assert.equal(productIconOf(drivers as never, 'drv', 'pg'), svg)
  assert.equal(productIconOf(drivers as never, 'drv', 'other'), undefined, 'unknown product')
  assert.equal(productIconOf({ apiVersion: 3, packs: [] } as never, 'drv', 'pg'), undefined, 'no pack')
  // Node has no DOMParser: the client-side parser reports "unusable" and the generic glyph is drawn.
  assert.equal(parseIconSvg(svg), undefined)
  assert.equal(parseIconSvg('<svg onload="alert(1)"></svg>'), undefined, 'unsafe markup is refused before any parsing')
})
