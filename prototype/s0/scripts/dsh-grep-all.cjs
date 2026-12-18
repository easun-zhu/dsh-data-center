// Literal-term search across the .ts/.tsx/.css sources of every DSH package inside the ASAR
// (ASAR-aware: run via DSH's Electron). Usage: dsh-grep-all.cjs <literal-term> [maxHits] [filter-regex]
const fs = require('node:fs')
const path = require('node:path')
const anchor = process.env.DSH_INSTALL_DIR
const [, , term, maxArg, filterArg] = process.argv
const max = Number(maxArg || 30)
const filter = filterArg === undefined ? null : new RegExp(filterArg)
const nm = path.dirname(path.dirname(anchor))
let shown = 0
function walk(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (shown >= max) return
    if (entry.isDirectory()) { walk(full); continue }
    if (!/\.tsx?$/.test(entry.name) && !/\.css$/.test(entry.name)) continue
    const rel = path.relative(nm, full).replaceAll('\\', '/')
    if (filter !== null && !filter.test(rel)) continue
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length && shown < max; i += 1) {
      if (lines[i].includes(term)) {
        shown += 1
        console.log(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`)
      }
    }
  }
}
walk(nm)
if (shown === 0) console.log(`(no match for ${JSON.stringify(term)})`)
else if (shown >= max) console.log(`(truncated at ${max})`)
