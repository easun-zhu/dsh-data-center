/**
 * Minimal quoting of SQL identifiers for generated INSERT statements.
 *
 * Metadata names are real names: an unquoted spelling is used only when the product folds it to
 * exactly that name and it is neither reserved nor syntactically special. A target table typed by
 * the user keeps its unquoted semantics instead: punctuation or reserved words force quotes, while
 * ordinary mixed-case text is left alone so the server performs its normal folding.
 */
import type { SqlAuthoringProfile } from '@dsh-data-center/driver-sdk/wire'

export type IdentifierFolding = 'case-insensitive' | 'upper' | 'lower'
export type IdentifierQuote = SqlAuthoringProfile['identifierQuote']

export interface IdentifierStyle {
  readonly identifierQuote: IdentifierQuote
  readonly identifierFolding?: IdentifierFolding
  readonly identifierExtraChars?: string
  readonly identifierLeadingUnderscore?: boolean
  readonly keywords?: readonly string[]
  readonly reservedKeywords?: readonly string[]
}

export interface QualifiedIdentifierPart {
  readonly value: string
  readonly quoted: boolean
}

export type QualifiedIdentifierParse =
  | { readonly ok: true; readonly parts: readonly QualifiedIdentifierPart[] }
  | { readonly ok: false; readonly reason: 'empty' | 'empty-part' | 'unterminated-quote' | 'malformed-quote' | 'malformed' }

/**
 * How an unquoted ASCII identifier folds for the product described by the authoring profile.
 * Packs that predate the explicit fact fall back to the SQL standard: upper-case folding.
 */
export function identifierFoldingOf(profile: Pick<IdentifierStyle, 'identifierFolding'> | undefined): IdentifierFolding {
  return profile?.identifierFolding ?? 'upper'
}

/** Always quote one identifier and double embedded closing quotes. */
export function quoteIdentifierAlways(name: string, quote: IdentifierQuote): string {
  const closing = quote === '[' ? ']' : quote
  return `${quote}${name.replaceAll(closing, closing + closing)}${closing}`
}

function isKeyword(name: string, keywords: readonly string[] | undefined): boolean {
  if (keywords === undefined) return false
  const upper = name.toUpperCase()
  return keywords.some((keyword) => !keyword.includes(' ') && keyword.toUpperCase() === upper)
}

function plainOrQuoted(name: string, style: IdentifierStyle): string {
  return isSimpleIdentifier(name, style) && !isKeyword(name, style.reservedKeywords ?? style.keywords)
    ? name
    : quoteIdentifierAlways(name, style.identifierQuote)
}

/** Unquoted identifier characters each supported family accepts without quoting. */
function isSimpleIdentifier(name: string, style: IdentifierStyle): boolean {
  if (name === '') return false
  const leading = name[0]!
  if (!/[A-Za-z]/.test(leading) && !(leading === '_' && style.identifierLeadingUnderscore !== false)) return false
  const extra = style.identifierExtraChars ?? ''
  for (let index = 1; index < name.length; index += 1) {
    const character = name[index]!
    if (/[A-Za-z0-9_]/.test(character) || extra.includes(character)) continue
    return false
  }
  return true
}

/** Quote a real metadata name only when unquoted spelling would be invalid or resolve differently. */
export function formatKnownIdentifier(name: string, style: IdentifierStyle, folding = identifierFoldingOf(style)): string {
  const minimal = plainOrQuoted(name, style)
  if (minimal !== name) return minimal
  if (folding === 'upper' && name !== name.toUpperCase()) return quoteIdentifierAlways(name, style.identifierQuote)
  if (folding === 'lower' && name !== name.toLowerCase()) return quoteIdentifierAlways(name, style.identifierQuote)
  return name
}

/**
 * Parse a user-supplied dotted identifier. The product's identifier quote protects dots inside a
 * part and doubled closing quotes decode to one literal character.
 */
export function parseQualifiedIdentifier(input: string, quote: IdentifierQuote): QualifiedIdentifierParse {
  const text = input.trim()
  if (text === '') return { ok: false, reason: 'empty' }
  const opening = quote
  const closing = quote === '[' ? ']' : quote
  const parts: QualifiedIdentifierPart[] = []
  const skipSpace = (from: number): number => {
    let at = from
    while (at < text.length && /\s/.test(text[at]!)) at += 1
    return at
  }
  let at = skipSpace(0)
  while (at < text.length) {
    if (text[at] === opening) {
      at += 1
      let value = ''
      let closed = false
      while (at < text.length) {
        const character = text[at]!
        if (character === closing) {
          if (text[at + 1] === closing) {
            value += closing
            at += 2
            continue
          }
          at += 1
          closed = true
          break
        }
        value += character
        at += 1
      }
      if (!closed) return { ok: false, reason: 'unterminated-quote' }
      if (value === '') return { ok: false, reason: 'empty-part' }
      parts.push({ value, quoted: true })
      at = skipSpace(at)
    } else {
      const start = at
      while (at < text.length && text[at] !== '.') at += 1
      const value = text.slice(start, at).trim()
      if (value === '') return { ok: false, reason: 'empty-part' }
      if (value.includes(opening) || value.includes(closing)) return { ok: false, reason: 'malformed-quote' }
      parts.push({ value, quoted: false })
    }
    if (at >= text.length) break
    if (text[at] !== '.') return { ok: false, reason: 'malformed' }
    at = skipSpace(at + 1)
    if (at >= text.length) return { ok: false, reason: 'empty-part' }
  }
  return parts.length === 0 ? { ok: false, reason: 'empty' } : { ok: true, parts }
}

/**
 * Render a user-bound target: explicit quotes stay explicit and force exact-case quoting; ordinary
 * unquoted words stay bare so databases such as Oracle can fold them normally.
 */
export function formatTypedIdentifier(parts: readonly QualifiedIdentifierPart[], style: IdentifierStyle): string {
  return parts.map((part) => part.quoted ? quoteIdentifierAlways(part.value, style.identifierQuote) : plainOrQuoted(part.value, style)).join('.')
}

/** Convenience for user input: `undefined` reports a malformed or empty qualified name. */
export function formatIdentifierInput(input: string, style: IdentifierStyle): string | undefined {
  const parsed = parseQualifiedIdentifier(input, style.identifierQuote)
  return parsed.ok ? formatTypedIdentifier(parsed.parts, style) : undefined
}

/**
 * Put parsed SQL names back into editable input form, preserving whether the SQL author quoted each
 * part. Formatting the result through `formatIdentifierInput` yields the final INSERT target.
 */
export function identifierInputFromSql(
  parts: readonly { readonly value: string; readonly quoted?: boolean }[],
  quote: IdentifierQuote,
): string {
  return parts.map((part) => part.quoted === true ? quoteIdentifierAlways(part.value, quote) : part.value).join('.')
}
