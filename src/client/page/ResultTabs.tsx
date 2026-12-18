/** Result tabs: one per result set; sub-views come from the registry; tabs close; the pane appears after the first run. */
import type { ReactNode } from 'react'
import { errorText, useStore, type ResultTab } from '../stores/index.ts'
import { resultViews, ui, type Translate } from '../views/index.ts'
import { useWorkbench } from './context.tsx'
import { useState } from 'react'

export function ResultTabs(props: { readonly t: Translate }): ReactNode {
  const { t } = props
  const workbench = useWorkbench()
  const state = useStore(workbench.results)
  const results = useStore(workbench.results)
  const [viewChoice, setViewChoice] = useState<Record<string, string>>({})
  if (state.tabs.length === 0) {
    return results.error ? <div style={{ ...ui.error, padding: '6px 10px', flex: 'none' }} data-dc-run-error="">{errorText(results.error)}</div> : null
  }
  const active = state.tabs.find((tab) => tab.key === state.activeKey) ?? state.tabs[state.tabs.length - 1]
  const run = active === undefined ? undefined : state.runs[active.runId]
  const views = active === undefined ? [] : resultViews.for(active)
  const viewId = viewChoice[active.key] ?? views[0]?.id
  const view = views.find((candidate) => candidate.id === viewId) ?? views[0]
  return (
    <div style={{ ...ui.panel, flex: '0 0 45%', minHeight: 100, borderTop: '1px solid var(--dsw-alias-border-l3)' }} data-dc-results="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: '1px solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        {state.tabs.map((tab: ResultTab) => (
          <div key={tab.key} onMouseDown={() => workbench.results.setActive(tab.key)}
            style={{ padding: '3px 8px', cursor: 'pointer', fontSize: 12, borderRadius: '6px 6px 0 0', display: 'flex', alignItems: 'center', gap: 6, background: tab.key === active?.key ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent' }}>
            <span>{tab.title}{tab.truncated ? ' ⚠' : ''}</span>
            <span onMouseDown={(e) => e.stopPropagation()} onClick={() => workbench.results.closeTab(tab.key)} style={{ cursor: 'pointer', opacity: 0.6 }} title={t('results.close')}>×</span>
          </div>
        ))}
        <span style={{ marginLeft: 'auto' }} />
        {views.map((candidate) => (
          <button key={candidate.id} type="button" onMouseDown={() => setViewChoice((current) => ({ ...current, [active!.key]: candidate.id }))}
            style={{ ...ui.button, border: 'none', background: candidate.id === view?.id ? 'var(--dsw-alias-interactive-bg-active)' : 'transparent', padding: '2px 8px', fontSize: 12 }}>
            {candidate.label(t)}
          </button>
        ))}
        <button type="button" style={{ ...ui.buttonDanger, marginLeft: 4 }} onClick={() => workbench.results.clear()} title={t('results.clear')}>✕</button>
      </div>
      {results.error && <div style={{ ...ui.error, padding: '4px 10px', flex: 'none' }} data-dc-run-error="">{errorText(results.error)}</div>}
      {view !== undefined && active !== undefined && <view.component tab={active} run={run} t={t} />}
    </div>
  )
}
