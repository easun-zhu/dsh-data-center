// One-off follow-up to codemod-styles.mjs (M4 round 1): where the two passes each added a className to the
// same element (`<td className="dc-mono" className="dc-td">`), merge them into one attribute.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

function files(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files(full, out)
    else if (/\.tsx$/.test(entry)) out.push(full)
  }
  return out
}
let n = 0
for (const file of files('src/client')) {
  const before = readFileSync(file, 'utf8')
  const after = before.replace(/className="([^"]+)" className="([^"]+)"/g, (_, a, b) => { n++; return `className="${a} ${b}"` })
  if (after !== before) writeFileSync(file, after)
}
console.log('merged className pairs:', n)
