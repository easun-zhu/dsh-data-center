/**
 * Manifest checks run after `npm run build`: every file the manifest promises exists, the patch names this
 * package, both locale files carry the same keys, the client bundle honours the loader contract, and no
 * patch-tool residue (a `+` that reached a source line, a conflict marker) is left in the sources.
 * Usage: node scripts/check-manifest.mjs
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { a11yProblems, styleProblems } from './lib/style-rules.ts'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const problems = []

for (const entry of pkg.files ?? []) {
  if (!existsSync(entry)) problems.push(`package.json "files" names a missing path: ${entry}`)
}
for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
  if (subpath === './package.json') continue
  if (subpath.includes('*')) continue
  if (typeof target === 'string' && !existsSync(target)) problems.push(`exports "${subpath}" → missing ${target}`)
}

const patch = pkg.dsh?.bundle?.patch
if (typeof patch !== 'string' || !existsSync(patch)) problems.push('dsh.bundle.patch must name an existing file')
else {
  const text = readFileSync(patch, 'utf8')
  if (!text.includes(`name: ${pkg.name}\n`) && !text.includes(`name: ${pkg.name}\r`)) problems.push(`cordis.patch.yml inserts no row named ${pkg.name}`)
  if (!text.includes(`${pkg.name}/tools`)) problems.push('cordis.patch.yml: the preset row does not mount the ./tools entry')
}
if (!Array.isArray(pkg.dsh?.client?.inject) || pkg.dsh.client.inject.length === 0) problems.push('dsh.client.inject must list the client packages the browser half injects')
if (pkg.dsh?.client?.platform !== 'web') problems.push('dsh.client.platform must be "web"')
if (typeof pkg.engines?.dsh !== 'string') problems.push('engines.dsh must declare the minimum DSH version')

const locales = ['zh', 'en'].map((id) => [`locale/${id}.json`, JSON.parse(readFileSync(`locale/${id}.json`, 'utf8'))])
const keySets = locales.map(([, dict]) => new Set(Object.keys(dict).sort()))
if (keySets[0].size === 0) problems.push('locale/zh.json is empty')
for (const key of keySets[0]) if (!keySets[1].has(key)) problems.push(`locale/en.json lacks key "${key}"`)
for (const key of keySets[1]) if (!keySets[0].has(key)) problems.push(`locale/zh.json lacks key "${key}"`)

for (const entry of ['lib/index.js', 'lib/tools.js']) {
  if (!existsSync(entry)) { problems.push(`missing build output ${entry}`); continue }
  const head = readFileSync(entry, 'utf8').slice(0, 200)
  if (!/^(\/\/#|import|export|\/\*)/m.test(head) && head.includes('window.__ModuleLoader__')) problems.push(`${entry} looks like a browser bundle`)
}
if (existsSync('lib/client.js')) {
  const text = readFileSync('lib/client.js', 'utf8')
  if (!text.startsWith(`window.__ModuleLoader__.load({ id: ${JSON.stringify(pkg.name)}, factory: (require) => {`)) problems.push('lib/client.js: loader banner mismatch')
  if (!text.trimEnd().endsWith('return module.exports; } });')) problems.push('lib/client.js: loader footer mismatch')
  if (/require\("mysql2"\)|require\("@deepseek-ai\/dsh-(typert|storage)/.test(text)) problems.push('lib/client.js references Host-only packages')
}
for (const doc of ['icon.svg', 'docs/DETAIL.md']) if (!existsSync(doc)) problems.push(`missing ${doc}`)

// Bundle budgets (M4 round 10, D33): the browser bundle is what every page load pays for, the Host bundles
// what the DSH process carries. A budget is a number in the design, so exceeding it is a decision to record.
const BUDGETS = [
  // [file, hard limit in bytes, warning threshold in bytes]
  ['lib/client.js', 900 * 1024, 850 * 1024],
  ['lib/index.js', 3_200 * 1024, 3_000 * 1024],
  ['lib/tools.js', 40 * 1024, 32 * 1024],
  // M4 round 14 (续取): the runner also speaks the cursor protocol (open / fetch / close), so 8 KiB.
  ['lib/sqlite-runner.js', 8 * 1024, 6 * 1024],
]
for (const [file, limit, warn] of BUDGETS) {
  if (!existsSync(file)) continue
  const size = statSync(file).size
  if (size > limit) problems.push(`${file} is ${size} bytes, over the budget of ${limit} (M4 design §3.12)`)
  else if (size > warn) console.warn(`check-manifest: ${file} is ${size} bytes, within ${limit} but over the ${warn} warning line`)
}
if (existsSync('lib/client.js')) console.log(`check-manifest: lib/client.js ${statSync('lib/client.js').size} bytes`)

// A `+` left at the start of a JSX line renders as text (M3 finding 52: "+" before the EXPLAIN buttons);
// conflict markers and patch envelopes stop the build outright. No line of this code base starts so.
const RESIDUE = /^(\+\s+\S|<<<<<<< |>>>>>>> |\*\*\* (Begin|End) Patch)/
function sourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) sourceFiles(full, out)
    else if (/\.(ts|tsx|mjs|cjs|json|yml|css)$/.test(entry)) out.push(full)
  }
  return out
}
for (const dir of ['src', 'test', 'scripts', 'locale']) {
  for (const file of sourceFiles(dir)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (RESIDUE.test(line)) problems.push(`${file.split(sep).join('/')}:${index + 1}: patch-tool residue`)
    })
  }
}

// The browser half takes its look from the DSH theme (M4 round 1, D24): no literal colours, pixel font
// sizes or hard-coded radii under src/client; styles.css maps the roles once (scripts/lib/style-rules.mjs).
for (const file of sourceFiles('src/client')) {
  const text = readFileSync(file, 'utf8')
  for (const problem of styleProblems(file.split(sep).join('/'), text)) problems.push(problem)
  // Every control names itself (M4 round 9, D34): a glyph-only button needs an aria-label.
  for (const problem of a11yProblems(file.split(sep).join('/'), text)) problems.push(problem)
}

if (problems.length > 0) {
  console.error(`check-manifest: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}
console.log(`check-manifest: OK (${pkg.name}@${pkg.version})`)
