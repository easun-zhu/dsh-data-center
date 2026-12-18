// Reports the exact position a strip-types parse error points at (node:module.stripTypeScriptTypes).
const { readFileSync } = require('node:fs')
const { stripTypeScriptTypes } = require('node:module')
for (const file of process.argv.slice(2)) {
  const source = readFileSync(file, 'utf8')
  try {
    stripTypeScriptTypes(source, { mode: 'strip' })
    console.log(`${file}: OK`)
  } catch (error) {
    const line = Number(/:(\d+):(\d+)/.exec(String(error.message))?.[1] ?? 0)
    console.log(`${file}: ${String(error.message).split('\n')[0]}`)
    if (line > 0) console.log(`  line ${line}: ${source.split(/\r?\n/)[line - 1]}`)
  }
}
