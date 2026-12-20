// One-off follow-up to codemod-styles.mjs (M4 round 1): the edit grid's `disabled()` style helper is
// gone — every button carries a real `disabled` attribute, which `.dc-btn:disabled` styles.
import { readFileSync, writeFileSync } from 'node:fs'

const file = 'src/client/page/TableDataView.tsx'
const before = readFileSync(file, 'utf8')
const after = before.replace(/ style=\{\{ \.\.\.disabled\([^}]*\) \}\}/g, '')
console.log('removed disabled() spreads:', (before.match(/style=\{\{ \.\.\.disabled\(/g) ?? []).length)
if (after !== before) writeFileSync(file, after)
