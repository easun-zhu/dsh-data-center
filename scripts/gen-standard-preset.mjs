/**
 * Generates packages/data-center/src/host/preset/standard-template.ts from the installed dsh-web-app
 * Standard preset. The workbench preset (registered by the Host plugin) mounts these rows — minus
 * `persona`, which the DBA persona replaces — filtered by the preset-capability switches, so the template
 * must stay a verbatim copy: `--check` regenerates in memory and fails when the committed file is stale.
 *
 * The YAML is parsed with the installation's own `yaml` package, `!!js` scalars keeping the Loader's
 * serialized form (`{ __jsExpr }`). A Desktop installation lives inside app.asar, which plain Node cannot
 * read; the script re-runs itself through the DSH runtime (`DSH_NODE_EXECUTABLE` as Node) and skips when no
 * installation is locatable.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const target = join(root, 'packages', 'data-center', 'src', 'host', 'preset', 'standard-template.ts')
const check = process.argv.includes('--check')
const installDir = process.env.DSH_INSTALL_DIR
const webAppDir = installDir === undefined ? undefined : resolve(installDir, '..', 'dsh-web-app')
const standardPath = webAppDir === undefined ? undefined : join(webAppDir, 'presets', 'standard.patch.yml')

if (standardPath === undefined || !existsSync(standardPath)) {
  const electron = process.env.DSH_NODE_EXECUTABLE
  if (standardPath !== undefined && electron !== undefined && process.versions.electron === undefined) {
    const result = spawnSync(electron, [fileURLToPath(import.meta.url), ...(check ? ['--check'] : [])], {
      stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    process.exit(result.status ?? 1)
  }
  console.log(`gen-standard-preset: skipped (${standardPath === undefined ? 'DSH_INSTALL_DIR is not set' : `Standard preset not readable at ${standardPath}`})`)
  process.exit(0)
}

const require = createRequire(join(resolve(installDir, '..', '..'), 'package.json'))
const YAML = require('yaml')
const document = YAML.parse(readFileSync(standardPath, 'utf8'), {
  customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value) => ({ __jsExpr: value }) }],
})
const declaration = document[0]?.insert?.[0]
if (declaration?.id !== 'preset-standard' || declaration.config?.id !== 'standard' || !Array.isArray(declaration.config?.plugins)) {
  throw new Error(`unexpected Standard preset layout in ${standardPath}`)
}
const version = JSON.parse(readFileSync(join(webAppDir, 'package.json'), 'utf8')).version
const rows = declaration.config.plugins.filter((row) => row.id !== 'persona')
if (rows.length !== declaration.config.plugins.length - 1) throw new Error('Standard preset has no `persona` row to replace')

const output = [
  '/* @generated from the installed dsh-web-app presets/standard.patch.yml by scripts/gen-standard-preset.mjs — do not edit. */',
  "import type { PresetRow } from './rows.ts'",
  '',
  '/** The installed preset this template mirrors; `npm run check:preset-drift` regenerates and compares. */',
  `export const STANDARD_TEMPLATE_SOURCE = ${JSON.stringify(`dsh-web-app@${version} presets/standard.patch.yml`)}`,
  "/** Standard mode's plugin rows verbatim (`persona` removed: the DBA persona replaces it); `!!js` scalars keep their Loader form. */",
  `export const STANDARD_ROWS: readonly PresetRow[] = ${JSON.stringify(rows, null, 2)}`,
  '',
].join('\n')

if (check) {
  if (!existsSync(target) || readFileSync(target, 'utf8') !== output) {
    console.error(`gen-standard-preset: ${target} is stale; run \`node scripts/gen-standard-preset.mjs\``)
    process.exit(1)
  }
  console.log(`gen-standard-preset: template current (${rows.length} Standard rows from dsh-web-app@${version})`)
} else {
  writeFileSync(target, output)
  console.log(`gen-standard-preset: wrote ${target} (${rows.length} Standard rows from dsh-web-app@${version})`)
}
