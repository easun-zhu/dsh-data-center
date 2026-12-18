/**
 * Produce the installable copy of the package under stage/<name>/: package.json plus exactly the
 * `files` whitelist. DSH's bundle installer copies a whole directory, so the source tree (docs/,
 * prototype/, test/) must never be handed to it directly.
 * Usage: node scripts/stage.mjs   (after npm run build)
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
const target = join('stage', pkg.name)
rmSync(target, { recursive: true, force: true })
mkdirSync(target, { recursive: true })
cpSync('package.json', join(target, 'package.json'))

let copied = 0
for (const entry of pkg.files ?? []) {
  if (!existsSync(entry)) throw new Error(`package.json "files" names a missing path: ${entry} (run npm run build first)`)
  cpSync(entry, join(target, entry), { recursive: statSync(entry).isDirectory() })
  copied += 1
}
console.log(`stage: ${target} (${copied} file entries + package.json) — install with plugin_manager install_bundle from this directory`)
