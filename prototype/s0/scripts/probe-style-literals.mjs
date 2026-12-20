// Probe (M4 round 1): where do literal colours / pixel font sizes / hard-coded radii / font stacks / shadows
// live in src/client? Read-only; the rules themselves move into scripts/check-manifest.mjs.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const RULES = {
  color: /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/g,
  fontSize: /fontSize:\s*['"`]?[\d.]+(?=['"`\s,}])|font:\s*['"`][^'"`]*\d+px/g,
  radius: /borderRadius:\s*['"`]?[\d.]+(?=['"`\s,}])/g,
  fontFamily: /fontFamily:/g,
  shadow: /boxShadow:/g,
}

function files(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files(full, out)
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full)
  }
  return out
}

const rows = []
for (const file of files('src/client')) {
  const text = readFileSync(file, 'utf8')
  const row = { file: relative('src/client', file).split('\\').join('/') }
  for (const [name, re] of Object.entries(RULES)) row[name] = (text.match(re) ?? []).length
  row.total = Object.keys(RULES).reduce((sum, name) => sum + row[name], 0)
  rows.push(row)
}
rows.sort((a, b) => b.total - a.total)
console.log(`files: ${rows.length}`)
console.log('file'.padEnd(44), Object.keys(RULES).map((n) => n.padStart(10)).join(''), 'total'.padStart(7))
for (const row of rows.filter((r) => r.total > 0)) console.log(row.file.padEnd(44), Object.keys(RULES).map((n) => String(row[n]).padStart(10)).join(''), String(row.total).padStart(7))
const totals = {}
for (const name of Object.keys(RULES)) totals[name] = rows.reduce((s, r) => s + r[name], 0)
console.log('TOTAL', totals)
