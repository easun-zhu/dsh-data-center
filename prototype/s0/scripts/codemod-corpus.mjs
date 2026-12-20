// One-off (M4 round 4): test/shared/sql-split.test.ts keeps its corpus in test/shared/sql-corpus.ts.
import { readFileSync, writeFileSync } from 'node:fs'
const file = 'test/shared/sql-split.test.ts'
const text = readFileSync(file, 'utf8')
const start = text.indexOf('/** [sql, dialect, stringEscapes?]')
const end = text.indexOf('/** Plain, key-ordered rows')
if (start < 0 || end < 0) throw new Error('markers not found')
const next = `${text.slice(0, start).replace("import { analyzeSql } from '../../src/host/domain/sql-risk.ts'\n", "import { analyzeSql } from '../../src/host/domain/sql-risk.ts'\nimport { CORPUS, type Dialect } from './sql-corpus.ts'\n")}${text.slice(end)}`
writeFileSync(file, next)
console.log(next.split('\n').slice(10, 22).join('\n'))
