/** Manifest, generated bundle contract and package-size budgets for the v2 monorepo. */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { discoverDriverDirs } from './packages.mjs'

const problems = []
// The all-in-one bundle (packages/bundle-all) inserts the core and every DriverPack instead of a row
// of its own; its contract is checked below the generic loop.
const ALL_IN_ONE = 'packages/bundle-all'
const packages = ['packages/data-center', 'packages/driver-sdk', ...discoverDriverDirs().map((dir) => `packages/${dir}`), ALL_IN_ONE]
const core = JSON.parse(readFileSync('packages/data-center/package.json', 'utf8'))
const kib = (n) => n * 1024

for (const dir of packages) {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) { problems.push(`missing ${pkgPath}`); continue }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') problems.push(`${dir}: package name/version missing`)
  for (const [key, target] of Object.entries(pkg.exports ?? {})) {
    if (key === './package.json' || String(target).includes('*')) continue
    const targets = typeof target === 'string' ? { default: target } : target
    for (const [condition, value] of Object.entries(targets)) {
      if (typeof value !== 'string') continue
      if (!existsSync(join(dir, value))) problems.push(`${dir}: export ${key}.${condition} → missing ${value}`)
      if (/^\.\/src\//.test(value)) problems.push(`${dir}: export ${key}.${condition} points at repository source ${value}; publish built files only`)
    }
  }
  for (const item of pkg.files ?? []) if (!existsSync(join(dir, item))) problems.push(`${dir}: files entry missing: ${item}`)
  if (dir !== 'packages/driver-sdk') {
    const patch = pkg.dsh?.bundle?.patch
    if (typeof patch !== 'string' || !existsSync(join(dir, patch))) problems.push(`${dir}: dsh.bundle.patch is missing`)
    else if (dir !== ALL_IN_ONE && !new RegExp(`name:\\s*['"]?${pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?`).test(readFileSync(join(dir, patch), 'utf8'))) problems.push(`${dir}: patch does not insert ${pkg.name}`)
  }
}

for (const dir of discoverDriverDirs()) {
  const pkg = JSON.parse(readFileSync(`packages/${dir}/package.json`, 'utf8'))
  const patch = `packages/${dir}/cordis.patch.yml`
  if (existsSync(patch) && !readFileSync(patch, 'utf8').includes('dc-driver-')) problems.push(`${patch}: expected a dc-driver-* row`)
  if (!existsSync(`packages/${dir}/lib/driver.js`)) problems.push(`${dir}: lib/driver.js was not built`)
  for (const output of Object.keys(pkg.dshDataCenter?.entries ?? {})) {
    if (!existsSync(`packages/${dir}/lib/${output}.js`)) problems.push(`${dir}: declared entry ${output} was not built`)
  }
}

// ---- the all-in-one bundle ---------------------------------------------------------------------
// Its patch must insert exactly the core row and every DriverPack row, with the id each pack's own
// patch uses; every inserted package must be declared under `dependencies` at that package's exact
// current version, so a registry install resolves the rows and the pins cannot drift from the sources.
/** Rows of a patch file: the `id` / `name` pair of every `- id:` entry. */
function patchRows(file) {
  return [...readFileSync(file, 'utf8').matchAll(/- id:\s*['"]?([\w-]+)['"]?\s*\n\s*name:\s*['"]?([^'"\s]+)['"]?/g)]
    .map((match) => ({ id: match[1], name: match[2] }))
}
const sameRow = (a, b) => a.id === b.id && a.name === b.name
const allInOne = JSON.parse(readFileSync(`${ALL_IN_ONE}/package.json`, 'utf8'))
const allInOnePatch = `${ALL_IN_ONE}/${allInOne.dsh?.bundle?.patch ?? ''}`
if (!existsSync(allInOnePatch)) problems.push(`${ALL_IN_ONE}: dsh.bundle.patch is missing`)
else {
  const expected = [
    { id: 'database', name: core.name },
    ...discoverDriverDirs().flatMap((dir) => patchRows(`packages/${dir}/cordis.patch.yml`)),
  ]
  const actual = patchRows(allInOnePatch)
  for (const row of expected) if (!actual.some((other) => sameRow(row, other))) problems.push(`${allInOnePatch}: missing row ${row.id} → ${row.name}`)
  for (const row of actual) if (!expected.some((other) => sameRow(row, other))) problems.push(`${allInOnePatch}: unexpected row ${row.id} → ${row.name}`)
  const declared = allInOne.dependencies ?? {}
  for (const { name } of expected) if (!(name in declared)) problems.push(`${ALL_IN_ONE}/package.json: inserted package ${name} is not declared under dependencies`)
  for (const [name, range] of Object.entries(declared)) {
    const owner = packages.find((dir) => JSON.parse(readFileSync(`${dir}/package.json`, 'utf8')).name === name)
    if (owner === undefined) { problems.push(`${ALL_IN_ONE}/package.json: dependency ${name} is not a workspace package`); continue }
    const current = JSON.parse(readFileSync(`${owner}/package.json`, 'utf8')).version
    if (range !== current) problems.push(`${ALL_IN_ONE}/package.json: ${name} is pinned to ${range}, the workspace package is ${current}`)
  }
  if (allInOne.engines?.dsh !== core.engines.dsh) problems.push(`${ALL_IN_ONE}/package.json: engines.dsh must equal the core's ${core.engines.dsh}`)
  for (const locale of ['zh', 'en']) {
    const file = `${ALL_IN_ONE}/locale/${locale}.json`
    if (!existsSync(file)) problems.push(`missing locale ${file}`)
    else if (!readFileSync(file, 'utf8').includes('meta')) problems.push(`${file}: missing meta metadata`)
  }
  if (!existsSync(`${ALL_IN_ONE}/docs/DETAIL.md`)) problems.push(`missing ${ALL_IN_ONE}/docs/DETAIL.md`)
}

for (const locale of ['zh', 'en']) {
  const file = `packages/data-center/locale/${locale}.json`
  if (!existsSync(file)) problems.push(`missing locale ${locale}`)
  else if (!readFileSync(file, 'utf8').includes('meta')) problems.push(`${file}: missing meta metadata`)
}
if (!existsSync('packages/data-center/docs/DETAIL.md')) problems.push('missing packages/data-center/docs/DETAIL.md')

const clientFile = 'packages/data-center/lib/client.js'
const CHUNK_NAMES = ['workbench', 'settings', 'editor', 'result-edit', 'i18n-en']
if (!existsSync(clientFile)) problems.push('missing core Client bundle (packages/data-center/lib/client.js)')
else {
  const text = readFileSync(clientFile, 'utf8')
  if (!text.includes('window.__ModuleLoader__.load({ id: "dsh-data-center", factory: (require) => {')) problems.push('core Client loader banner mismatch')
  if (!text.trimEnd().endsWith('return module.exports; } });')) problems.push('core Client loader footer mismatch')
  if (!text.includes('globalThis.__dshDataCenterRequire = require;')) problems.push('core Client shell does not expose the DSH module-loader require to package-local chunks')
  if (/require\("(?:node:|mysql2|pg|oracledb|@deepseek-ai\/dsh-(?:typert|storage|tools|credentials|storage-domain))/.test(text)) problems.push('core Client references Host-only or Node packages')
}
for (const name of CHUNK_NAMES) {
  const chunk = `client.${name}.js`
  const file = `packages/data-center/lib/${chunk}`
  if (!existsSync(file)) { problems.push(`missing client chunk ${file} (run npm run build)`); continue }
  const text = readFileSync(file, 'utf8')
  if (!text.startsWith(`window.__ModuleLoader__.load({ id: "dsh-data-center", chunk: ${JSON.stringify(chunk)}, factory: (require) => {`)) problems.push(`client chunk ${name}: DSH module registration banner mismatch`)
  if (!text.trimEnd().endsWith('return module.exports; } });')) problems.push(`client chunk ${name}: footer mismatch`)
  if (/require\("(?:node:|mysql2|pg|oracledb|@deepseek-ai\/dsh-(?:typert|storage|tools|credentials|storage-domain))/.test(text)) problems.push(`client chunk ${name} references Host-only or Node packages`)
}
for (const file of ['packages/data-center/lib/index.js', 'packages/data-center/lib/tools.js']) if (!existsSync(file)) problems.push(`missing core Host bundle ${file}`)

// Core budgets live here; each DriverPack declares its own under package.json "dshDataCenter".budgetBytes.
const budgets = [
  // Client entry budgets: the shell stays tiny; each lazy chunk has its own hard cap.
  // The settings dialogs moved out of the shell into the `settings` chunk (2026-12-26), so the shell
  // is the ModuleLoader shell, the slot entries and the tool/fence cards only.
  ['packages/data-center/lib/client.js', kib(136), kib(124)],
  // The workbench is lazy-loaded only when the database view opens. Its ~384 KiB current size leaves
  // 16 KiB of feature headroom before the 400 KiB warning and 32 KiB before the 416 KiB hard cap.
  ['packages/data-center/lib/client.workbench.js', kib(416), kib(400)],
  // Settings dialogs (AI policy, limits table, driver registry, diagnostics): compact tables, no grids.
  // First build after the move: 62,994 bytes. The 驱动 dialog then took the JDBC preview page
  // (2026-12-27: Java runtime dialog, JDBC table, add / edit / new-custom forms and their English
  // texts): 96,538 bytes, so the cap moved with it.
  ['packages/data-center/lib/client.settings.js', kib(112), kib(100)],
  ['packages/data-center/lib/client.editor.js', kib(512), kib(480)],
  ['packages/data-center/lib/client.result-edit.js', kib(64), kib(48)],
  // English copy is its own lazy chunk and is fetched only for an English locale.
  ['packages/data-center/lib/client.i18n-en.js', kib(136), kib(128)],
  ['packages/data-center/lib/index.js', kib(3_200), kib(3_000)],
  ['packages/data-center/lib/tools.js', kib(160), kib(128)],
]
for (const dir of discoverDriverDirs()) {
  const pkg = JSON.parse(readFileSync(`packages/${dir}/package.json`, 'utf8'))
  const declared = pkg.dshDataCenter?.budgetBytes
  if (declared === undefined || Object.keys(declared).length === 0) { problems.push(`${dir}: declare per-bundle budgets under dshDataCenter.budgetBytes`); continue }
  for (const [output, { hard, warn }] of Object.entries(declared)) {
    if (!Number.isInteger(hard) || !Number.isInteger(warn) || warn > hard) { problems.push(`${dir}: dshDataCenter.budgetBytes.${output} needs integer warn ≤ hard`); continue }
    budgets.push([`packages/${dir}/lib/${output}.js`, hard, warn])
  }
}
for (const [file, hard, warn] of budgets) {
  if (!existsSync(file)) continue
  const size = statSync(file).size
  if (size > hard) problems.push(`${file} is ${size} bytes, over the hard budget ${hard}`)
  else if (size > warn) console.warn(`check-manifest: ${file} is ${size} bytes (warning line ${warn})`)
}
if (existsSync(clientFile)) console.log(`check-manifest: core client shell ${statSync(clientFile).size} bytes`)

if (problems.length > 0) {
  console.error(`check-manifest: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}
console.log('check-manifest: OK')
