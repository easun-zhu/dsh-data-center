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
const clientBuild = await esbuild.build({
  entryPoints: { client: `${CORE}/src/client/index.tsx` },
  outdir: `${CORE}/lib`, bundle: true, format: 'cjs', platform: 'browser', target: 'es2022', minify: true,
  external: ['react', 'react/jsx-runtime', 'react-dom'], loader: { '.css': 'text' }, sourcemap: false, logLevel: 'warning',
  metafile: true,
  banner: { js: `window.__ModuleLoader__.load({ id: "dsh-data-center", factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;` },
  footer: { js: 'return module.exports; } });' },
})
const client = readFileSync(`${CORE}/lib/client.js`, 'utf8')
if (!client.startsWith('window.__ModuleLoader__.load({ id: "dsh-data-center", factory: (require) => {')) throw new Error('client bundle contract: banner mismatch')
if (!client.trimEnd().endsWith('return module.exports; } });')) throw new Error('client bundle contract: footer mismatch')
console.log(`build: core client ${client.length} bytes`)

/** Bytes per top-level source package (workspace package, node_modules dependency or "core"), from the esbuild metafile. */
function attribute(metafile) {
  const bytes = {}
  for (const [path, info] of Object.entries(metafile.outputs)) {
    if (!path.endsWith('.js')) continue
    for (const [input, contribution] of Object.entries(info.inputs)) {
      const normalized = input.replace(/\\/g, '/')
      const match = /node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(normalized)
      const key = match === null ? 'core' : match[1]
      bytes[key] = (bytes[key] ?? 0) + contribution.bytesInOutput
    }
  }
  return Object.fromEntries(Object.entries(bytes).sort((a, b) => b[1] - a[1]))
}

// A tiny build report is consumed by budgets and documentation; it never affects runtime.
// Every package's lib/*.js is reported, so a new DriverPack appears without editing this file.
const report = { bundles: {}, clientAttribution: attribute(clientBuild.metafile) }
for (const pkg of ['driver-sdk', 'data-center', ...drivers.map((name) => `driver-${name}`)]) {
  for (const file of readdirSync(`packages/${pkg}/lib`).filter((name) => name.endsWith('.js')).sort()) {
    report.bundles[`packages/${pkg}/lib/${file}`] = readFileSync(`packages/${pkg}/lib/${file}`).length
  }
}
writeFileSync('build-report.json', JSON.stringify(report, null, 2) + '\n')
