// Prints a line range of one file inside a DSH package in the ASAR (ASAR-aware: run via DSH's Electron).
// Usage: dsh-read.cjs <package-dir-name> <rel-file> [from=1] [to=from+199]
const fs = require('node:fs')
const path = require('node:path')
const anchor = process.env.DSH_INSTALL_DIR
const [, , pkg, rel, fromArg, toArg] = process.argv
const from = Number(fromArg || 1)
const to = Number(toArg || from + 199)
const pkgDir = path.join(path.dirname(anchor), pkg)
// dsh-grep-pkg.cjs reports paths relative to <pkg>/src, so accept that form too.
const full = fs.existsSync(path.join(pkgDir, rel)) ? path.join(pkgDir, rel) : path.join(pkgDir, 'src', rel)
const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/)
for (let i = from - 1; i < Math.min(to, lines.length); i += 1) console.log(`${i + 1}: ${lines[i]}`)
console.log(`(${lines.length} lines total)`)
