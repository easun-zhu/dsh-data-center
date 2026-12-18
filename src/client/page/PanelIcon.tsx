/** The sidebar entry's glyph. */
import type { ReactNode } from 'react'

export function PanelIcon(): ReactNode {
  return (
    <svg viewBox="0 0 64 64" width="18" height="18" aria-hidden="true">
      <ellipse cx="32" cy="18" rx="18" ry="6" fill="none" stroke="currentColor" strokeWidth="4" />
      <path d="M14 18v28c0 3.3 8.1 6 18 6s18-2.7 18-6V18" fill="none" stroke="currentColor" strokeWidth="4" />
      <path d="M14 32c0 3.3 8.1 6 18 6s18-2.7 18-6" fill="none" stroke="currentColor" strokeWidth="4" />
    </svg>
  )
}
