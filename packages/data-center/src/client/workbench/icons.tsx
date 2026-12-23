/**
 * Small stroke icons for the workbench, drawn with `currentColor` so they follow the theme; the
 * caller sizes and colours them with theme tokens. Kept as plain components (no icon font, no
 * asset loader) so a chunk can bundle them on its own.
 */
import { useMemo, type CSSProperties } from 'react'
import { parseIconSvg } from './helpers.ts'

const base: CSSProperties = { flex: 'none', display: 'block' }

interface IconProps {
  readonly style?: CSSProperties
}

/** A folder; `open` draws the open variant used for an expanded tree folder. */
export function FolderIcon({ open = false, style }: IconProps & { readonly open?: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"
      style={{ ...base, ...style }} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round">
      {open ? (
        <>
          <path d="M1.5 12.5V4A1.5 1.5 0 0 1 3 2.5h3l1.6 2h5.4A1.5 1.5 0 0 1 14.5 6v1" />
          <path d="M1.5 12.5l2.1-5.2h11.2l-2.1 5.2z" />
        </>
      ) : (
        <path d="M1.5 11V4A1.5 1.5 0 0 1 3 2.5h3l1.6 2H13A1.5 1.5 0 0 1 14.5 6v5A1.5 1.5 0 0 1 13 12.5H3A1.5 1.5 0 0 1 1.5 11z" />
      )}
    </svg>
  )
}

/** A script file: a document with a folded corner and lines of text. */
export function ScriptIcon({ style }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"
      style={{ ...base, ...style }} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round">
      <path d="M4 1.5h5.5L13 5v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V2.5a1 1 0 0 1 1-1z" />
      <path d="M9.5 1.5V5H13" />
      <path d="M5.5 8.5h5M5.5 11h3" />
    </svg>
  )
}

/** A generic database: the fallback for products whose DriverPack declares no icon. */
export function DatabaseIcon({ style }: IconProps) {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"
      style={{ ...base, ...style }} fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round">
      <ellipse cx="8" cy="3.5" rx="5.5" ry="2" />
      <path d="M2.5 3.5v9c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2v-9" />
      <path d="M2.5 8c0 1.1 2.5 2 5.5 2s5.5-.9 5.5-2" />
    </svg>
  )
}

/**
 * A product's manifest icon (`ProductManifest.icon`) rendered as data, or the generic database glyph
 * when the product declares none. The outer element is rebuilt here so the manifest never sets the size.
 */
export function ProductIcon({ svg, style }: IconProps & { readonly svg: string | undefined }) {
  const parts = useMemo(() => (svg === undefined ? undefined : parseIconSvg(svg)), [svg])
  if (parts === undefined) return <DatabaseIcon style={style} />
  return (
    <svg viewBox={parts.viewBox} width="16" height="16" aria-hidden="true" focusable="false"
      style={{ ...base, ...style }} dangerouslySetInnerHTML={{ __html: parts.body }} />
  )
}
