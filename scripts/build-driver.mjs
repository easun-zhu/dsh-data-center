import { mkdirSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import esbuild from 'esbuild'

const name = process.argv[2]
if (!name) { console.error('usage: node scripts/build-driver.mjs <mysql|postgres|sqlite|oracle>'); process.exit(2) }
const dir = `packages/driver-${name}`
const outdir = `${dir}/lib`
rmSync(outdir, { recursive: true, force: true })
mkdirSync(outdir, { recursive: true })
await esbuild.build({
  entryPoints: [`${dir}/src/index.ts`],
  outfile: `${outdir}/driver.js`, bundle: true, format: 'esm', platform: 'node', target: 'node20',
  sourcemap: true, logLevel: 'warning',
  banner: { js: "import { createRequire as __dshDcCreateRequire } from 'node:module'; const require = __dshDcCreateRequire(import.meta.url);" },
})
if (name === 'sqlite') {
  await esbuild.build({
    entryPoints: [`${dir}/src/runner.ts`], outfile: `${outdir}/sqlite-runner.js`, bundle: true,
    format: 'esm', platform: 'node', target: 'node22', sourcemap: true, logLevel: 'warning',
  })
}
const check = spawnSync(process.execPath, ['--check', `${outdir}/driver.js`], { encoding: 'utf8' })
if (check.status !== 0) { console.error(check.stderr); process.exit(1) }
console.log(`build-driver(${name}): OK`)
