import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import esbuild from 'esbuild'

const outdir = 'packages/driver-sdk/lib'
rmSync(outdir, { recursive: true, force: true })
mkdirSync(outdir, { recursive: true })
await esbuild.build({
  entryPoints: {
    wire: 'packages/driver-sdk/src/wire.ts', cells: 'packages/driver-sdk/src/cells.ts',
    runtime: 'packages/driver-sdk/src/runtime.ts', contract: 'packages/driver-sdk/src/contract.ts',
    'sql-boundaries': 'packages/driver-sdk/src/sql-boundaries.ts',
  },
  outdir, bundle: true, format: 'esm', platform: 'neutral', target: 'es2022',
  // zod is a peer of every consumer; node builtins belong to the sidecar client (host only) and stay unbundled.
  external: ['zod', 'node:*'], sourcemap: true, logLevel: 'warning',
})

// Declarations are emitted per source module into lib/ so the published package carries its own
// types; exports never point back into this repository's src/ tree. Relative specifiers are
// rewritten from the repository's `.ts` convention to the emitted `.js` files.
const declarations = spawnSync(process.execPath, [
  'node_modules/typescript/bin/tsc', '-p', 'packages/driver-sdk/tsconfig.json',
  '--declaration', '--emitDeclarationOnly', '--outDir', outdir, '--noEmit', 'false',
], { encoding: 'utf8' })
if (declarations.status !== 0) {
  console.error(declarations.stdout || declarations.stderr)
  process.exit(declarations.status ?? 1)
}
const RELATIVE_TS = /(from\s+['"])(\.\/[^'"]+)\.ts(['"])/g
for (const name of readdirSync(outdir).filter((file) => file.endsWith('.d.ts'))) {
  const path = `${outdir}/${name}`
  const source = readFileSync(path, 'utf8')
  const rewritten = source.replace(RELATIVE_TS, '$1$2.js$3')
  if (rewritten !== source) writeFileSync(path, rewritten)
}
console.log('build-sdk: OK')
