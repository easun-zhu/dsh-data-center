// Literal-term search across all .ts/.tsx sources of one DSH package inside the ASAR.
// Usage: dsh-grep-pkg.cjs <package-dir-name> <literal-term> [maxHits]
const fs = require('node:fs')
const path = require('node:path')
const anchor = process.env.DSH_INSTALL_DIR
const [, , pkg, term, maxArg] = process.argv
const max = Number(maxArg || 20)
const root = path.join(path.dirname(anchor), pkg, 'src')
let shown = 0
function walk(dir) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) { walk(full); continue }
    if (!/\.tsx?$/.test(entry.name)) continue
    const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/)
    for (let i = 0; i < lines.length && shown < max; i += 1) {
      if (lines[i].includes(term)) {
        shown += 1
        console.log(`${path.relative(root, full)}:${i + 1}: ${lines[i].trim().slice(0, 200)}`)
      }
    }
    if (shown >= max) return
  }
}
walk(root)
if (shown === 0) console.log(`(no match for ${JSON.stringify(term)} under ${pkg}/src)`)
else if (shown >= max) console.log(`(truncated at ${max})`)
