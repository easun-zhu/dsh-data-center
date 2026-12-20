/** Style lint rules of scripts/check-manifest.mjs (M4 round 1, D24): positive and negative cases per rule. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { a11yProblems, styleProblems } from '../../scripts/lib/style-rules.ts'

test('style rules: literal colours, pixel font sizes and hard-coded radii are refused in tsx', () => {
  assert.deepEqual(styleProblems('a.tsx', "const x = { background: 'rgba(0,0,0,0.35)', color: '#fff', boxShadow: '0 12px 40px hsla(0, 0%, 0, 0.25)' }"), [
    'a.tsx:1: literal colour — use a --dsw-alias-* token',
  ])
  assert.equal(styleProblems('a.tsx', "fontSize: 12,").length, 1)
  assert.equal(styleProblems('a.tsx', "fontSize: '13px' }").length, 1)
  assert.equal(styleProblems('a.tsx', "font: '12px monospace'").length, 1)
  assert.equal(styleProblems('a.tsx', "borderRadius: 6,").length, 1)
  assert.equal(styleProblems('a.tsx', "borderRadius: '6px 6px 0 0' }").length, 1)
  assert.equal(styleProblems('a.tsx', "borderRadius: '50%', width: 8").length, 0, 'a circle is geometry, not a token')
})

test('style rules: theme variables and classes pass', () => {
  assert.deepEqual(styleProblems('a.tsx', "fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 1px)', borderRadius: 'var(--dsw-radius-sm)', color: 'var(--dsw-alias-label-primary)'"), [])
  assert.deepEqual(styleProblems('a.tsx', "fontSize: 'var(--dsh-terminal-font-size, 13px)'"), [])
  assert.deepEqual(styleProblems('a.tsx', "<button className=\"dc-btn\" style={{ marginLeft: 4 }}>x</button>"), [])
  assert.deepEqual(styleProblems('a.ts', 'export const ROW_HEIGHT = 24'), [])
})

test('style rules: the stylesheet maps roles, never literals', () => {
  assert.deepEqual(styleProblems('styles.css', '.dc-btn { font-size: calc(var(--dsh-content-font-size-secondary, 13px) - 1px); border-radius: var(--dsw-radius-sm); color: var(--dsw-alias-label-primary); }'), [])
  assert.deepEqual(styleProblems('styles.css', '.dc-dot { border-radius: 50%; }\n.dc-pill { border-radius: 999px; corner-shape: round; }\n.dc-grid-input { border-radius: 0; }'), [])
  assert.equal(styleProblems('styles.css', '.x { font-size: 12px; }').length, 1)
  assert.equal(styleProblems('styles.css', '.x { border-radius: 6px; }').length, 1)
  assert.equal(styleProblems('styles.css', '.x { background: #0f1115; }').length, 1)
  assert.equal(styleProblems('styles.css', '.x { background: rgba(0, 0, 0, 0.24); }').length, 1)
  assert.deepEqual(styleProblems('README.md', '# Title #fff'), [], 'only ts / tsx / css are linted')
})

test('a11y rules: a button names itself with text or aria-label; a glyph-only body is refused; images need alt (M4 round 9)', () => {
  assert.deepEqual(a11yProblems('a.tsx', '<button type="button" className="dc-btn" onClick={x}>⟳</button>'), ['a.tsx:1: <button> without text or aria-label — give it an accessible name'])
  assert.deepEqual(a11yProblems('a.tsx', '<button type="button" aria-label={t(\'reload\')} onClick={x}>⟳</button>'), [])
  assert.deepEqual(a11yProblems('a.tsx', '<button type="button" onClick={x}>{t(\'save\')}</button>'), [], 'an expression may render text')
  assert.deepEqual(a11yProblems('a.tsx', '<button type="button" onClick={x}>\n  ×\n</button>'), ['a.tsx:1: <button> without text or aria-label — give it an accessible name'], 'the line is the opening tag\'s')
  assert.deepEqual(a11yProblems('a.tsx', '<button type="button" onClick={x}><span aria-hidden="true">×</span></button>').length, 1, 'a hidden glyph is not a name')
  assert.deepEqual(a11yProblems('a.tsx', '<button type="button" onClick={x} className="dc-tab-close" tabIndex={-1} aria-label="close">×</button>'), [])
  assert.deepEqual(a11yProblems('a.tsx', '<img src={icon} alt="" />'), [])
  assert.deepEqual(a11yProblems('a.tsx', '<img src={icon} />'), ['a.tsx:1: <img> without alt'])
  assert.deepEqual(a11yProblems('a.ts', '<button>⟳</button>'), [], 'only tsx carries JSX')
})
