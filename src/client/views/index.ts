/** Result view registry and the built-in views; the workspace renders whatever the registry lists. */
import { DataGrid } from './DataGrid.tsx'
import { Messages } from './Messages.tsx'
import { PlanView } from './PlanView.tsx'
import { resultViews, type ResultViewDefinition, type Translate } from './registry.ts'
export { resultViews, ViewRegistry, type Translate, type ResultViewProps } from './registry.ts'
export { cx, ui } from './styles.ts'
export { ConfirmDialog, Modal } from './Modal.tsx'
export { VirtualTable } from './VirtualTable.tsx'
export { insertQuoteInto, planQuoteText, quoteTargetOf, type QuoteTarget } from './sendToAi.ts'
export { EnvTag, envClass } from './EnvTag.tsx'
export { ValueViewer } from './ValueViewer.tsx'
export { copyText } from './clipboard.ts'
export { betweenPerf, markPerf, PERF, perfSummary, recordPerf } from './perf.ts'
export { clipForView, editTextOf, hexDump, jsonTree, parseEditedValue, parseHexValue, parseJsonText, previewValue, sniffImage, utf8Bytes, bytesToUtf8, type ValueMode } from './value-model.ts'
export { TabList, tabPanelProps, tabDomId, panelDomId, type TabItem, type TabListProps } from './Tabs.tsx'
export { rovingIndex, isPlainKey, tabWrapTarget, gridFocusStep, FOCUSABLE_SELECTOR, type GridFocus } from './keyboard.ts'
export { isBehindModal, modalDepth } from './modalLayer.ts'
export { DataGrid } from './DataGrid.tsx'
export { Messages } from './Messages.tsx'
export { PlanView } from './PlanView.tsx'

const DATA: ResultViewDefinition = {
  id: 'data', order: 10, label: (t: Translate) => t('results.view.data'), matches: (tab) => tab.kind === 'data' && tab.columns.length > 0, component: DataGrid,
}
const PLAN: ResultViewDefinition = {
  id: 'plan', order: 5, label: (t: Translate) => t('results.view.plan'), matches: (tab) => tab.kind === 'plan', component: PlanView,
}
const MESSAGES: ResultViewDefinition = {
  id: 'messages', order: 20, label: (t: Translate) => t('results.view.messages'), matches: (tab) => tab.kind === 'data', component: Messages,
}

/** Registers the built-in views once per plugin scope; returns the disposer. */
export function registerBuiltinViews(): () => void {
  const disposeData = resultViews.register(DATA)
  const disposePlan = resultViews.register(PLAN)
  const disposeMessages = resultViews.register(MESSAGES)
  return () => { disposeData(); disposePlan(); disposeMessages() }
}
