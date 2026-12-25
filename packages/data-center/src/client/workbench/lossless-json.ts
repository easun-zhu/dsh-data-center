/**
 * Lossless JSON parsing for `json` cells. The server's text is authoritative: numbers stay the
 * exact lexical token the server sent (large integers cannot be represented by a JS number), and
 * strings/booleans/null behave like JSON. Used by the value viewer's tree; copy / export use the
 * raw text directly.
 */

const LOSSLESS_NUMBER = Symbol('dsh-data-center.losslessNumber')

export interface LosslessNumber {
  readonly [LOSSLESS_NUMBER]: true
  readonly text: string
}

export function isLosslessNumber(value: unknown): value is LosslessNumber {
  return typeof value === 'object' && value !== null && (value as Partial<LosslessNumber>)[LOSSLESS_NUMBER] === true
}

export type ParseLosslessJson = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: string }

/**
 * Parse one complete JSON text. Numbers become `LosslessNumber` tokens with their original
 * spelling (including the exponent / trailing zeroes); everything else is ordinary JS.
 */
export function parseLosslessJson(text: string): ParseLosslessJson {
  let at = 0
  const fail = (message: string): never => { throw new Error(message) }
  const skipWhitespace = (): void => {
    while (at < text.length) {
      const code = text.charCodeAt(at)
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) at += 1
      else break
    }
  }
  const stringToken = (): string => {
    if (text[at] !== '"') fail('Expected a string')
    const start = at
    at += 1
    let escaped = false
    while (at < text.length) {
      const code = text.charCodeAt(at)
      const char = text[at]!
      at += 1
      if (escaped) { escaped = false; continue }
      if (char === '\\') { escaped = true; continue }
      if (char === '"') {
        try { return JSON.parse(text.slice(start, at)) as string }
        catch (error) { return fail(error instanceof Error ? error.message : 'Invalid string') }
      }
      if (code < 0x20) fail('Unescaped control character in string')
    }
    return fail('Unterminated string')
  }
  const numberToken = (): LosslessNumber => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(at))
    if (match === null) return fail('Expected a number')
    at += match[0].length
    return { [LOSSLESS_NUMBER]: true, text: match[0] }
  }
  const value = (depth: number): unknown => {
    skipWhitespace()
    if (depth > 1000) fail('JSON nesting is too deep')
    const char = text[at]
    if (char === '{') {
      at += 1
      const object: Record<string, unknown> = Object.create(null) as Record<string, unknown>
      skipWhitespace()
      if (text[at] === '}') { at += 1; return object }
      for (;;) {
        skipWhitespace()
        const key = stringToken()
        skipWhitespace()
        if (text[at] !== ':') fail('Expected ":"')
        at += 1
        object[key] = value(depth + 1)
        skipWhitespace()
        if (text[at] === ',') { at += 1; continue }
        if (text[at] === '}') { at += 1; return object }
        fail('Expected "," or "}"')
      }
    }
    if (char === '[') {
      at += 1
      const array: unknown[] = []
      skipWhitespace()
      if (text[at] === ']') { at += 1; return array }
      for (;;) {
        array.push(value(depth + 1))
        skipWhitespace()
        if (text[at] === ',') { at += 1; continue }
        if (text[at] === ']') { at += 1; return array }
        fail('Expected "," or "]"')
      }
    }
    if (char === '"') return stringToken()
    if (text.startsWith('true', at)) { at += 4; return true }
    if (text.startsWith('false', at)) { at += 5; return false }
    if (text.startsWith('null', at)) { at += 4; return null }
    if (char === '-' || (char !== undefined && char >= '0' && char <= '9')) return numberToken()
    return fail('Unexpected token')
  }
  try {
    skipWhitespace()
    if (at >= text.length) return { ok: false, error: 'Empty JSON text' }
    const parsed = value(0)
    skipWhitespace()
    if (at !== text.length) return { ok: false, error: 'Unexpected trailing characters' }
    return { ok: true, value: parsed }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) }
  }
}
