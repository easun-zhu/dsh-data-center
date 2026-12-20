// One-off codemod (M4 round 1, D24): spreads of the look entries of `ui` (`...ui.button`, `...ui.muted`, …)
// inside `style={{ … }}` become a `className` of the matching `dc-` class; layout entries (`ui.row`,
// `ui.scroll`, `ui.border`, `ui.required`, `ui.fieldError`) stay inline. 1px neutral borders become the DSH
// hairline. Anything the scanner cannot rewrite (a `ui` look entry outside a plain spread) is reported for a
// manual fix and then fails typecheck, since the entries are gone from views/styles.ts.
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const CLASS_OF = {
  panel: 'dc-panel', header: 'dc-header',
  button: 'dc-btn', buttonPrimary: 'dc-btn-primary', buttonDanger: 'dc-btn-danger', buttonDangerSolid: 'dc-btn-danger-solid',
  buttonGhost: 'dc-btn-ghost', buttonDisabled: 'dc-btn-disabled',
  input: 'dc-input', label: 'dc-label', muted: 'dc-muted', error: 'dc-error', ok: 'dc-ok', monospace: 'dc-mono',
}
const LOOK = new Set(Object.keys(CLASS_OF))
const RESIDUAL = new RegExp(`\\bui\\.(${[...LOOK].join('|')})\\b`, 'g')
// Second pass: module-local style consts that carry a class (their definitions are deleted by hand).
const LOCAL = {
  'page/ConnectionDetail.tsx': { th: 'dc-th', td: 'dc-td' },
  'page/TableDetail.tsx': { th: 'dc-th', td: 'dc-td', tableStyle: 'dc-table' },
  'page/TableDataView.tsx': { th: 'dc-grid-th', td: 'dc-grid-td' },
  'views/PlanView.tsx': { th: 'dc-th' },
  'page/DbToolCard.tsx': { pill: 'dc-pill' },
}

function files(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) files(full, out)
    else if (/\.tsx$/.test(entry)) out.push(full)
  }
  return out
}

/** Index of the `}` closing the `{` at `open`, counting braces outside string literals. */
function closeOf(text, open) {
  let depth = 0
  for (let i = open; i < text.length; i++) {
    const ch = text[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      i++
      while (i < text.length && text[i] !== quote) i += text[i] === '\\' ? 2 : 1
      continue
    }
    if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) return i }
  }
  return -1
}

/** Top-level properties of an object literal body (without its braces). */
function splitTop(body) {
  const parts = []
  let depth = 0, start = 0
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch
      i++
      while (i < body.length && body[i] !== quote) i += body[i] === '\\' ? 2 : 1
      continue
    }
    if (ch === '{' || ch === '(' || ch === '[') depth++
    else if (ch === '}' || ch === ')' || ch === ']') depth--
    else if (ch === ',' && depth === 0) { parts.push(body.slice(start, i)); start = i + 1 }
  }
  parts.push(body.slice(start))
  return parts.map((part) => part.trim()).filter((part) => part !== '')
}

const residual = []
let converted = 0
for (const file of files('src/client')) {
  const local = LOCAL[relative('src/client', file).split('\\').join('/')] ?? {}
  let text = readFileSync(file, 'utf8')
  const before = text
  // 1. `style={ui.x}` / `style={th}` (whole object) → class.
  text = text.replace(/\bstyle=\{(?:ui\.)?(\w+)\}/g, (match, name) => {
    const cls = match.includes('ui.') ? CLASS_OF[name] : local[name]
    if (cls === undefined) return match
    converted++
    return `className="${cls}"`
  })
  // 2. `style={{ …ui.x…, rest }}` → class + reduced style.
  let index = 0
  while ((index = text.indexOf('style={{', index)) !== -1) {
    // `style={{ … }}`: the first `{` is the JSX expression, the second the object literal.
    const objectOpen = index + 'style='.length + 1
    const close = closeOf(text, objectOpen)
    if (close === -1 || text[close + 1] !== '}') { index += 'style={{'.length; continue }
    const parts = splitTop(text.slice(objectOpen + 1, close))
    const classes = []
    const rest = []
    for (const part of parts) {
      const match = /^\.\.\.ui\.(\w+)$/.exec(part)
      const localMatch = /^\.\.\.(\w+)$/.exec(part)
      if (match !== null && LOOK.has(match[1])) classes.push(CLASS_OF[match[1]])
      else if (localMatch !== null && local[localMatch[1]] !== undefined) classes.push(local[localMatch[1]])
      else rest.push(part)
    }
    if (classes.length === 0) { index = close; continue }
    const className = `className="${classes.join(' ')}"`
    const replacement = rest.length === 0 ? className : `${className} style={{ ${rest.join(', ')} }}`
    text = text.slice(0, index) + replacement + text.slice(close + 2)
    converted += classes.length
    index = index + replacement.length
  }
  // 3. Neutral 1px borders → hairline.
  text = text.replaceAll("'1px solid var(--dsw-alias-border-", "'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-")
  for (const match of text.matchAll(RESIDUAL)) residual.push(`${relative('src/client', file)}: ui.${match[1]}`)
  if (text !== before) writeFileSync(file, text)
}
console.log(`converted spreads: ${converted}`)
console.log(`residual look entries to fix by hand: ${residual.length}`)
for (const line of residual) console.log('  ' + line)
