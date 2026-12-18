// Literal-term search inside ASAR files (ASAR-aware: run via DSH's Electron).
// Usage: dsh-grep.cjs <package-dir-name> <relative-file> <literal-term> [maxLines]
const fs = require('node:fs')
const path = require('node:path')
const anchor = process.env.DSH_INSTALL_DIR
const [, , pkg, rel, term, maxArg] = process.argv
const file = path.join(path.dirname(anchor), pkg, rel)
const max = Number(maxArg || 30)
const text = fs.readFileSync(file, 'utf8')
const lines = text.split(/\r?\n/)
let shown = 0
for (let i = 0; i < lines.length && shown < max; i += 1) {
  if (lines[i].includes(term)) {
    shown += 1
    console.log(`${i + 1}: ${lines[i].slice(0, 220)}`)
  }
}
if (shown === 0) console.log(`(no match for ${JSON.stringify(term)} in ${file})`)
else if (shown === max) console.log(`(truncated at ${max} matches)`)
