// One-off follow-up to codemod-styles.mjs (M4 round 1): button variants carry the base class.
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
  const after = before.replace(/className="(dc-btn-(?:primary|ghost|danger|danger-solid))"/g, (_, variant) => { n++; return `className="dc-btn ${variant}"` })
  if (after !== before) writeFileSync(file, after)
}
console.log('variant class fixes:', n)
