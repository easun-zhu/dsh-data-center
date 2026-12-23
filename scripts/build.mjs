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
  editor: `${CORE}/src/client/workbench/SqlEditor.tsx`,
  'i18n-en': `${CORE}/src/client/chunks/i18n-en.ts`,
  exporters: `${CORE}/src/client/workbench/exporters.ts`,
}
const CLIENT_LOADER_BANNER = 'window.__ModuleLoader__.load({ id: "dsh-data-center", factory: (require) => {'
const CLIENT_SHELL_BANNER = `var __dshDcClientBaseUrl = (typeof document !== "undefined" && document.currentScript && document.currentScript.src) || "";\n${CLIENT_LOADER_BANNER}\nwindow.__dshDcRuntime = window.__dshDcRuntime || {};\nwindow.__dshDcRuntime.require = require;\nwindow.__dshDcRuntime.baseUrl = __dshDcClientBaseUrl;\nwindow.__dshDcRuntime.factories = window.__dshDcRuntime.factories || {};\nwindow.__dshDcRuntime.loaded = window.__dshDcRuntime.loaded || {};\nwindow.__dshDcRuntime.loading = window.__dshDcRuntime.loading || {};\nvar module = { exports: {} }; var exports = module.exports;`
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

// Optional client code is shipped as separate classic scripts under lib/client-chunks/. Each one
// registers a factory on the global chunk runtime; the shell's chunk-loader injects the script
// relative to its own URL and invokes the factory with the module loader's `require`.
mkdirSync(`${CORE}/lib/client-chunks`, { recursive: true })
const chunkBuilds = []
for (const [name, entry] of Object.entries(CLIENT_CHUNKS)) {
  const banner = `(function(){var h=globalThis.__dshDcRuntime=globalThis.__dshDcRuntime||{factories:{},loaded:{},loading:{}};h.factories[${JSON.stringify(name)}]=function(require){\nvar module = { exports: {} }; var exports = module.exports;`
  const footer = 'return module.exports;};})();'
  const result = await esbuild.build({ ...clientCommon, entryPoints: [entry], outfile: `${CORE}/lib/client-chunks/${name}.js`, banner: { js: banner }, footer: { js: footer }, metafile: true })
  const text = readFileSync(`${CORE}/lib/client-chunks/${name}.js`, 'utf8')
  if (!text.startsWith('(function(){var h=globalThis.__dshDcRuntime=')) throw new Error(`client chunk ${name}: banner mismatch`)
  if (!text.trimEnd().endsWith(footer)) throw new Error(`client chunk ${name}: footer mismatch`)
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
for (const file of readdirSync(`${CORE}/lib/client-chunks`).filter((name) => name.endsWith('.js')).sort()) {
  report.bundles[`packages/data-center/lib/client-chunks/${file}`] = readFileSync(`${CORE}/lib/client-chunks/${file}`).length
}
writeFileSync('build-report.json', JSON.stringify(report, null, 2) + '\n')
