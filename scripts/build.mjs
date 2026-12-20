/**
 * Build both halves of the plugin.
 *
 * Host (lib/index.js, lib/tools.js): ESM for the DSH Host. `@deepseek-ai/*` and `zod` stay external so
 * they resolve to the running profile's copies at runtime (one zod instance, the one storage-domain
 * validates with). `mysql2` is bundled because the profile has no copy of it.
 *
 * Client (lib/client.js): the browser module-loader registration contract
 *   window.__ModuleLoader__.load({ id: "<pkg>", factory: (require) => { var module = {exports:{}}; ... } });
 * with platform-shared modules (react) external, served from the browser module table.
 *
 * SQLite runner (lib/sqlite-runner.js): the child process the SQLite adapter spawns (design §7.2: a
 * process, because node:sqlite cannot be interrupted inside a C++ step loop). Plain ESM, node:sqlite
 * built in, nothing external — it runs under the Host's Node or Electron-as-Node (ELECTRON_RUN_AS_NODE).
 */
import { readFileSync } from 'node:fs'
import esbuild from 'esbuild'

const PKG = 'dsh-data-center'

await esbuild.build({
  entryPoints: { index: 'src/host/index.ts', tools: 'src/host/tools.ts' },
  outdir: 'lib',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  external: ['@deepseek-ai/*', 'zod'],
  sourcemap: true,
  // mysql2 is CommonJS: bundled into ESM it reaches node builtins through esbuild's `__require`
  // shim, which needs a real `require` in scope (profile Host, M0 install finding).
  banner: { js: "import { createRequire as __dshDcCreateRequire } from 'node:module'; const require = __dshDcCreateRequire(import.meta.url);" },
  logLevel: 'info',
})

await esbuild.build({
  entryPoints: { client: 'src/client/index.ts' },
  outdir: 'lib',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  external: ['react', 'react/jsx-runtime', 'react-dom'],
  // styles.css rides inside the bundle as text; client/index.ts injects it (M4 round 1, D24).
  loader: { '.css': 'text' },
  banner: {
    js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PKG)}, factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;`,
  },
  footer: { js: 'return module.exports; } });' },
  logLevel: 'info',
})

await esbuild.build({
  entryPoints: { 'sqlite-runner': 'src/host/adapters/sqlite/runner.ts' },
  outdir: 'lib',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'info',
})

const text = readFileSync('lib/client.js', 'utf8')
const head = `window.__ModuleLoader__.load({ id: ${JSON.stringify(PKG)}, factory: (require) => {`
if (!text.startsWith(head)) throw new Error('client bundle contract: banner mismatch')
if (!text.trimEnd().endsWith('return module.exports; } });')) throw new Error('client bundle contract: footer mismatch')
console.log(`client bundle contract OK: lib/client.js (${text.length} bytes)`)
