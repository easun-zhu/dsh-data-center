/** Manifest, generated bundle contract and package-size budgets for the v2 monorepo. */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

const problems = []
const packages = ['packages/data-center', 'packages/driver-sdk', 'packages/driver-mysql', 'packages/driver-postgres', 'packages/driver-sqlite', 'packages/driver-oracle']
const core = JSON.parse(readFileSync('packages/data-center/package.json', 'utf8'))

for (const dir of packages) {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) { problems.push(`missing ${pkgPath}`); continue }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') problems.push(`${dir}: package name/version missing`)
  for (const [key, target] of Object.entries(pkg.exports ?? {})) {
    if (key === './package.json' || String(target).includes('*')) continue
    if (typeof target === 'string' && !existsSync(join(dir, target))) problems.push(`${dir}: export ${key} → missing ${target}`)
  }
  for (const item of pkg.files ?? []) if (!existsSync(join(dir, item))) problems.push(`${dir}: files entry missing: ${item}`)
  if (dir !== 'packages/driver-sdk') {
    const patch = pkg.dsh?.bundle?.patch
    if (typeof patch !== 'string' || !existsSync(join(dir, patch))) problems.push(`${dir}: dsh.bundle.patch is missing`)
    else if (!new RegExp(`name:\\s*['"]?${pkg.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]?`).test(readFileSync(join(dir, patch), 'utf8'))) problems.push(`${dir}: patch does not insert ${pkg.name}`)
  }
}

for (const driver of ['mysql', 'postgres', 'sqlite', 'oracle']) {
  const patch = `packages/driver-${driver}/cordis.patch.yml`
  if (existsSync(patch) && !readFileSync(patch, 'utf8').includes('dc-driver-')) problems.push(`${patch}: expected a dc-driver-* row`)
  if (!existsSync(`packages/driver-${driver}/lib/driver.js`)) problems.push(`driver-${driver}: lib/driver.js was not built`)
}

for (const locale of ['zh', 'en']) {
  const file = `packages/data-center/locale/${locale}.json`
  if (!existsSync(file)) problems.push(`missing locale ${locale}`)
  else {
    const text = readFileSync(file, 'utf8')
    if (!text.includes('meta')) problems.push(`${file}: missing meta metadata`)
  }
}
if (!existsSync('packages/data-center/docs/DETAIL.md')) problems.push('missing packages/data-center/docs/DETAIL.md')

const clientFile = 'packages/data-center/lib/client.js'
if (!existsSync(clientFile)) problems.push('missing core Client bundle (packages/data-center/lib/client.js)')
else {
  const text = readFileSync(clientFile, 'utf8')
  if (!text.startsWith('window.__ModuleLoader__.load({ id: "dsh-data-center", factory: (require) => {')) problems.push('core Client loader banner mismatch')
  if (!text.trimEnd().endsWith('return module.exports; } });')) problems.push('core Client loader footer mismatch')
  if (/require\("(?:mysql2|pg|oracledb|@deepseek-ai\/dsh-(?:typert|storage|tools))/.test(text)) problems.push('core Client references Host-only packages')
}
for (const file of ['packages/data-center/lib/index.js', 'packages/data-center/lib/tools.js']) if (!existsSync(file)) problems.push(`missing core Host bundle ${file}`)

const budgets = [
  ['packages/data-center/lib/client.js', 900 * 1024, 850 * 1024],
  ['packages/data-center/lib/index.js', 3_200 * 1024, 3_000 * 1024],
  ['packages/data-center/lib/tools.js', 160 * 1024, 128 * 1024],
  ['packages/driver-mysql/lib/driver.js', 4 * 1024 * 1024, 3_500 * 1024],
  ['packages/driver-postgres/lib/driver.js', 2 * 1024 * 1024, 1_600 * 1024],
  ['packages/driver-sqlite/lib/driver.js', 512 * 1024, 384 * 1024],
  ['packages/driver-sqlite/lib/sqlite-runner.js', 128 * 1024, 96 * 1024],
  ['packages/driver-oracle/lib/driver.js', 8 * 1024 * 1024, 7 * 1024 * 1024],
]
for (const [file, hard, warn] of budgets) {
  if (!existsSync(file)) continue
  const size = statSync(file).size
  if (size > hard) problems.push(`${file} is ${size} bytes, over the hard budget ${hard}`)
  else if (size > warn) console.warn(`check-manifest: ${file} is ${size} bytes (warning line ${warn})`)
}
if (existsSync(clientFile)) console.log(`check-manifest: core client ${statSync(clientFile).size} bytes`)

if (problems.length > 0) {
  console.error(`check-manifest: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}
console.log('check-manifest: OK')
