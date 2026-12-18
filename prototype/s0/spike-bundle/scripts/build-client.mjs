/**
 * Build the browser half into the client-module registration contract:
 *   window.__ModuleLoader__.load({ id: "<pkg>", factory: (require) => { var module = {exports:{}}; ... return module.exports; } });
 * Platform-shared modules (react) stay external and come from the browser module table.
 */
import { readFileSync } from 'node:fs'
import esbuild from 'esbuild'

const PKG = 'dsh-data-center-s0-spike'
const EXTERNAL = ['react', 'react/jsx-runtime', 'react-dom']

await esbuild.build({
  entryPoints: ['src/client/index.tsx'],
  outfile: 'lib/client.js',
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  external: EXTERNAL,
  banner: {
    js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(PKG)}, factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;`,
  },
  footer: { js: 'return module.exports; } });' },
  logLevel: 'info',
})

const text = readFileSync('lib/client.js', 'utf8')
const head = `window.__ModuleLoader__.load({ id: ${JSON.stringify(PKG)}, factory: (require) => {`
if (!text.startsWith(head)) throw new Error('client bundle contract: banner mismatch')
if (!text.trimEnd().endsWith('return module.exports; } });')) throw new Error('client bundle contract: footer mismatch')
console.log(`client bundle contract OK: lib/client.js (${text.length} bytes)`)
