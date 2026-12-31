/**
 * Build every package independently:
 *   driver-sdk → DriverPacks (discovered from packages/driver-*) → core Host/Client/tools.
 * Core Host never bundles a database library; each DriverPack bundles only its own.
 */
import { readdirSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import esbuild from 'esbuild'
import { discoverDrivers } from './packages.mjs'

await import('./build-sdk.mjs')

// Generated RPC bindings are committed; a stale generated source is a build failure.
const generate = spawnSync(process.execPath, ['scripts/generate-api.mjs', '--check'], { encoding: 'utf8' })
if (generate.status !== 0) { console.error(generate.stderr || generate.stdout); process.exit(1) }

const drivers = discoverDrivers()
for (const name of drivers) {
  const result = spawnSync(process.execPath, ['scripts/build-driver.mjs', name], { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const CORE = 'packages/data-center'
rmSync(`${CORE}/lib`, { recursive: true, force: true })
mkdirSync(`${CORE}/lib`, { recursive: true })
await esbuild.build({
  entryPoints: { index: `${CORE}/src/host/index.ts`, tools: `${CORE}/src/host/tools.ts` },
  outdir: `${CORE}/lib`, bundle: true, format: 'esm', platform: 'node', target: 'node22',
  external: ['@deepseek-ai/*', 'zod'], sourcemap: true, logLevel: 'warning',
  banner: { js: "import { createRequire as __dshDcCreateRequire } from 'node:module'; const require = __dshDcCreateRequire(import.meta.url);" },
})
const CLIENT_EXTERNAL = ['react', 'react/jsx-runtime', 'react-dom']
const clientCommon = {
  bundle: true, format: 'cjs', platform: 'browser', target: 'es2022', minify: true,
  external: CLIENT_EXTERNAL, loader: { '.css': 'text' }, sourcemap: false, logLevel: 'warning',
}
const CLIENT_CHUNKS = {
  workbench: `${CORE}/src/client/workbench/Workbench.tsx`,
  settings: `${CORE}/src/client/workbench/settings/SettingsDialogs.tsx`,
  editor: `${CORE}/src/client/workbench/SqlEditor.tsx`,
  'result-edit': `${CORE}/src/client/workbench/ResultEditor.tsx`,
  'i18n-en': `${CORE}/src/client/chunks/i18n-en.ts`,
}
const CLIENT_LOADER_BANNER = 'window.__ModuleLoader__.load({ id: "dsh-data-center", factory: (require) => {'
const CLIENT_SHELL_BANNER = `${CLIENT_LOADER_BANNER}\nglobalThis.__dshDataCenterRequire = require;\nvar module = { exports: {} }; var exports = module.exports;`
const CLIENT_FOOTER = 'return module.exports; } });'
const clientBuild = await esbuild.build({
  ...clientCommon,
  entryPoints: { client: `${CORE}/src/client/index.tsx` },
  outdir: `${CORE}/lib`,
  metafile: true,
  banner: { js: CLIENT_SHELL_BANNER },
  footer: { js: CLIENT_FOOTER },
})
const client = readFileSync(`${CORE}/lib/client.js`, 'utf8')
if (!client.includes(CLIENT_LOADER_BANNER)) throw new Error('client bundle contract: banner mismatch')
if (!client.trimEnd().endsWith(CLIENT_FOOTER)) throw new Error('client bundle contract: footer mismatch')
console.log(`build: core client ${client.length} bytes`)

// Optional client code is shipped as DSH package-local chunks beside the entry. DSH's module
// system owns their revisioned URLs, lazy loading, deduplication and HMR; loadChunk only calls the
// scoped `require.async("./client.<name>.js")` supplied to the entry factory.
const chunkBuilds = []
for (const [name, entry] of Object.entries(CLIENT_CHUNKS)) {
  const chunk = `client.${name}.js`
  const banner = `window.__ModuleLoader__.load({ id: "dsh-data-center", chunk: ${JSON.stringify(chunk)}, factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;`
  const result = await esbuild.build({ ...clientCommon, entryPoints: [entry], outfile: `${CORE}/lib/${chunk}`, banner: { js: banner }, footer: { js: CLIENT_FOOTER }, metafile: true })
  const text = readFileSync(`${CORE}/lib/${chunk}`, 'utf8')
  if (!text.startsWith('window.__ModuleLoader__.load({ id: "dsh-data-center", chunk: ')) throw new Error(`client chunk ${name}: banner mismatch`)
  if (!text.trimEnd().endsWith(CLIENT_FOOTER)) throw new Error(`client chunk ${name}: footer mismatch`)
  chunkBuilds.push({ name, metafile: result.metafile })
  console.log(`build: client chunk ${name} ${text.length} bytes`)
}

/** Bytes per top-level source package (workspace package, node_modules dependency or "core"), from the esbuild metafile. */
function attribute(metafiles) {
  const bytes = {}
  for (const metafile of metafiles) {
    for (const [path, info] of Object.entries(metafile.outputs)) {
      if (!path.endsWith('.js')) continue
      for (const [input, contribution] of Object.entries(info.inputs)) {
        const normalized = input.replace(/\\/g, '/')
        const match = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(normalized)
        const key = match === null ? 'core' : match[1]
        bytes[key] = (bytes[key] ?? 0) + contribution.bytesInOutput
      }
    }
  }
  return Object.fromEntries(Object.entries(bytes).sort((a, b) => b[1] - a[1]))
}

// A tiny build report is consumed by budgets and documentation; it never affects runtime.
// Every package's lib/*.js is reported, so a new DriverPack appears without editing this file.
const report = { bundles: {}, clientAttribution: attribute([clientBuild.metafile, ...chunkBuilds.map((chunk) => chunk.metafile)]) }
for (const pkg of ['driver-sdk', 'data-center', ...drivers.map((name) => `driver-${name}`)]) {
  for (const file of readdirSync(`packages/${pkg}/lib`).filter((name) => name.endsWith('.js')).sort()) {
    report.bundles[`packages/${pkg}/lib/${file}`] = readFileSync(`packages/${pkg}/lib/${file}`).length
  }
}
writeFileSync('build-report.json', JSON.stringify(report, null, 2) + '\n')
