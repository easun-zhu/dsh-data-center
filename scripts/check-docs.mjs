/**
 * Release documentation gate for the *current* contract documents. Current pages must describe the
 * shipped code and carry valid local links; frozen historical records (docs/design/,
 * docs/verification/records/) only need their 历史记录 banner; the two historical index pages are
 * link-checked but may cite superseded identifiers. Screenshot placeholders under docs/images/ are
 * announced in README and are reported, not failed.
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

const rootDocs = [
  'README.md',
  'packages/data-center/docs/DETAIL.md',
  'packages/bundle-all/README.md',
  'packages/bundle-all/docs/DETAIL.md',
  'packages/driver-sdk/README.md',
  'packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md',
  'packages/driver-mysql/README.md',
  'packages/driver-oceanbase/README.md',
  'packages/driver-postgres/README.md',
  'packages/driver-sqlite/README.md',
  'packages/driver-oracle/README.md',
]
const docsIndex = 'docs/README.md'
const matrixDoc = 'docs/drivers/support-matrix.md'
const placeholderDir = 'docs/images/'
const designIndex = 'docs/design/README.md'
const verificationIndex = 'docs/verification/README.md'
const historicalIndexes = [designIndex, verificationIndex]

function markdownUnder(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = `${dir}/${name}`
    return statSync(path).isDirectory() ? markdownUnder(path) : path.endsWith('.md') ? [path] : []
  })
}
const docsPages = markdownUnder('docs')
const isFrozen = (file) => (file.startsWith('docs/design/') && file !== designIndex) || file.startsWith('docs/verification/records/')
const isHistorical = (file) => file.startsWith('docs/design/') || file.startsWith('docs/verification/records/') || historicalIndexes.includes(file)
const currentDocs = [...rootDocs, ...docsPages.filter((file) => !isHistorical(file))]
const linkChecked = [...currentDocs, ...docsPages.filter((file) => historicalIndexes.includes(file))]

const problems = []
const notes = []
const rootPackage = JSON.parse(readFileSync('package.json', 'utf8'))
const corePackage = JSON.parse(readFileSync('packages/data-center/package.json', 'utf8'))
if (rootPackage.version !== corePackage.version) {
  problems.push(`package versions differ: root ${rootPackage.version}, core ${corePackage.version}`)
}
if (/-v\d+$/i.test(rootPackage.version)) problems.push(`release version still contains a development suffix: ${rootPackage.version}`)

const staleClaims = [
  [/0\.3\.0-v2/i, 'development version 0.3.0-v2'],
  [/Driver API\s*(?:is\s*)?v2/i, 'Driver API v2 claim'],
  [/apiVersion\s+(?:\*\*)?2\b/i, 'apiVersion 2 claim'],
  [/status\(\)\s+reports?\s+`?\{\s*open,\s*aborted/i, 'old boolean TransactionStatus'],
  [/history[^\n]*schemaVersion:\s*1/i, 'old history schema claim'],
  [/shared\/sql-boundaries\.ts/i, 'moved statement splitter (lives in packages/driver-sdk/src/sql-boundaries.ts)'],
  [/设置\s*→\s*数据库工作台/, 'removed DSH settings entry (settings live in the five workbench header dialogs)'],
]

function links(text) {
  const found = []
  const pattern = /!?\[[^\]]*\]\(([^)\n]+)\)/g
  for (const match of text.matchAll(pattern)) {
    let target = match[1].trim()
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim()
    if (target.includes(' ')) target = target.split(/\s+["']/, 1)[0]
    found.push(target)
  }
  return found
}

for (const file of linkChecked) {
  if (!existsSync(file)) { problems.push(`missing document: ${file}`); continue }
  const text = readFileSync(file, 'utf8')
  if (isFrozen(file)) {
    if (!text.startsWith('> **历史记录**')) problems.push(`${file}: frozen record must open with the 历史记录 banner`)
    continue
  }
  if (!isHistorical(file)) {
    for (const [pattern, label] of staleClaims) {
      if (pattern.test(text)) problems.push(`${file}: stale ${label}`)
    }
  }
  for (const raw of links(text)) {
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(raw)) continue
    const target = raw.split('#', 1)[0].split('?', 1)[0]
    if (target === '') continue
    let decoded = target
    try { decoded = decodeURIComponent(target) } catch { /* keep the literal path for the diagnostic */ }
    const resolved = isAbsolute(decoded) ? decoded : resolve(dirname(file), decoded)
    if (existsSync(resolved)) continue
    const rel = relative(process.cwd(), resolved).replaceAll('\\', '/')
    if (rel.startsWith(placeholderDir)) { notes.push(`${file}: screenshot placeholder ${rel}`); continue }
    problems.push(`${file}: broken local link ${raw} -> ${rel}`)
  }
}

for (const file of docsPages.filter(isFrozen)) {
  if (!existsSync(file)) continue
  if (!readFileSync(file, 'utf8').startsWith('> **历史记录**')) problems.push(`${file}: frozen record must open with the 历史记录 banner`)
}

if (!existsSync(docsIndex)) problems.push(`missing documentation index: ${docsIndex}`)
else {
  const index = readFileSync(docsIndex, 'utf8')
  for (const page of docsPages.filter((file) => !isHistorical(file) && file !== docsIndex)) {
    if (!index.includes(page.slice('docs/'.length))) problems.push(`${docsIndex}: current page not listed: ${page}`)
  }
  for (const page of historicalIndexes) {
    if (!index.includes(page.slice('docs/'.length))) problems.push(`${docsIndex}: historical index not listed: ${page}`)
  }
}

const detail = readFileSync('packages/data-center/docs/DETAIL.md', 'utf8')
if (!detail.includes('verify:release') || !detail.includes('twice')) {
  problems.push('packages/data-center/docs/DETAIL.md: release verification must document the two-pass leak/flake gate')
}
const matrix = readFileSync(matrixDoc, 'utf8')
if (!/dsh_data_center_history[^\n]*\|\s*2[^\n]*schemaVersion:\s*2[^\n]*backup-and-skip/.test(matrix)) {
  problems.push('support matrix: history domain must be version 2, record schemaVersion 2 and backup-and-skip')
}

for (const note of notes) console.log(`  · ${note}`)
if (problems.length > 0) {
  console.error(`check-docs: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log(`check-docs: ${currentDocs.length} current documents OK (${docsPages.filter(isFrozen).length} frozen records, ${historicalIndexes.length} historical indexes)`)
