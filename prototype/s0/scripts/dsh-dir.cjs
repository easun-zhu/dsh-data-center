// Lists one directory inside the ASAR (ASAR-aware: run via DSH's Electron). Usage: dsh-dir.cjs <package-dir-name> [subdir]
const fs = require('node:fs')
const path = require('node:path')
const anchor = process.env.DSH_INSTALL_DIR
const base = path.join(path.dirname(anchor), process.argv[2] || 'dsh-experimental-forge')
const sub = process.argv[3] || ''
const dir = path.join(base, sub)
console.log(dir)
try {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    console.log(`${entry.isDirectory() ? 'd' : 'f'} ${entry.name}${entry.isDirectory() ? '' : ' ' + fs.statSync(full).size}`)
  }
} catch (error) {
  console.log('ERR', error.message)
}
