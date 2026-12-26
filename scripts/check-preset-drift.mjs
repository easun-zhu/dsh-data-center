/**
 * Keeps the workbench preset's Standard template current and completely switched:
 *   1. `gen-standard-preset.mjs --check` regenerates the template from the installed Standard preset and
 *      fails when the committed copy is stale.
 *   2. Every Standard row other than `persona` belongs to exactly one capability switch, so a switch off
 *      removes its rows and nothing else, and no switch names a row the template no longer has.
 * Both steps skip (exit 0) when no DSH installation is locatable, so a build outside DSH still passes.
 */
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PRESET_CAPABILITY_GROUPS } from '../packages/data-center/src/shared/preset-capabilities.ts'
import { STANDARD_ROWS, STANDARD_TEMPLATE_SOURCE } from '../packages/data-center/src/host/preset/standard-template.ts'

const here = dirname(fileURLToPath(import.meta.url))
const generated = spawnSync(process.execPath, [resolve(here, 'gen-standard-preset.mjs'), '--check'], { stdio: 'inherit' })
if (generated.status !== 0) process.exit(generated.status ?? 1)

const owners = new Map()
const problems = []
for (const group of PRESET_CAPABILITY_GROUPS) {
  for (const rowId of group.rows) {
    if (owners.has(rowId)) problems.push(`row "${rowId}" is switched by both ${owners.get(rowId)} and ${group.key}`)
    owners.set(rowId, group.key)
    if (!STANDARD_ROWS.some((row) => row.id === rowId)) problems.push(`switch "${group.key}" names row "${rowId}", which ${STANDARD_TEMPLATE_SOURCE} no longer has`)
  }
}
for (const row of STANDARD_ROWS) if (!owners.has(row.id)) problems.push(`Standard row "${row.id}" belongs to no capability switch; add it to shared/preset-capabilities.ts or mount it unconditionally`)

if (problems.length > 0) {
  console.error(`check-preset-drift: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log(`check-preset-drift: template current; ${STANDARD_ROWS.length} Standard rows each owned by one of ${PRESET_CAPABILITY_GROUPS.length} switches`)
