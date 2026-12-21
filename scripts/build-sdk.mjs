import { mkdirSync, rmSync } from 'node:fs'
import esbuild from 'esbuild'

const outdir = 'packages/driver-sdk/lib'
rmSync(outdir, { recursive: true, force: true })
mkdirSync(outdir, { recursive: true })
await esbuild.build({
  entryPoints: {
    wire: 'packages/driver-sdk/src/wire.ts', cells: 'packages/driver-sdk/src/cells.ts',
    runtime: 'packages/driver-sdk/src/runtime.ts', contract: 'packages/driver-sdk/src/contract.ts',
  },
  outdir, bundle: true, format: 'esm', platform: 'neutral', target: 'es2022',
  external: ['zod'], sourcemap: true, logLevel: 'warning',
})
console.log('build-sdk: OK')
