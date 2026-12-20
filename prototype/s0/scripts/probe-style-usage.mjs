// Probe (M4 round 1): how are the `ui.*` style entries spread across src/client, and which `--dsw-alias-*`
// tokens does the client reference? Read-only.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

function files(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files(full, out)
    else if (/\.(ts|tsx)$/.test(entry)) out.push(full)
  }
  return out
}
const all = files('src/client').map((file) => ({ file: relative('src/client', file).split('\\').join('/'), text: readFileSync(file, 'utf8') }))
const uiCounts = {}
for (const { text } of all) for (const m of text.matchAll(/\bui\.([A-Za-z]+)/g)) uiCounts[m[1]] = (uiCounts[m[1]] ?? 0) + 1
console.log('ui.* usage:', Object.entries(uiCounts).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}=${v}`).join(' '))
const tokens = new Map()
for (const { file, text } of all) for (const m of text.matchAll(/var\((--[\w-]+)/g)) tokens.set(m[1], (tokens.get(m[1]) ?? new Set()).add(file))
console.log(`tokens referenced: ${tokens.size}`)
for (const [token, set] of [...tokens].sort()) console.log(' ', token, `[${[...set].join(', ')}]`)
const raw = all.filter(({ file }) => file !== 'views/styles.ts').flatMap(({ file, text }) => [...text.matchAll(/border(?:Top|Bottom|Left|Right)?:\s*'1px solid/g)].map(() => file))
console.log('1px borders outside styles.ts:', raw.length)
const classNameSites = all.reduce((s, { text }) => s + [...text.matchAll(/className=/g)].length, 0)
console.log('existing className= sites:', classNameSites)
const buttons = all.reduce((s, { text }) => s + [...text.matchAll(/<button\b/g)].length, 0)
console.log('<button sites:', buttons)
const selects = all.reduce((s, { text }) => s + [...text.matchAll(/<select\b/g)].length, 0)
console.log('<select sites:', selects)
const inputs = all.reduce((s, { text }) => s + [...text.matchAll(/<input\b/g)].length, 0)
console.log('<input sites:', inputs)
