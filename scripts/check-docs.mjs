/**
 * Release documentation gate for the *current* contract documents. Historical dated design notes
 * remain historical records; the files below must describe the shipped code and valid local links.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve } from 'node:path'

const currentDocs = [
  'README.md',
  'packages/data-center/docs/DETAIL.md',
  'packages/driver-sdk/README.md',
  'packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md',
  'packages/driver-mysql/README.md',
  'packages/driver-postgres/README.md',
  'packages/driver-sqlite/README.md',
  'packages/driver-oracle/README.md',
  'docs/数据库管理插件-支持矩阵-v3.md',
  'docs/v3-审查问题修复与收口方案-2026-12-25.md',
]

const problems = []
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

for (const file of currentDocs) {
  if (!existsSync(file)) { problems.push(`missing current document: ${file}`); continue }
  const text = readFileSync(file, 'utf8')
  for (const [pattern, label] of staleClaims) {
    if (pattern.test(text)) problems.push(`${file}: stale ${label}`)
  }
  for (const raw of links(text)) {
    if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(raw)) continue
    const target = raw.split('#', 1)[0].split('?', 1)[0]
    if (target === '') continue
    let decoded = target
    try { decoded = decodeURIComponent(target) } catch { /* keep the literal path for the diagnostic */ }
    const resolved = isAbsolute(decoded) ? decoded : resolve(dirname(file), decoded)
    if (!existsSync(resolved)) problems.push(`${file}: broken local link ${raw} -> ${relative(process.cwd(), resolved)}`)
  }
}

const detail = readFileSync('packages/data-center/docs/DETAIL.md', 'utf8')
if (!detail.includes('verify:release') || !detail.includes('twice')) {
  problems.push('packages/data-center/docs/DETAIL.md: release verification must document the two-pass leak/flake gate')
}
const matrix = readFileSync('docs/数据库管理插件-支持矩阵-v3.md', 'utf8')
if (!/dsh_data_center_history[^\n]*\|\s*2[^\n]*schemaVersion:\s*2[^\n]*backup-and-skip/.test(matrix)) {
  problems.push('support matrix: history domain must be version 2, record schemaVersion 2 and backup-and-skip')
}

if (problems.length > 0) {
  console.error(`check-docs: ${problems.length} problem(s)`)
  for (const problem of problems) console.error(`  - ${problem}`)
  process.exit(1)
}
console.log(`check-docs: ${currentDocs.length} current documents OK`)
