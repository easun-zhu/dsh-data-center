/** The plugin-owned stylesheet's lifecycle (M4 round 1, D24): one element, replaced on re-install, removed on dispose. */
import assert from 'node:assert/strict'
import test from 'node:test'
import { installStylesheet, STYLESHEET_ATTRIBUTE, type StyleDocument } from '../../src/client/stylesheet.ts'

interface FakeNode { attrs: Record<string, string>; textContent: string; removed: boolean; setAttribute(name: string, value: string): void; remove(): void }

function fakeDocument(): { doc: StyleDocument; nodes: FakeNode[] } {
  const nodes: FakeNode[] = []
  return {
    nodes,
    doc: {
      head: {
        querySelector: (selector: string) => {
          const attribute = /^\[?([a-z-]+)\]?$/.exec(selector.replace(/^style/, ''))?.[1]
          return nodes.find((node) => !node.removed && attribute !== undefined && node.attrs[attribute] !== undefined) ?? null
        },
        appendChild: <T>(node: T): T => { nodes.push(node as FakeNode); return node },
      },
      createElement: () => {
        const node: FakeNode = {
          attrs: {}, textContent: '', removed: false,
          setAttribute(name, value) { node.attrs[name] = value },
          remove() { node.removed = true },
        }
        return node
      },
    },
  }
}

test('stylesheet: installs one <style data-dc-styles> with the css text', () => {
  const { doc, nodes } = fakeDocument()
  const dispose = installStylesheet(doc, '.dc-btn { color: red }')
  assert.equal(nodes.length, 1)
  assert.equal(nodes[0]!.attrs[STYLESHEET_ATTRIBUTE], '')
  assert.equal(nodes[0]!.textContent, '.dc-btn { color: red }')
  assert.equal(nodes[0]!.removed, false)
  dispose()
  assert.equal(nodes[0]!.removed, true, 'dispose removes the element with the plugin')
})

test('stylesheet: a re-install (bundle reload) replaces the previous copy instead of stacking', () => {
  const { doc, nodes } = fakeDocument()
  installStylesheet(doc, 'a {}')
  installStylesheet(doc, 'b {}')
  assert.equal(nodes.length, 2)
  assert.equal(nodes[0]!.removed, true, 'the stale copy is taken out first')
  assert.equal(nodes[1]!.textContent, 'b {}')
  assert.equal(doc.head.querySelector(`style[${STYLESHEET_ATTRIBUTE}]`), nodes[1], 'exactly one live copy')
})
