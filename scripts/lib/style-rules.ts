/**
 * Lint rules of scripts/check-manifest.mjs over the browser half (src/client).
 *
 * styleProblems (M4 round 1, D24): the client takes its look from the DSH theme. No literal colours, no
 * pixel font sizes and no hard-coded radii — styles.css maps the DSH tokens (`--dsw-alias-*`,
 * `--dsw-radius-*`, the font-size variables) onto the `dc-` classes once. A font size or radius that
 * is built from a `var()` may carry pixel fallbacks and `calc()` adjustments; a radius of `0`, a
 * percentage (a circle is geometry, not a token) and the `999px` pill are not tokens either.
 *
 * a11yProblems (M4 round 9, D34): every control names itself. A `<button>` needs text or an
 * `aria-label` (a glyph such as ⟳ or × is not a name; an `aria-hidden` child is not a name; a `{…}`
 * expression may render text); an `<img>` needs an `alt`. Only .tsx carries JSX.
 *
 * Both return one message per finding, `<file>:<line>: <message>`, in file order.
 */

/** Files the style rules read: TypeScript sources and the stylesheet. */
export function isStyleFile(file: string): boolean {
  return /\.(ts|tsx|css)$/.test(file)
}

/** Files the a11y rules read: only .tsx carries JSX. */
export function isJsxFile(file: string): boolean {
  return /\.tsx$/.test(file)
}

// ---------------------------------------------------------------------------
// styleProblems
// ---------------------------------------------------------------------------

/** Hex (`#fff`, `#0f1115`, 4 / 8 digit too) and the rgb / hsl function forms. */
const LITERAL_COLOUR = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b|\brgba?\(|\bhsla?\(/

/** `font`, `font-size` (CSS) and `fontSize` (a style object) with their value. */
const FONT = /\b(?:font-size|fontSize|font)\s*:/g

/** `border-radius` (CSS) and `borderRadius` (a style object) with their value. */
const RADIUS = /\b(?:border-radius|borderRadius)\s*:/g

/** `var(--x)` or `var(--x, fallback)`, one nesting level deep. */
const VAR_CALL = /var\((?:[^()]|\([^()]*\))*\)/g

/**
 * The value that follows a property: a string / template literal, a balanced `{ … }`, or a run of
 * characters up to the next `,` `;` `}` or end of line at paren depth 0 (so `calc(var(x) - 1px)` stays whole).
 */
function valueAfter(line: string, start: number): string {
  let i = start
  while (i < line.length && /\s/.test(line[i]!)) i += 1
  const rest = () => line.slice(i).trim()
  const quote = line[i]
  if (quote === "'" || quote === '"' || quote === '`') {
    const end = line.indexOf(quote, i + 1)
    return end === -1 ? line.slice(i + 1) : line.slice(i + 1, end)
  }
  if (quote === '{') {
    let depth = 0
    for (let j = i; j < line.length; j += 1) {
      const ch = line[j]
      if (ch === '{') depth += 1
      else if (ch === '}') {
        depth -= 1
        if (depth === 0) return line.slice(i + 1, j)
      }
    }
    return line.slice(i + 1)
  }
  let depth = 0
  let j = i
  for (; j < line.length; j += 1) {
    const ch = line[j]
    if (ch === '(') depth += 1
    else if (ch === ')') depth = Math.max(0, depth - 1)
    else if (depth === 0 && (ch === ',' || ch === ';' || ch === '}')) break
  }
  return line.slice(i, j).trim()
}

/** A font size that names no variable but a pixel or a bare number (React's px) — `0` is layout, not a size. */
function fontSizeIsLiteral(value: string): boolean {
  if (/\bvar\(/.test(value)) return false
  const v = value.trim()
  if (v === '' || /^0(?:px|%)?$/.test(v)) return false
  return /\d(?:\.\d+)?px\b/.test(v) || /^-?\d+(?:\.\d+)?$/.test(v)
}

/** A radius that names no variable and, discounting `0`, percentages and the pill, still has a number. */
function radiusIsLiteral(value: string): boolean {
  let v = value.replace(VAR_CALL, '')
  v = v.replace(/\b999px\b/g, '')
  v = v.replace(/\d+(?:\.\d+)?%/g, '')
  v = v.replace(/\b0(?:px)?\b/g, '')
  return /\d/.test(v)
}

/** Each property match on the line with the value that follows it. */
function propertyValues(line: string, property: RegExp): string[] {
  const values: string[] = []
  property.lastIndex = 0
  for (let m = property.exec(line); m; m = property.exec(line)) values.push(valueAfter(line, m.index + m[0].length))
  return values
}

export function styleProblems(file: string, text: string): string[] {
  if (!isStyleFile(file)) return []
  const problems: string[] = []
  text.split('\n').forEach((line, index) => {
    const at = `${file}:${index + 1}`
    if (LITERAL_COLOUR.test(line)) problems.push(`${at}: literal colour — use a --dsw-alias-* token`)
    if (propertyValues(line, FONT).some(fontSizeIsLiteral)) problems.push(`${at}: pixel font size — use a DSH font-size variable`)
    if (propertyValues(line, RADIUS).some(radiusIsLiteral)) problems.push(`${at}: hard-coded radius — use a --dsw-radius-* token`)
  })
  return problems
}

// ---------------------------------------------------------------------------
// a11yProblems
// ---------------------------------------------------------------------------

/**
 * The extent of an opening tag that starts at `start` (`<button`, `<img`): the index just past its `>`.
 * Attribute expressions are JSX, so a `>` inside `{ … }` (an arrow function, a comparison) or inside a
 * quoted string does not close the tag. Returns -1 when the tag never closes.
 */
function tagEnd(text: string, start: number): number {
  let depth = 0
  let quote: string | null = null
  for (let i = start + 1; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === quote && text[i - 1] !== '\\') quote = null
      continue
    }
    if (depth > 0) {
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      else if (ch === "'" || ch === '"' || ch === '`') quote = ch
      continue
    }
    if (ch === '{') depth += 1
    else if (ch === "'" || ch === '"') quote = ch
    else if (ch === '>') return i + 1
  }
  return -1
}

/** Marks in an attribute list that give a control an accessible name. */
const NAMED = /\baria-label\s*=|\btitle\s*=/
/** `alt` in any form (`alt="…"`, `alt={…}`), also on a line of its own. */
const HAS_ALT = /\balt\s*=/
/** A hidden child element and everything inside it: not a name. */
const HIDDEN_ELEMENT = /<(\w+)(?:\s[^<>]*?\saria-hidden=["'](?:true|1)["'][^<>]*?|[^<>]*?\saria-hidden=["'](?:true|1)["'])>[\s\S]*?<\/\1>/g
const ANY_TAG = /<[^<>]*>/g
/** Any letter or digit, in any script, counts as text. */
const HAS_TEXT = /[\p{L}\p{N}]/u

/** The text a button body offers as its name: hidden subtrees and tags removed. */
function buttonNameText(body: string): string {
  return body.replace(HIDDEN_ELEMENT, '').replace(ANY_TAG, '')
}

function lineOf(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index && i < text.length; i += 1) if (text[i] === '\n') line += 1
  return line
}

export function a11yProblems(file: string, text: string): string[] {
  if (!isJsxFile(file)) return []
  const problems: string[] = []
  for (let i = text.indexOf('<button'); i !== -1; i = text.indexOf('<button', i + 1)) {
    if (/^<button[\w-]/.test(text.slice(i, i + 9))) continue // `<button-like` is another element
    const end = tagEnd(text, i)
    if (end === -1) continue
    const attributes = text.slice(i, end)
    if (NAMED.test(attributes)) continue
    const close = text.indexOf('</button>', end)
    const body = close === -1 ? '' : text.slice(end, close)
    const visible = buttonNameText(body)
    if (HAS_TEXT.test(visible) || visible.includes('{')) continue
    problems.push(`${file}:${lineOf(text, i)}: <button> without text or aria-label — give it an accessible name`)
  }
  for (let i = text.indexOf('<img'); i !== -1; i = text.indexOf('<img', i + 1)) {
    if (/^<img[\w-]/.test(text.slice(i, i + 6))) continue
    const end = tagEnd(text, i)
    if (end === -1) continue
    if (HAS_ALT.test(text.slice(i, end))) continue
    problems.push(`${file}:${lineOf(text, i)}: <img> without alt`)
  }
  return problems
}
