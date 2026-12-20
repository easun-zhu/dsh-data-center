/**
 * Dependency rules of design §2.1, checked at build time over every .ts/.tsx under src/.
 *
 *   1. shared/ depends on zod (and node builtins) only.
 *   2. Host: remote → domain → ports ← adapters; tools/index/config → domain; storage and ai are reached
 *      only through domain; adapters never reference domain.
 *   3. Client: page → views/stores → remote → shared; page → editor/grid/exporters; views → grid/exporters
 *      (the data grid copies through the exporters); stores → grid (a result tab keeps its grid view);
 *      editor/grid/exporters import shared and their own module only (the editor brings CodeMirror, the grid
 *      stays free of it).
 *   4. Across modules only `<module>/index.ts` may be imported; deep paths stay inside their module.
 *   5. Client never references Host code; drivers (`mysql2`, `pg`) live only in their adapter folder;
 *      Host-side DSH packages are imported only by host/.
 *
 * Usage: node scripts/check-boundaries.mjs   (exit 1 on the first violation set)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, dirname, sep } from 'node:path'

const ROOT = resolve('src')
const HOST = 'host', CLIENT = 'client', SHARED = 'shared'

/** Module = the first two directory levels under src/ (shared, host, host/domain, client/page …). */
function moduleOfDir(relativeDir) {
  const parts = relativeDir.length === 0 ? [] : relativeDir.split(sep)
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0]
}

/** module → modules it may import (besides itself). */
const ALLOWED = {
  [SHARED]: [],
  // Host entries may wire any Host module.
  [HOST]: [HOST, 'host/domain', 'host/ports', 'host/adapters', 'host/storage', 'host/ai', 'host/remote'],
  'host/remote': ['host/domain', 'host/ports', 'host/storage', 'host/adapters', HOST],
  'host/domain': ['host/ports'],
  'host/adapters': ['host/ports'],
  // storage implements the Domain's repository ports; it never reaches a driver.
  'host/storage': ['host/domain'],
  'host/ai': ['host/domain'],
  // Client entries may wire any Client module.
  [CLIENT]: [CLIENT, 'client/page', 'client/views', 'client/stores', 'client/remote', 'client/editor', 'client/grid', 'client/exporters'],
  'client/page': ['client/views', 'client/stores', 'client/editor', 'client/grid', 'client/exporters'],
  'client/views': ['client/stores', 'client/grid', 'client/exporters'],
  // The results store keeps a tab's grid view (sort / filters / hidden columns, M4 round 3); grid/ has no dependencies itself.
  'client/stores': ['client/remote', 'client/grid'],
  'client/remote': [],
  'client/editor': [],
  'client/grid': [],
  'client/exporters': [],
}
/** Every module may import shared/ (through its index). */
const ALWAYS = [SHARED]

/** Bare-package rules per half. */
const BARE = {
  [SHARED]: { allow: ['zod'], builtin: true },
  host: { allow: ['@deepseek-ai/*', 'zod', 'mysql2', 'pg', 'oracledb'], builtin: true },
  client: { allow: ['@deepseek-ai/*', 'react', 'react/jsx-runtime', 'react-dom'], builtin: false },
  // CodeMirror lives only in client/editor (design §4: the editor is the one place that needs it).
  'client/editor': { allow: ['@deepseek-ai/*', 'react', 'react/jsx-runtime', 'react-dom', 'codemirror', '@codemirror/*', '@lezer/*'], builtin: false },
  // fflate's zipSync writes the XLSX container (M4 round 8, D30); only the exporters touch it.
  'client/exporters': { allow: ['@deepseek-ai/*', 'fflate'], builtin: false },
}

/** Driver package → the only folder that may import it. */
const DRIVER_HOMES = { mysql2: 'host/adapters/mysql', pg: 'host/adapters/postgres', oracledb: 'host/adapters/oracle' }
/** Built-in modules that stand in for a driver → the only folder that may import them. */
const BUILTIN_DRIVER_HOMES = { 'node:sqlite': 'host/adapters/sqlite' }

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(entry) && !entry.endsWith('.d.ts')) out.push(full)
  }
  return out
}

function moduleOf(file) {
  return moduleOfDir(relative(ROOT, dirname(file)))
}

function exists(file) {
  try { statSync(file); return true } catch { return false }
}

/** Resolve a relative specifier the way NodeNext does for .ts sources. */
function resolveRelative(from, specifier) {
  const base = resolve(dirname(from), specifier)
  const candidates = [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]
  return candidates.find(exists)
}

const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]|(?:^|\n)\s*import\(\s*['"]([^'"]+)['"]\s*\)/g
const LINE_RE = /\n/g

function importsOf(file) {
  const text = readFileSync(file, 'utf8')
  const found = []
  for (const match of text.matchAll(IMPORT_RE)) {
    const specifier = match[1] ?? match[2]
    const line = 1 + text.slice(0, match.index).split(LINE_RE).length - 1 + (match[0].startsWith('\n') ? 1 : 0)
    found.push({ specifier, line })
  }
  return found
}

const errors = []

// Remote controllers are called through a ctx-rebinding Proxy: true private fields cannot be read through it.
for (const file of walk(join(ROOT, 'host', 'remote'))) {
  const text = readFileSync(file, 'utf8')
  if (/(^|\n)\s*(readonly\s+)?#[a-zA-Z_]/.test(text)) {
    errors.push(`${relative(process.cwd(), file).split(sep).join('/')}: #private fields are not allowed in host/remote (Gateway invokes methods through a Proxy)`)
  }
}

for (const file of walk(ROOT)) {
  const module = moduleOf(file)
  const dir = relative(ROOT, dirname(file))
  const half = module.split('/')[0]
  const shown = relative(process.cwd(), file).split(sep).join('/')
  for (const { specifier, line } of importsOf(file)) {
    const at = `${shown}:${line}`
    if (specifier.startsWith('.')) {
      const target = resolveRelative(file, specifier)
      if (target === undefined) { errors.push(`${at}: cannot resolve "${specifier}"`); continue }
      // Package-level files (locale/*.json) are outside src/; they only need to resolve.
      if (!target.startsWith(ROOT)) continue
      const targetModule = moduleOf(target)
      if (targetModule === module) continue
      const allowed = [...ALWAYS, ...(ALLOWED[module] ?? [])]
      if (!allowed.includes(targetModule)) {
        errors.push(`${at}: ${module} may not import ${targetModule} ("${specifier}")`)
        continue
      }
      if (half !== targetModule.split('/')[0] && targetModule !== SHARED) {
        errors.push(`${at}: ${module} may not import the other half ("${specifier}")`)
        continue
      }
      // Root files of a half (host/config.ts, client/locales.ts) are entries' siblings, not a deep module path.
      const targetDir = relative(ROOT, dirname(target))
      const isRootFile = targetDir === targetModule && /[/\\]index\.tsx?$/.test(target) === false
      const isIndex = /[/\\]index\.tsx?$/.test(target) || isRootFile
      if (!isIndex) errors.push(`${at}: cross-module import must go through ${targetModule}/index.ts ("${specifier}")`)
      continue
    }
    // A module's own rule (client/editor may import CodeMirror) wins over the half's rule.
    const rules = BARE[module] ?? BARE[half]
    if (rules === undefined) { errors.push(`${at}: no bare-import rule for module ${module}`); continue }
    if (specifier.startsWith('node:')) {
      // A built-in that stands in for a driver (node:sqlite) lives only in its adapter folder.
      const builtinHome = BUILTIN_DRIVER_HOMES[specifier]
      if (builtinHome !== undefined && dir.split(sep).join('/') !== builtinHome) {
        errors.push(`${at}: "${specifier}" is imported outside ${builtinHome}`)
      }
      continue
    }
    if (rules.builtin && isBuiltin(specifier)) continue
    const pkg = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0]
    const driverHome = DRIVER_HOMES[pkg]
    if (driverHome !== undefined && dir.split(sep).join('/') !== driverHome) {
      errors.push(`${at}: "${pkg}" is imported outside ${driverHome}`)
      continue
    }
    if (!rules.allow.some((pattern) => pattern.endsWith('*') ? pkg.startsWith(pattern.slice(0, -1)) : pkg === pattern)) {
      errors.push(`${at}: ${module} may not import "${pkg}"`)
    }
  }
}

function isBuiltin(name) {
  try { return process.getBuiltinModule?.(name) !== undefined } catch { return false }
}

if (errors.length > 0) {
  console.error(`check-boundaries: ${errors.length} violation(s)`)
  for (const error of errors) console.error(`  ${error}`)
  process.exit(1)
}
console.log('check-boundaries: OK')
