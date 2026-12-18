// Lists the module ids a DSH client bundle asks the browser module table for (unique require("...") ids),
// plus its size — tells whether CodeMirror is bundled inside or shared through the table.
// Usage: dsh-client-requires.cjs <package-dir-name>
const fs = require('node:fs')
const path = require('node:path')
const anchor = process.env.DSH_INSTALL_DIR
const [, , pkg] = process.argv
const dir = path.join(path.dirname(anchor), pkg)
const file = path.join(dir, 'lib', 'client.js')
const text = fs.readFileSync(file, 'utf8')
const ids = new Set()
for (const m of text.matchAll(/require\((["'])([^"']+)\1\)/g)) ids.add(m[2])
const pkgJson = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
console.log(`${pkg}@${pkgJson.version} lib/client.js ${text.length} bytes`)
console.log('requires:', [...ids].join(', '))
console.log('deps:', Object.keys({ ...pkgJson.dependencies, ...pkgJson.peerDependencies }).join(', '))
