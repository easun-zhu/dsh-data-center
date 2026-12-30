/**
 * CodeMirror SQL language modules by manifest `editorLanguageId` (design §8.2: "按 authoring.editorLanguageId
 * 从通用注册表选择，没有专属模块则回退到 profile 驱动的高亮"). Keys are exact ids, never substrings.
 * A product without an entry gets a dialect derived from its SqlAuthoringProfile, so a new DriverPack
 * needs no change here to be highlighted correctly; this file is the only place in the Client where a
 * product id may appear (check-architecture R1 allowlists it for exactly this reason).
 */
import { MySQL, PLSQL, PostgreSQL, SQLite, SQLDialect, StandardSQL, type SQLDialect as CmSqlDialect } from '@codemirror/lang-sql'
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'
import { identifierFoldingOf, type IdentifierFolding } from '../../shared/sql-identifiers.ts'

const MODULES: Readonly<Record<string, CmSqlDialect>> = Object.freeze({
  mysql: MySQL, postgresql: PostgreSQL, sqlite: SQLite, oracle: PLSQL,
})

export type { IdentifierFolding } from '../../shared/sql-identifiers.ts'

/**
 * How the database resolves an unquoted ASCII identifier. This mapping belongs beside the dialect
 * registry so product-specific knowledge stays in this manifest-driven Client gateway.
 */
export function identifierFoldingFor(profile: SqlAuthoringProfile | undefined, dialect: CmSqlDialect): IdentifierFolding {
  if (dialect.spec.caseInsensitiveIdentifiers === true) return 'case-insensitive'
  if (profile?.identifierFolding !== undefined) return identifierFoldingOf(profile)
  // Profiles from older packs and lightweight test fixtures still carry only editorLanguageId.
  const language = profile?.editorLanguageId.toLowerCase()
  if (language === 'mysql' || language === 'mariadb' || language === 'sqlite') return 'case-insensitive'
  if (language === 'postgresql') return 'lower'
  return 'upper'
}

export function dialectFor(profile: SqlAuthoringProfile | undefined): CmSqlDialect {
  if (profile === undefined) return StandardSQL
  const known = MODULES[profile.editorLanguageId.toLowerCase()]
  if (known !== undefined) return known
  return SQLDialect.define({
    identifierQuotes: profile.identifierQuote,
    keywords: profile.keywords.join(' '),
    backslashEscapes: profile.stringEscape === 'backslash',
    doubleDollarQuotedStrings: profile.supportsDollarQuote,
  })
}
