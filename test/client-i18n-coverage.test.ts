/**
 * Every Chinese source sentence passed to `t('…')` in the Client has an English entry in the
 * i18n tables, so an English UI never falls back to Chinese for a new label. Dotted keys
 * (`ui.menu.*`, `ui.slot.*`) live in the locale JSON dictionaries and are checked by the i18n
 * tests instead; a key that is its own translation (`SQL`) needs no entry.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EN_TEXT_A } from '../packages/data-center/src/client/i18n-text-a.ts'
import { EN_TEXT_B } from '../packages/data-center/src/client/i18n-text-b.ts'

const ROOT = fileURLToPath(new URL('../packages/data-center/src/client/', import.meta.url))
const OWN_TRANSLATION = new Set(['SQL'])

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) sourceFiles(path, out)
    else if (/\.tsx?$/.test(name) && !/i18n-text-[ab]\.ts$/.test(name)) out.push(path)
  }
  return out
}

test('i18n: every t(\'…\') source key in the Client has an English entry', () => {
  const tables = { ...EN_TEXT_A, ...EN_TEXT_B }
  const keys = new Set<string>()
  const pattern = /\bt\(\s*'((?:[^'\\]|\\.)*)'/g
  for (const file of sourceFiles(ROOT)) {
    // Source escapes are resolved the way JavaScript reads the literal (`\n`, `\'`).
    for (const match of readFileSync(file, 'utf8').matchAll(pattern)) keys.add(match[1]!.replace(/\\n/g, '\n').replace(/\\'/g, "'"))
  }
  const missing = [...keys].filter((key) => !/^[a-z]+\.[a-zA-Z.]+$/.test(key) && !OWN_TRANSLATION.has(key) && !(key in tables)).sort()
  assert.deepEqual(missing, [], `add English entries for these keys (i18n-text-*.ts):\n${missing.map((key) => `  ${JSON.stringify(key)}`).join('\n')}`)
  assert.ok(keys.size > 500, `the scan should see the whole Client (found ${keys.size} keys)`)
})
