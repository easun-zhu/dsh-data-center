/**
 * Build one DriverPack. Every `packages/driver-*` workspace is built the same way:
 *   src/index.ts → lib/driver.js, plus any extra entries the pack declares in package.json
 *   under "dshDataCenter".entries (for example SQLite's killable runner). The core build
 *   scripts never name a driver, so a new pack needs no change outside its own directory.
 */
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import esbuild from 'esbuild'

const name = process.argv[2]
if (!name) { console.error('usage: node scripts/build-driver.mjs <driver-name>'); process.exit(2) }
const dir = `packages/driver-${name}`
const pkg = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'))
if (pkg.name !== `@dsh-data-center/driver-${name}`) { console.error(`${dir}: package name must be @dsh-data-center/driver-${name}`); process.exit(1) }
const extra = pkg.dshDataCenter?.entries ?? {}
const outdir = `${dir}/lib`
rmSync(outdir, { recursive: true, force: true })
mkdirSync(outdir, { recursive: true })

const banner = { js: "import { createRequire as __dshDcCreateRequire } from 'node:module'; const require = __dshDcCreateRequire(import.meta.url);" }
// zod is provided by the DSH runtime (core peer-depends on it); the SDK's wire schemas are inlined, zod is not.
const common = { bundle: true, format: 'esm', platform: 'node', target: 'node22', sourcemap: true, logLevel: 'warning', external: ['zod'] }
await esbuild.build({ ...common, banner, entryPoints: [`${dir}/src/index.ts`], outfile: `${outdir}/driver.js` })
// Extra entries (runners) are standalone processes and do not need the require shim.
for (const [outputName, source] of Object.entries(extra)) {
  await esbuild.build({ ...common, entryPoints: [`${dir}/${source}`], outfile: `${outdir}/${outputName}.js` })
}

for (const file of ['driver.js', ...Object.keys(extra).map((key) => `${key}.js`)]) {
  const check = spawnSync(process.execPath, ['--check', `${outdir}/${file}`], { encoding: 'utf8' })
  if (check.status !== 0) { console.error(check.stderr); process.exit(1) }
}
console.log(`build-driver(${name}): OK`)
