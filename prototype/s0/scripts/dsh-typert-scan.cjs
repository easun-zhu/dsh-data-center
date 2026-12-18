// Scans DSH packages inside the ASAR for Typert publication (./typert, ./client/typert, ./remote exports).
const fs = require('node:fs')
const path = require('node:path')
const anchor = process.env.DSH_INSTALL_DIR
const nm = path.dirname(anchor)
for (const name of fs.readdirSync(nm).sort()) {
  const manifest = path.join(nm, name, 'package.json')
  if (!fs.existsSync(manifest)) continue
  let json
  try { json = JSON.parse(fs.readFileSync(manifest, 'utf8')) } catch { continue }
  const exportsField = json.exports
  const keys = exportsField && typeof exportsField === 'object' && !Array.isArray(exportsField) ? Object.keys(exportsField) : []
  const typert = keys.filter((key) => /typert|remote/.test(key))
  if (typert.length === 0) continue
  const libDir = path.join(nm, name, 'lib')
  const artifacts = fs.existsSync(libDir) ? fs.readdirSync(libDir).filter((file) => file.startsWith('typert.')) : []
  console.log(`${name} ${json.version}\n  exports: ${typert.join(', ')}\n  lib: ${artifacts.join(', ') || '(none)'}`)
}
