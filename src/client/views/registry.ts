/**
 * View registry (design §12): result tab types register here; the workspace asks the registry what to
 * render for a tab. M0 ships `data` and `messages`; `plan` arrives with db_explain (M2).
 */
import type { ComponentType } from 'react'
import type { ResultTab, RunView } from '../stores/index.ts'

export type Translate = (key: string, params?: Record<string, string | number>) => string

export interface ResultViewProps {
  readonly tab: ResultTab
  readonly run: RunView | undefined
  readonly t: Translate
}

export interface ResultViewDefinition {
  readonly id: string
  readonly order: number
  readonly label: (t: Translate) => string
  readonly matches: (tab: ResultTab) => boolean
  readonly component: ComponentType<ResultViewProps>
}

export class ViewRegistry {
  readonly #views = new Map<string, ResultViewDefinition>()

  register(definition: ResultViewDefinition): () => void {
    this.#views.set(definition.id, definition)
    return () => { this.#views.delete(definition.id) }
  }

  /** Views for one tab, by order. */
  for(tab: ResultTab): readonly ResultViewDefinition[] {
    return [...this.#views.values()].filter((view) => view.matches(tab)).sort((a, b) => a.order - b.order)
  }
}

export const resultViews = new ViewRegistry()
