/**
 * Plugin-owned global styles (M4 round 1, D24): one `<style data-dc-styles>` in `document.head`, replaced
 * when a copy already exists (an HMR or re-enable reload of the bundle), removed on dispose — the way DSH's
 * own client bundles keep their styles so that unloading takes them along. The text comes from `styles.css`
 * through esbuild's text loader (scripts/build.mjs). `doc` is the slice of Document this needs, so the
 * lifecycle is testable without a DOM.
 */
export interface StyleDocument {
  readonly head: { querySelector(selector: string): unknown; appendChild(node: object): object }
  createElement(tag: string): { setAttribute(name: string, value: string): void; textContent: string; remove(): void }
}

export const STYLESHEET_ATTRIBUTE = 'data-dc-styles'

export function installStylesheet(doc: StyleDocument, css: string): () => void {
  const existing = doc.head.querySelector(`style[${STYLESHEET_ATTRIBUTE}]`) as { remove?: () => void } | null | undefined
  if (existing !== null && existing !== undefined && typeof existing.remove === 'function') existing.remove()
  const element = doc.createElement('style')
  element.setAttribute(STYLESHEET_ATTRIBUTE, '')
  element.textContent = css
  doc.head.appendChild(element)
  return () => { element.remove() }
}
