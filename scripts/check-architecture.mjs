/**
 * Architecture gates for v2. These checks fail on product vocabulary, dependency drift and
 * layering violations. They scan source text (not the bundle) with the rules below; every regex
 * here was written against a concrete bypass that an earlier version missed.
 *
 * Rules (design §4.2):
 *   R1  core (host/, shared/, client/) names no database product or driver library
 *   R2  core Host imports no DriverPack, no driver library, nothing outside packages/
 *   R3  DriverPacks import neither core nor another DriverPack nor DSH Host/Client implementation
 *   R4  Client imports no Host code, Node builtins, SDK runtime/contract, or any DriverPack
 *   R5  Client imports shared/api and shared/schemas as types only
 *   R6  only host/runtime/ touches DriverSession / ProductRuntime.connect
 *   R7  the ROUTES value (RPC authority) is only read under host/remote/
 *   R8  every persisted table schema declares schemaVersion
 *   R9  the closed Engine/Flavor/SqlDialect vocabulary and the old domain literal are forbidden
 *   R10 generated RPC bindings are current and the shipped bundle kept wire parameter names
 *   R11 cordis Service subclasses declare no `#private` member (cordis calls their methods with a Proxy `this`)
 *   R12 raw DriverSession/facet types stay inside SessionRuntime's private adapter files
 *   R13 query use cases cross QueryRuntimePort instead of coordinating individual runtime managers
 *   R14 runtime/application terminal and change side effects use the durable outbox, never hooks
 *   R15 feature ids come from the shared feature catalog, never from raw string literals
 *   R16 workbench views dispatch commands/stores and never call the generated API client directly
 *   R17 application services depend on runtime ports, never on concrete runtime managers
 *   R18 raw facet maps and the SessionOperations factory stay inside the SessionRuntime adapter
 *   R19 every feature slice contributes its Host module, schema, and (unless core-required) Client consumer
 *   R20 Host application/runtime code uses RuntimeEnvironment for clocks and timers, never ambient globals
 */
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { discoverDriverDirs } from './packages.mjs'

const root = resolve('.')
const problems = []
const core = 'packages/data-center/src'
const drivers = discoverDriverDirs().map((dir) => `packages/${dir}`)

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
const read = (file) => readFileSync(file, 'utf8')
const generated = new Set([`${core}/host/remote/generated-controller.ts`, `${core}/client/generated-api.ts`])
const isGenerated = (file) => generated.has(show(file))

/** Strip comments so neither a discarded mention nor a comment-hidden bypass reaches the regexes. */
function stripComments(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
}

// ---- R10: generated bindings are current; the shipped bundle kept wire parameter names ---------
const generateCheck = spawnSync(process.execPath, ['scripts/generate-api.mjs', '--check'], { encoding: 'utf8' })
if (generateCheck.status !== 0) problems.push(generateCheck.stderr.trim() || generateCheck.stdout.trim() || 'generated RPC bindings are stale')

// DSH's gateway derives live SRC parameter names from the bundled method text, while the Client
// sends the wire names from ROUTES. A bundler-renamed parameter (for example afterSeq -> afterSeq2)
// otherwise mounts successfully but fails on its first RPC call. Check the build artifact that ships.
const builtIndex = 'packages/data-center/lib/index.js'
if (!existsSync(builtIndex)) problems.push(`${builtIndex} is missing; build before running the architecture check`)
else {
  const builtText = read(builtIndex)
  const generatedText = read(`${core}/client/generated-api.ts`)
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
}

// ---- R1: product vocabulary belongs to DriverPacks only ---------------------------------------
// Word boundaries alone miss library names (mysql2, oracledb, better-sqlite3); list them explicitly.
const PRODUCT = /\b(?:mysql2?|postgres(?:ql)?|pg|sqlite3?|better-sqlite3|oracledb?|oceanbase(?:-(?:mysql|oracle))?|sql\s*server|sqlserver|mariadb)\b/i
// Two sanctioned exceptions. (1) Design §8.2: the CodeMirror module registry keyed by exact
// editorLanguageId maps ids to language modules and contains no SQL, branching or field logic.
// (2) The JDBC settings PREVIEW fixture (2026-12-27): like a manifest view it names products
// (labels, compatibility modes, URL templates) while the Host's JdbcRegistry does not exist yet;
// it holds display data only and goes away with the allowlist entry once the Host serves the view.
const PRODUCT_ID_ALLOWLIST = new Set([`${core}/client/workbench/editor-dialects.ts`, `${core}/client/workbench/settings/jdbc-preview-fixture.ts`])
for (const file of files(`${core}/host`)) {
  if (isGenerated(file)) continue
  const text = stripComments(read(file))
  if (PRODUCT.test(text)) problems.push(`${show(file)}: core Host contains a product id/branch; product facts belong in a DriverPack manifest`)
}

// ---- R12: the raw driver session and facets never cross the SessionRuntime boundary -----------
// SessionOperations wraps each facet method for one busy lease. Keeping the raw SDK interfaces out
// of every other file prevents an application service from retaining a facet or bypassing the
// capacity, deadline, broken-session and ownership checks.
const SESSION_INTERNALS = new Set([
  `${core}/host/runtime/session-runtime.ts`,
  `${core}/host/runtime/session-operations.ts`,
  `${core}/host/runtime/lease-table.ts`,
  // Runtime-side wire validation of what the facets return; part of the same private adapter.
  `${core}/host/runtime/driver-output.ts`,
])
const RAW_SESSION_TYPES = /\b(?:DriverSession|ContinueRequest|RowsChunk|CatalogFacet|ContinuationFacet|EditFacet|PlannerFacet|SessionAdminFacet|TransactionFacet)\b/
for (const file of files(core)) {
  if (SESSION_INTERNALS.has(show(file))) continue
  if (RAW_SESSION_TYPES.test(stripComments(read(file)))) problems.push(`${show(file)}: raw DriverSession/facet types may only be used inside SessionRuntime`)
}

// ---- R13: query use cases cannot coordinate individual runtime managers ------------------------
const QUERY_RUNTIME_MANAGERS = /\b(?:ExecutionSupervisor|ResultStore|ResultSourceManager|TransactionManager)\b/
for (const file of [`${core}/host/application/query.ts`, `${core}/host/agent-tools.ts`]) {
  if (QUERY_RUNTIME_MANAGERS.test(stripComments(read(file)))) {
    problems.push(`${show(file)}: query use cases must go through QueryRuntimePort, not coordinate runtime managers directly`)
  }
}

// ---- R14: terminal/change side effects cannot return to fire-and-forget hook properties -------
const FIRE_AND_FORGET_HOOK = /\b(?:onTerminal|onChanged)\b/
for (const file of files(`${core}/host`)) {
  if (isGenerated(file)) continue
  if (FIRE_AND_FORGET_HOOK.test(stripComments(read(file)))) {
    problems.push(`${show(file)}: terminal/change side effects must use the durable outbox and TerminalProcessor, not a callback hook`)
  }
}

// ---- R15: feature ids live in shared/features.ts; Host and Client reference FEATURE_SLICES ------
// shared/features.ts is the catalog itself; shared/api.ts declares audit action names (a distinct
// vocabulary that happens to share the `session.kill` spelling), so both are exempt.
const RAW_FEATURE_ID = /['"](?:query\.execute|query\.cancel|result\.continue|transaction\.managed|catalog\.browse|catalog\.ddl|catalog\.routines|catalog\.search|planner\.estimated|planner\.analyze|session\.list|session\.kill|data\.edit)['"]/
const FEATURE_ID_OWNERS = new Set([`${core}/shared/features.ts`, `${core}/shared/api.ts`])
for (const file of files(core)) {
  if (isGenerated(file) || FEATURE_ID_OWNERS.has(show(file))) continue
  if (RAW_FEATURE_ID.test(stripComments(read(file)))) problems.push(`${show(file)}: raw feature id literal; reference FEATURE_SLICES from shared/features.ts instead`)
}

// ---- R16: workbench views never call the generated API client directly ---------------------------
// Views dispatch through WorkbenchContext.commands (or a store command). The diagnostics poller, the
// settings dialog's driver registry and the input-trigger mention source are headless controllers
// outside the view layer.
const VIEW_API_EXCEPTIONS = new Set([`${core}/client/workbench/workbench-hooks.ts`, `${core}/client/workbench/diagnostics.ts`, `${core}/client/workbench/driver-registry.ts`, `${core}/client/workbench/settings/jdbc-settings.ts`, `${core}/client/workbench/mentions.ts`, `${core}/client/workbench/bridge.ts`])
for (const file of files(`${core}/client/workbench`)) {
  if (VIEW_API_EXCEPTIONS.has(show(file))) continue
  const text = stripComments(read(file))
  if (/\bapi\.[A-Za-z_$][\w$]*\s*\(|\bstores\.api\./.test(text)) problems.push(`${show(file)}: workbench view calls the generated API client directly; dispatch through commands instead`)
}
for (const file of files(`${core}/shared`)) {
  if (PRODUCT.test(stripComments(read(file)))) problems.push(`${show(file)}: shared contracts contain a product id; product facts belong in a DriverPack manifest`)
}
for (const file of files(`${core}/client`)) {
  if (isGenerated(file)) continue
  if (PRODUCT_ID_ALLOWLIST.has(show(file))) continue
  if (PRODUCT.test(stripComments(read(file)))) problems.push(`${show(file)}: Client contains a product id/branch; render from the manifest/authoring profile instead`)
}
const corePkg = JSON.parse(read('packages/data-center/package.json'))
const DB_LIBRARY = /^(?:mysql2|pg|oracledb|sqlite3|better-sqlite3|mariadb)$/
for (const section of ['dependencies', 'peerDependencies']) {
  for (const name of Object.keys(corePkg[section] ?? {})) if (DB_LIBRARY.test(name)) problems.push(`packages/data-center/package.json: core depends on database library "${name}"`)
}

// ---- R2 / R6: core Host dependency direction and DriverSession encapsulation ------------------
const DRIVER_IMPORT = /@dsh-data-center\/driver-(?!sdk)['"]|packages\/driver-(?!sdk)|['"]\.\.\/\.\.\/driver-/
for (const file of files(`${core}/host`)) {
  if (isGenerated(file)) continue
  const text = stripComments(read(file))
  if (DRIVER_IMPORT.test(text)) problems.push(`${show(file)}: core Host imports a concrete DriverPack`)
  if (/(?:from|import\s*\(\s*)['"](?:mysql2|pg|oracledb|sqlite3|better-sqlite3|mariadb)(?:\/[^'"]*)?['"]/.test(text)) problems.push(`${show(file)}: core Host imports a database library`)
  if (/from ['"](?:\.\.\/)+src\//.test(text) && !show(file).startsWith(`${core}/`)) problems.push(`${show(file)}: core Host reaches outside packages/data-center/src`)
  if (/from ['"](?:(?:\.\.\/)+){4,}/.test(text)) problems.push(`${show(file)}: core Host reaches outside packages/`)
  if (!show(file).startsWith(`${core}/host/runtime/`)) {
    if (/\bDriverSession\b/.test(text) && !/import\s+type/.test(text.slice(0, text.indexOf('DriverSession')))) problems.push(`${show(file)}: only host/runtime/ may reference DriverSession`)
    if (/\bruntime\.connect\(/.test(text)) problems.push(`${show(file)}: only host/runtime/ may call ProductRuntime.connect`)
    // SessionOperations is the controlled per-call boundary; raw base methods remain runtime-only.
    if (/\bsession\.(?:execute|probe|cancel|close)\s*\(/.test(text)) problems.push(`${show(file)}: only host/runtime/ may call DriverSession.execute/probe/cancel/close`)
  }
}

// ---- R3: DriverPacks depend on the SDK and their own library only -----------------------------
// One sanctioned exception (design §8.1): the JDBC bundle reuses the native packs' product knowledge
// through their `knowledge` entries (facet factories, dialects, error tables — no database library).
// The subpath resolves to the packs' sources (tsconfig `paths`), so driver-jdbc takes no built dependency.
const JDBC_KNOWLEDGE_IMPORTS = /^@dsh-data-center\/driver-(?:postgres|oracle|mysql)\/knowledge$/
for (const dir of drivers) {
  for (const file of files(`${dir}/src`)) {
    const text = stripComments(read(file))
    for (const match of text.matchAll(/(?:from\s*|import\s*\(\s*|require\s*\(\s*)['"]([^'"]+)['"]/g)) {
      const spec = match[1]
      if (spec.startsWith('node:')) continue
      if (spec === '@dsh-data-center/driver-sdk' || /^@dsh-data-center\/driver-sdk\/(wire|cells|runtime|contract|sql)$/.test(spec)) continue
      if (spec.startsWith('.') && !/\.\.\/\.\.\//.test(spec)) continue
      if (show(file).startsWith('packages/driver-jdbc/src/') && JDBC_KNOWLEDGE_IMPORTS.test(spec)) continue
      if (/data-center|packages\/driver-/.test(spec) || /^@dsh-data-center\/driver-(?!sdk)/.test(spec)) problems.push(`${show(file)}: DriverPack imports core or another DriverPack (${spec})`)
      else if (/^@deepseek-ai\/dsh-(?:storage|tools|typert|client|credentials|storage-domain)/.test(spec)) problems.push(`${show(file)}: DriverPack imports a DSH Host/Client implementation (${spec})`)
    }
  }
  const pkg = JSON.parse(read(`${dir}/package.json`))
  for (const name of Object.keys(pkg.dependencies ?? {})) {
    if (/^@dsh-data-center\/driver-(?!sdk)|^dsh-data-center$|^@deepseek-ai\/dsh-(?:storage|tools|typert|client|credentials|storage-domain)/.test(name)) problems.push(`${dir}/package.json: DriverPack depends on core/DSH implementation (${name})`)
  }
}

// ---- R4 / R5: Client is browser-only and consumes shared contracts as types --------------------
const IMPORT = /import\s+(type\s+)?([\s\S]*?)\s+from\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g
for (const file of files(`${core}/client`)) {
  if (isGenerated(file)) continue
  const text = stripComments(read(file))
  for (const match of text.matchAll(IMPORT)) {
    const isType = match[1] === 'type '
    const clause = match[2] ?? ''
    const spec = match[3] ?? match[4] ?? match[5]
    if (/^node:/.test(spec)) problems.push(`${show(file)}: Client imports Node builtins (${spec})`)
    if (/^@dsh-data-center\/driver-sdk\/(runtime|contract)$/.test(spec) || /^@dsh-data-center\/driver-(?!sdk)/.test(spec)) problems.push(`${show(file)}: Client imports SDK runtime/contract or a DriverPack (${spec})`)
    if (/^\.\.\/(\.\.\/)?host\//.test(spec) || /^dsh-data-center\/(?!client)/.test(spec)) problems.push(`${show(file)}: Client imports Host code (${spec})`)
    if (/^@deepseek-ai\/dsh-(?:cycles|storage|storage-domain|tools|typert|credentials)/.test(spec)) problems.push(`${show(file)}: Client imports a Host-only DSH package (${spec})`)
    if (/\/shared\/(?:api|schemas)(?:\.ts)?$/.test(spec) && !isType) {
      const specifiers = clause.replace(/[{}]/g, '').split(',').map((part) => part.trim()).filter((part) => part !== '' && !part.startsWith('type '))
      if (specifiers.length > 0) problems.push(`${show(file)}: Client may import shared/api|schemas only as types (value import: ${specifiers.join(', ')})`)
    }
  }
}

// ---- R7: the RPC authority is only read by the remote layer --------------------------------------
for (const file of files(`${core}/host`)) {
  if (isGenerated(file) || show(file).startsWith(`${core}/host/remote/`)) continue
  if (/\bROUTES\b/.test(stripComments(read(file)))) problems.push(`${show(file)}: ROUTES may only be read under host/remote/`)
}

// ---- R6b: module-level client state is bundled exactly once --------------------------------------
// Every client chunk is bundled on its own (scripts/build.mjs: one esbuild bundle per entry, only
// React external), so a module imported at runtime by both the shell and a lazy chunk exists twice
// with separate state. A module with top-level mutable state must therefore belong to exactly one
// bundle; the shell reaches the chunk's copy through client/shell-bindings.ts, never by importing it.
const SHELL_ENTRY = `${core}/client/index.tsx`
const CHUNK_ENTRIES = [`${core}/client/workbench/Workbench.tsx`, `${core}/client/workbench/settings/SettingsDialogs.tsx`, `${core}/client/workbench/SqlEditor.tsx`, `${core}/client/chunks/i18n-en.ts`]
const BRIDGED_STATE_MODULES = new Map([[`${core}/client/i18n.ts`, 'the shell hands its bound translator to chunks through installLocale()']])
function resolveImport(fromFile, spec) {
  if (!spec.startsWith('.')) return undefined
  const base = resolve(dirname(fromFile), spec)
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return relative(root, candidate).split(sep).join('/')
  }
  return undefined
}
function runtimeClosure(entry) {
  const seen = new Set()
  const stack = [entry.split(sep).join('/')]
  while (stack.length > 0) {
    const file = stack.pop()
    if (seen.has(file)) continue
    seen.add(file)
    for (const match of stripComments(read(file)).matchAll(IMPORT)) {
      const clause = match[2] ?? ''
      const values = clause.replace(/[{}]/g, '').split(',').map((part) => part.trim().replace(/^.*\bas\s+/g, '')).filter((part) => part !== '' && !part.startsWith('type '))
      if (match[1] === 'type ' || values.length === 0) continue
      const resolved = resolveImport(file, match[3] ?? match[4] ?? match[5])
      if (resolved !== undefined) stack.push(resolved)
    }
  }
  return seen
}
const shellClosure = runtimeClosure(SHELL_ENTRY)
const chunkClosure = new Set()
for (const entry of CHUNK_ENTRIES) for (const file of runtimeClosure(entry)) chunkClosure.add(file)
for (const file of shellClosure) {
  if (!chunkClosure.has(file) || BRIDGED_STATE_MODULES.has(file)) continue
  if (/^(?:let|var)\s/m.test(stripComments(read(file)))) problems.push(`${show(file)}: module-level state bundled into both the shell and a lazy chunk (chunks are bundled on their own; hand it over through client/shell-bindings.ts)`)
}
for (const [file, reason] of BRIDGED_STATE_MODULES) {
  if (!shellClosure.has(file) || !chunkClosure.has(file)) problems.push(`${show(file)}: listed as bridged chunk state but no longer shared (${reason})`)
}
for (const file of files(`${core}/host`)) {
  if (isGenerated(file) || /\/remote\/base\.ts$/.test(show(file))) continue
  if (/extends\s+(?:TypertRemoteService|DatabaseRemoteBase)\b/.test(stripComments(read(file)))) problems.push(`${show(file)}: Remote methods may only be declared by the generated controller`)
}

// ---- R8: every persisted table schema declares schemaVersion -------------------------------------
const specText = stripComments(read(`${core}/host/storage/spec.ts`))
// Schemas are split per slice under shared/schemas/ and re-exported by shared/schemas.ts; scan every source.
const schemaTexts = files(`${core}/shared/schemas`).map((file) => stripComments(read(file)))
function schemaBody(name) {
  for (const schemaText of schemaTexts) {
    const start = schemaText.search(new RegExp(`export const ${name}\\s*=\\s*z\\.object\\(\\{`))
    if (start < 0) continue
    let depth = 0
    let index = schemaText.indexOf('{', start)
    for (; index < schemaText.length; index += 1) {
      if (schemaText[index] === '{') depth += 1
      else if (schemaText[index] === '}') { depth -= 1; if (depth === 0) break }
    }
    return schemaText.slice(start, index + 1)
  }
  return undefined
}
for (const match of specText.matchAll(/domainTable\(\s*\w+\s*,\s*['"][\w-]+['"]\s*,\s*(\w+)\s*\)/g)) {
  const body = schemaBody(match[1])
  if (body === undefined) problems.push(`storage/spec.ts: table schema ${match[1]} is not an exported z.object in shared/schemas/*`)
  else if (!/\bschemaVersion\s*:/.test(body)) problems.push(`shared/schemas: persisted schema ${match[1]} must declare schemaVersion`)
}

// ---- R9: closed vocabulary and the retired domain never return ----------------------------------
const OLD_WORDS = /\b(?:enum|type|interface|class)\s+(?:Engine|Flavor|SqlDialect)\b|\bimport\s*\{[^}]*\b(?:Engine|Flavor|SqlDialect)\b[^}]*\}/
for (const file of files(core).concat(files('packages/driver-sdk/src'))) {
  if (OLD_WORDS.test(stripComments(read(file)))) problems.push(`${show(file)}: closed Engine/Flavor/SqlDialect vocabulary is forbidden in v2`)
}
for (const file of files(`${core}/host`)) {
  if (isGenerated(file)) continue
  if (/dsh_data_center(?!_)/.test(stripComments(read(file)))) problems.push(`${show(file)}: the old dsh_data_center domain is not part of v2 (only dsh_data_center_* domains exist)`)
}

// ---- R11: cordis Service subclasses keep `#private` out of their methods ----------------------------
// cordis 4 wraps every Service (TypertRemoteService included) in a traceable Proxy and hands each method a
// shadow Proxy as `this` (createShadowMethod), so a `#member` access fails V8's brand check on every
// context-mediated call: the workbench mounted fine and every RPC failed with "Receiver must be an instance
// of class anonymous". TypeScript `private` compiles to prototype methods and survives that receiver.
const SERVICE_CLASS = /class\s+([A-Za-z_$][\w$]*)\s+extends\s+(?:TypertRemoteService|Service|DatabaseRemoteBase)\b/g
function braceBody(text, start) {
  let depth = 0
  let index = text.indexOf('{', start)
  for (; index < text.length; index += 1) {
    if (text[index] === '{') depth += 1
    else if (text[index] === '}') { depth -= 1; if (depth === 0) break }
  }
  return text.slice(start, index + 1)
}
for (const file of files(`${core}/host`).concat(drivers.flatMap((dir) => files(`${dir}/src`)))) {
  if (isGenerated(file)) continue
  const text = stripComments(read(file))
  for (const match of text.matchAll(SERVICE_CLASS)) {
    const member = braceBody(text, match.index).match(/^[ \t]*(?:static[ \t]+)?(?:get[ \t]+|set[ \t]+)?#[A-Za-z_]\w*/m)
    if (member) problems.push(`${show(file)}: ${match[1]} extends a cordis Service and declares "${member[0].trim()}"; cordis calls Service methods with a Proxy as this, so use TypeScript private instead`)
  }
}

// ---- R17: application code depends on runtime ports, never runtime managers ----------------------
// The composition root (kernel.ts) is the only place that may name and wire concrete managers.
const RUNTIME_MANAGER = /\b(?:SessionRuntime|ConnectionSessions|ExecutionSupervisor|ResultStore|ResultSourceManager|TransactionManager|TaskCenter|WorkScheduler|GenerationReaper|ArtifactStore|LeaseTable)\b/
// Ports plus the pure contract types an application service legitimately names.
const APPLICATION_RUNTIME_MODULES = new Set([
  'session-runtime-port.ts', 'query-runtime-port.ts', 'transaction-runtime-port.ts', 'task-runtime-port.ts',
  'browse-session-port.ts', 'lease-table.ts', 'environment.ts', 'session-operations.ts',
])
const applicationFiles = files(`${core}/host/application`)
if (existsSync(`${core}/host/agent-tools.ts`)) applicationFiles.push(`${core}/host/agent-tools.ts`)
for (const file of applicationFiles) {
  const text = stripComments(read(file))
  const manager = RUNTIME_MANAGER.exec(text)
  if (manager) problems.push(`${show(file)}: application code names runtime manager "${manager[0]}"; depend on a runtime port instead`)
  for (const match of text.matchAll(/from\s+['"](?:\.\.?\/runtime\/)([^'"]+)['"]/g)) {
    if (!APPLICATION_RUNTIME_MODULES.has(match[1])) {
      problems.push(`${show(file)}: application imports runtime module "${match[1]}"; import one of the ports instead`)
    }
  }
}

// ---- R18: raw facets and the SessionOperations factory never leave the SessionRuntime adapter ----
// R12 keeps raw DriverSession/facet types inside the runtime; this rule keeps the value-level bypass
// shut too: outside the adapter's private files nothing may read `session.facets` or build the
// controlled operations wrapper from a DriverSession of its own.
const SESSION_ADAPTER = new Set([
  `${core}/host/runtime/session-runtime.ts`,
  `${core}/host/runtime/session-operations.ts`,
  `${core}/host/runtime/driver-output.ts`,
])
for (const file of files(core)) {
  if (isGenerated(file) || SESSION_ADAPTER.has(show(file))) continue
  const text = stripComments(read(file))
  if (/\.facets\b/.test(text)) problems.push(`${show(file)}: raw driver facet map access must stay inside SessionRuntime`)
  if (/\bsessionOperations\s*\(/.test(text)) problems.push(`${show(file)}: SessionOperations must only be built by SessionRuntime.use`)
}

// ---- R19: every feature slice contributes its Host module, schema and Client consumer ------------
const featuresText = stripComments(read(`${core}/shared/features.ts`))
const slices = []
for (const line of featuresText.split(/\r?\n/)) {
  const match = /^ {2}([A-Za-z_$][\w$]*): \{ (.+) \},?$/.exec(line)
  if (match === null) continue
  slices.push({
    name: match[1],
    keys: [...match[2].matchAll(/([A-Za-z_$][\w$]*):\s*'([^']+)'/g)].map((key) => ({ key: key[1], id: key[2] })),
  })
}
if (slices.length === 0) problems.push('shared/features.ts: could not read FEATURE_SLICES')
const hostSliceFiles = files(`${core}/host/features`).filter((file) => !/\/(?:index|types|limits)\.ts$/.test(show(file)))
const sliceModuleByFile = new Map()
for (const file of hostSliceFiles) {
  const declared = /slice:\s*'([^']+)'/.exec(stripComments(read(file)))
  if (declared !== null) sliceModuleByFile.set(file, declared[1])
}
const featuresIndex = stripComments(read(`${core}/host/features/index.ts`))
const clientText = files(`${core}/client`).filter((file) => !isGenerated(file)).map((file) => stripComments(read(file))).join('\n')
for (const slice of slices) {
  const moduleFile = [...sliceModuleByFile].find(([, name]) => name === slice.name)?.[0]
  if (moduleFile === undefined) {
    problems.push(`shared/features.ts: slice "${slice.name}" has no Host FeatureModule`)
    continue
  }
  const moduleText = stripComments(read(moduleFile))
  const base = moduleFile.split(/[\\/]/).pop()
  if (!featuresIndex.includes(`'./${base}'`) || !new RegExp(`from\\s+['"]\\./${base.replace(/\./g, '\\.')}['"]`).test(featuresIndex)) {
    problems.push(`host/features/index.ts: slice "${slice.name}" (${base}) is not imported and contributed to FEATURE_MODULES`)
  }
  const schemaImport = new RegExp(`from\\s+['"]\\.\\./\\.\\./shared/schemas/${slice.name}\\.ts['"]`)
  if (!existsSync(`${core}/shared/schemas/${slice.name}.ts`) || !schemaImport.test(moduleText)) {
    problems.push(`${show(moduleFile)}: slice "${slice.name}" must own shared/schemas/${slice.name}.ts and mount it as schema`)
  }
  for (const { key, id } of slice.keys) {
    const reference = `FEATURE_SLICES.${slice.name}.${key}`
    const line = moduleText.split(/\r?\n/).find((candidate) => candidate.includes(reference))
    if (line === undefined) {
      problems.push(`${show(moduleFile)}: feature "${id}" is missing its Host definition (${reference})`)
      continue
    }
    const coreRequired = /required:\s*true/.test(line)
    if (!coreRequired && !clientText.includes(reference)) {
      problems.push(`${show(moduleFile)}: feature "${id}" has no Client gate/consumer (${reference}) and is not core-required`)
    }
  }
}

// ---- R20: application/runtime deadlines and time come from RuntimeEnvironment -------------------
// DeadlineScheduler is the one implementation allowed to create native timers. Storage id helpers
// retain Date.now defaults for isolated repository construction; Kernel always injects its clock.
const TIME_ENVIRONMENT_EXCEPTIONS = new Set([
  `${core}/host/runtime/deadline.ts`,
  `${core}/host/storage/repositories.ts`,
])
const AMBIENT_TIME = /AbortSignal\.timeout|\bDate\.now\s*\(|(?<![\w$.])set(?:Timeout|Interval)\s*\(/
for (const file of files(`${core}/host`)) {
  if (isGenerated(file) || TIME_ENVIRONMENT_EXCEPTIONS.has(show(file))) continue
  const match = AMBIENT_TIME.exec(stripComments(read(file)))
  if (match !== null) problems.push(`${show(file)}: ambient "${match[0]}" bypasses RuntimeEnvironment clock/scheduler`)
}

if (problems.length > 0) {
  console.error(`check-architecture: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}
console.log('check-architecture: OK')
