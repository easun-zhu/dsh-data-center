/**
 * Build the Host half (src/index.ts, src/tools.ts) → lib/*.js as ESM with every package
 * import kept external: harness packages resolve to the running dsh's copies through the
 * profile's runtime resolution, exactly like the user's dsh-cap-manager bundle.
 */
import esbuild from 'esbuild'

for (const entry of ['index', 'tools']) {
  await esbuild.build({
    entryPoints: [`src/${entry}.ts`],
    outfile: `lib/${entry}.js`,
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node20',
    packages: 'external',
    sourcemap: true,
    logLevel: 'info',
  })
}
console.log('host bundle: lib/index.js lib/tools.js')
