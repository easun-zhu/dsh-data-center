/**
 * Build every package independently:
 *   driver-sdk → core Host/Client/tools → four DriverPacks (each with its own native deps).
 * Core Host never bundles a database library; DriverPacks bundle only their own.
 */
import { readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import esbuild from 'esbuild'

await import('./build-sdk.mjs')

// Generated RPC bindings are committed; a stale generated source is a build failure.
const generate = spawnSync(process.execPath, ['scripts/generate-api.mjs', '--check'], { encoding: 'utf8' })
if (generate.status !== 0) { console.error(generate.stderr || generate.stdout); process.exit(1) }

for (const name of ['mysql', 'postgres', 'sqlite', 'oracle']) {
  const result = spawnSync(process.execPath, ['scripts/build-driver.mjs', name], { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

const CORE = 'packages/data-center'
rmSync(`${CORE}/lib`, { recursive: true, force: true })
mkdirSync(`${CORE}/lib`, { recursive: true })
await esbuild.build({
  entryPoints: { index: `${CORE}/src/host/index.ts`, tools: `${CORE}/src/host/tools.ts` },
  outdir: `${CORE}/lib`, bundle: true, format: 'esm', platform: 'node', target: 'node20',
  external: ['@deepseek-ai/*', 'zod'], sourcemap: true, logLevel: 'warning',
  banner: { js: "import { createRequire as __dshDcCreateRequire } from 'node:module'; const require = __dshDcCreateRequire(import.meta.url);" },
})
await esbuild.build({
  entryPoints: { client: `${CORE}/src/client/index.tsx` },
  outdir: `${CORE}/lib`, bundle: true, format: 'cjs', platform: 'browser', target: 'es2022', minify: true,
  external: ['react', 'react/jsx-runtime', 'react-dom'], loader: { '.css': 'text' }, sourcemap: false, logLevel: 'warning',
  banner: { js: `window.__ModuleLoader__.load({ id: "dsh-data-center", factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;` },
  footer: { js: 'return module.exports; } });' },
})
const client = readFileSync(`${CORE}/lib/client.js`, 'utf8')
if (!client.startsWith('window.__ModuleLoader__.load({ id: "dsh-data-center", factory: (require) => {')) throw new Error('client bundle contract: banner mismatch')
if (!client.trimEnd().endsWith('return module.exports; } });')) throw new Error('client bundle contract: footer mismatch')
console.log(`build: core client ${client.length} bytes`)

// A tiny build report is consumed by budgets and documentation; it never affects runtime.
const report = {}
for (const file of [`${CORE}/lib/index.js`, `${CORE}/lib/tools.js`, `${CORE}/lib/client.js`,
  ...['mysql', 'postgres', 'sqlite', 'oracle'].flatMap((name) => [
    `packages/driver-${name}/lib/driver.js`, ...(name === 'sqlite' ? [`packages/driver-${name}/lib/sqlite-runner.js`] : []),
  ])]) {
  try { report[file] = readFileSync(file).length } catch { /* optional */ }
}
writeFileSync('build-report.json', JSON.stringify(report, null, 2) + '\n')
