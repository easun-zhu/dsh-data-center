/**
 * Architecture gates for v2. These checks fail on product vocabulary and dependency drift, not
 * on formatting. Generated bindings are verified against the single API source.
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'

const root = resolve('.')
const problems = []
const generated = spawnSync(process.execPath, ['scripts/generate-api.mjs', '--check'], { encoding: 'utf8' })
if (generated.status !== 0) problems.push(generated.stderr.trim() || generated.stdout.trim() || 'generated RPC bindings are stale')

// DSH's gateway derives live SRC parameter names from the bundled method text, while the Client
// sends the wire names from ROUTES. A bundler-renamed parameter (for example afterSeq -> afterSeq2)
// otherwise mounts successfully but fails on its first RPC call. Check the build artifact that ships.
const builtIndex = 'packages/data-center/lib/index.js'
if (existsSync(builtIndex)) {
  const builtText = readFileSync(builtIndex, 'utf8')
  const generatedText = readFileSync('packages/data-center/src/client/generated-api.ts', 'utf8')
  const routes = JSON.parse(/const ROUTES = (.*) as const/s.exec(generatedText)?.[1] ?? '[]')
  const classStart = builtText.indexOf('var DatabaseController = class')
  const classEnd = builtText.indexOf('\n};\n_init =', classStart)
  const builtSignatures = new Map()
  if (classStart >= 0 && classEnd > classStart) {
    for (const match of builtText.slice(classStart, classEnd).matchAll(/^  ([A-Za-z_$][\w$]*)\(([^)]*)\) \{/gm)) {
      builtSignatures.set(match[1], match[2].split(',').map((name) => name.trim()).filter(Boolean))
    }
  }
  for (const route of routes) {
    const expected = [...route.params, ...(route.stream === true ? ['signal'] : [])]
    const actual = builtSignatures.get(route.method)
    if (actual === undefined || JSON.stringify(actual) !== JSON.stringify(expected)) {
      problems.push(`built Remote ${route.method}: bundled parameter names ${JSON.stringify(actual)} do not match wire names ${JSON.stringify(expected)}`)
    }
  }
} else {
  problems.push(`${builtIndex} is missing; build before running the architecture check`)
}

function files(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) files(full, out)
    else if (/\.(ts|tsx|mjs|cjs|js)$/.test(name)) out.push(full)
  }
  return out
}
const show = (file) => relative(root, file).split(sep).join('/')
const core = 'packages/data-center/src'
const product = /\b(mysql|postgres|postgresql|sqlite|oracle|oceanbase|sqlserver|sql server|oceanbase-mysql|oceanbase-oracle)\b/i

for (const file of files(`${core}/host`)) {
  const text = readFileSync(file, 'utf8')
  if (product.test(text)) problems.push(`${show(file)}: core Host contains a product id/branch; product facts belong in a DriverPack manifest`)
  if (/@dsh-data-center\/driver-(mysql|postgres|sqlite|oracle)|packages\/driver-|\.\.\/\.\.\/driver-/.test(text)) problems.push(`${show(file)}: core Host imports a concrete DriverPack`)
  if (/from ['"]\.\.\/\.\.\/\.\.\/src\//.test(text)) problems.push(`${show(file)}: core Host reaches outside packages/`)
}

for (const file of files(`${core}/client`)) {
  const text = readFileSync(file, 'utf8')
  if (file.endsWith('generated-api.ts')) continue
  if (/@dsh-data-center\/driver-sdk\/(runtime|contract)|@dsh-data-center\/driver-(mysql|postgres|sqlite|oracle)/.test(text)) problems.push(`${show(file)}: Client imports runtime/SDK facet or DriverPack`)
  if (/from ['"](?:node:|\.\.\/\.\.\/host|\.\.\/host)/.test(text)) problems.push(`${show(file)}: Client imports Host or Node-only code`)
  if (text.includes('@deepseek-ai/dsh-cycles') || text.includes('@deepseek-ai/dsh-storage')) problems.push(`${show(file)}: Client imports Host-only DSH package`)
  if (/from ['"]\.\.\/\.\.\/shared\/(schemas|api)['"]/.test(text) && !/import\s+type/.test(text.split('\n').find((line) => line.includes('../shared/api')) ?? '')) {
    problems.push(`${show(file)}: Client may import shared/api only with import type (schemas are Host-side)`)
  }
}

for (const name of ['mysql', 'postgres', 'sqlite', 'oracle']) {
  const dir = `packages/driver-${name}/src`
  for (const file of files(dir)) {
    const text = readFileSync(file, 'utf8')
    if (/(?:from|import)\s*(?:\(\s*)?['"][^'"]*(?:packages\/data-center|@dsh-data-center\/driver-(?!sdk)|\.\.\/\.\.\/data-center)/.test(text)) problems.push(`${show(file)}: DriverPack imports core or another DriverPack`)
    if (/from ['"]@(?:deepseek-ai\/dsh-(?:storage|tools|typert)|dsh-data-center\/client)/.test(text)) problems.push(`${show(file)}: DriverPack imports a DSH Host/Client implementation`)
  }
}

const oldWords = /\b(?:enum\s+(?:Engine|Flavor|SqlDialect)|type\s+(?:Engine|Flavor|SqlDialect)\b)/g
for (const file of files(core).concat(files('packages/driver-sdk/src'))) {
  const text = readFileSync(file, 'utf8')
  if (oldWords.test(text)) problems.push(`${show(file)}: closed Engine/Flavor/SqlDialect vocabulary is forbidden in v2`)
  oldWords.lastIndex = 0
}

// The v2 storage format must never read/write the old domain name as a literal in production code.
for (const file of files(`${core}/host/storage`)) {
  const text = readFileSync(file, 'utf8')
  if (/['"]dsh_data_center['"]/.test(text)) problems.push(`${show(file)}: old dsh_data_center domain is not part of v2`)
}

if (problems.length > 0) {
  console.error(`check-architecture: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}
console.log('check-architecture: OK')
