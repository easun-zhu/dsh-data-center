// Checks that esbuild can bundle oracledb (Thin mode) the way build.mjs bundles the Host: no loader needed
// for the Thick-mode binaries, since _initCLib is only reached from initOracleClient(), which we never call.
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const dir = mkdtempSync(join(tmpdir(), 'dc-oracle-bundle-'))
const out = join(dir, 'bundle.mjs')
const result = await build({
  stdin: { contents: "import oracledb from 'oracledb'; export const info = () => ({ version: oracledb.versionString, thin: oracledb.thin }); export { oracledb }", resolveDir: process.cwd(), loader: 'ts' },
  outfile: out, bundle: true, format: 'esm', platform: 'node', target: 'node20', external: ['@deepseek-ai/*', 'zod'],
  banner: { js: "import { createRequire as __dshDcCreateRequire } from 'node:module'; const require = __dshDcCreateRequire(import.meta.url);" },
  logLevel: 'warning', metafile: true,
})
const warnings = result.warnings.map((w) => w.text.split('\n')[0])
const bundled = Object.keys(result.metafile.inputs).filter((f) => f.includes('oracledb')).length
const mod = await import(pathToFileURL(out).href)
console.log('bundled oracledb files:', bundled, '| warnings:', warnings.length, warnings.slice(0, 3))
console.log('loaded from bundle:', mod.info())
rmSync(dir, { recursive: true, force: true })
