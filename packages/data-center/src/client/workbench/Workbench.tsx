/**
 * Workbench shell. It opens the feature store bundle in one effect and composes the restored layout
 * (connection pane · two-row toolbar · editor tabs · results · status bar · AI pane). Every piece of
 * state lives in the stores; children read their own slices through `WorkbenchContext`, and the shell
 * only subscribes to what it renders itself. DSH mounts only the selected main panel, so a panel
 * switch unmounts this component: the bundle is published to the shell and the next mount reuses
 * it, keeping results, running queries and view state. Without a shell the bundle is this mount's own.
 */
import { useEffect, useMemo, useRef, type ReactNode } from 'react'
import type { DatabaseApi } from '../generated-api.ts'
import { t } from '../i18n.ts'
import { installLocale, type BoundTranslator, type LocaleLike } from '../i18n.ts'
import { useChunk } from '../use-chunk.ts'
import { useStoreSelector } from '../store/react.ts'
import type { ShellBindings } from '../shell-bindings.ts'
import { createWorkbenchStores, type WorkbenchStores } from '../store/workbenchStores.ts'
import { WorkbenchContext, type WorkbenchContextValue } from './bridge.ts'
import { createAiIntegration } from './ai-integration.ts'
import { ConnectionSidebar } from './ConnectionSidebar.tsx'
import { WorkbenchHeader } from './WorkbenchHeader.tsx'
import { Toolbar } from './Toolbar.tsx'
import { EditorArea } from './EditorArea.tsx'
import { ResultPane } from './ResultPane.tsx'
import { StatusBar } from './StatusBar.tsx'
import { RefAiPanel, type AiPanelBridge, type RenderConversationSlot, type SessionProviderLike } from './AiPanel.tsx'
import { ErrorBoundary } from './ErrorBoundary.tsx'
import { ErrorCard } from './ErrorCard.tsx'
import { fallbackContextMenu, type OpenContextMenu, type UseContextMenuLike } from './context-menu.ts'
import { ConfirmDialog, Modal } from './ui.tsx'
import { useConnectionMenu, useWorkbenchRuntime } from './workbench-hooks.ts'
import { createResultViewRegistry, type ResultViewRegistry } from './resultViewRegistry.ts'
import { registerBuiltinResultViews } from './result-views.tsx'

/** The shell's already-bound locale, installed into this chunk's copy of `i18n.ts` on mount. */
export interface ShellLocale {
  readonly translator: BoundTranslator
  readonly service: LocaleLike | undefined
}

export interface WorkbenchProps {
  readonly api: DatabaseApi
  readonly report?: (message: string) => void
  readonly renderSlot?: RenderConversationSlot
  readonly SessionProvider?: SessionProviderLike
  readonly sessionServices?: AiPanelBridge['sessionServices']
  readonly useContextMenu?: UseContextMenuLike
  readonly openContextMenu?: OpenContextMenu
  /** Shell-owned singletons (context-menu service, SQL-fence hand-off); chunks cannot import them without duplicating the module. */
  readonly shell?: ShellBindings
  readonly locale?: ShellLocale
}

export function Workbench(props: WorkbenchProps): ReactNode {
  const { api, report, renderSlot, SessionProvider, sessionServices, useContextMenu, openContextMenu, shell } = props
  // Bind this chunk's translator before the first render so an English UI never flashes the bundled Chinese fallback.
  if (props.locale !== undefined) installLocale(props.locale.translator, props.locale.service)
  const storesRef = useRef<WorkbenchStores | undefined>(undefined)
  const stores = shell?.workbenchStores.get() ?? storesRef.current ?? createWorkbenchStores({ api })
  storesRef.current = stores

  // One lifecycle effect per bundle: open it once; a remount after a panel switch finds it already open.
  useEffect(() => { stores.open() }, [stores])
  // Publish the bundle so the shell can hand it back to the next mount (idempotent).
  useEffect(() => { shell?.workbenchStores.provide(stores) }, [shell, stores])
  // Without a shell (tests, the E2E harness) the bundle is this mount's own and dies with it.
  useEffect(() => (shell === undefined ? () => stores.dispose() : undefined), [shell, stores])

  const booting = useStoreSelector(stores.connections.store, (state) => state.booting)
  const fatal = useStoreSelector(stores.connections.store, (state) => state.fatal)
  const prefsReady = useStoreSelector(stores.preferences.store, (state) => state.prefs !== undefined && state.policy !== undefined)
  const notice = useStoreSelector(stores.ui.store, (state) => state.notice)
  const noticeError = useStoreSelector(stores.ui.store, (state) => state.noticeError)
  const confirm = useStoreSelector(stores.ui.store, (state) => state.confirm)
  const settingsOpen = useStoreSelector(stores.ui.store, (state) => state.settings !== undefined)
  const configError = useStoreSelector(stores.preferences.store, (state) => state.configError)
  // The settings dialogs are a lazy chunk of their own: nothing of them loads before a header entry is pressed.
  const settingsChunk = useChunk('settings', settingsOpen)
  // The slot kit's `useContextMenu` bindings win; the shell bridge's live opener serves the fallback.
  const contextMenu = useContextMenu?.() ?? fallbackContextMenu(openContextMenu ?? shell?.contextMenus.open)
  // The result-view registry belongs to this workbench instance: contributions are registered
  // once here and die with the component, never in a module-level singleton shared across mounts.
  const resultViews = useMemo<ResultViewRegistry>(() => {
    const registry = createResultViewRegistry()
    registerBuiltinResultViews(registry)
    return registry
  }, [])
  const ai = useMemo(() => createAiIntegration({
    editor: stores.editor, connections: stores.connections, preferences: stores.preferences, ui: stores.ui,
    ...(renderSlot === undefined ? {} : { renderSlot }), ...(SessionProvider === undefined ? {} : { SessionProvider }),
    ...(sessionServices === undefined ? {} : { sessionServices }), ...(report === undefined ? {} : { report }),
  }), [stores, renderSlot, SessionProvider, sessionServices, report])
  const context = useMemo<WorkbenchContextValue>(() => ({ api, stores, contextMenu, ai, resultViews, commands: stores.commands }), [api, stores, contextMenu, ai, resultViews])
  useConnectionMenu(stores, shell?.contextMenus, report)
  useWorkbenchRuntime(stores, shell?.workbenchRuntime)
  // The script tree's OS folder chooser is published by the shell once DSH mounts its picker.
  useEffect(() => {
    if (shell === undefined) return
    const sync = (): void => stores.scripts.setFolderPicker(shell.directoryPicker.get())
    sync()
    return shell.directoryPicker.subscribe(sync)
  }, [shell, stores])

  if (booting) return <div className="dc-panel dc-muted" style={{ padding: 16, flex: 1 }} data-dc-loading="">{t('数据库工作台正在装载…')}</div>
  if (fatal !== undefined || !prefsReady) {
    return (
      <div className="dc-panel" style={{ padding: 16, flex: 1, gap: 8 }} data-dc-fatal="">
        <strong>{t('数据库工作台无法打开')}</strong>
        {fatal === undefined ? <div className="dc-error">[client/error] {t('缺少 bootstrap')}</div> : <ErrorCard error={fatal} />}
        <div><button type="button" className="dc-btn" onClick={() => { void stores.connections.bootstrap().then(() => stores.start()) }}>{t('重试')}</button></div>
      </div>
    )
  }
  const panel = ai.panel
  return (
    <WorkbenchContext.Provider value={context}>
      <div data-dc-page="" className="dc-panel" style={{ flex: 1 }}>
        <WorkbenchHeader />
        <div className="dc-page-row" style={{ display: 'flex', flex: 1, minHeight: 0 }}>
          <ConnectionSidebar />
          <div className="dc-panel dc-workarea" data-dc-workarea="" style={{ flex: 1, minWidth: 0 }}>
            <Toolbar />
            {(notice !== '' || noticeError !== undefined) && (
              <div className="dc-muted" role={noticeError === undefined ? 'status' : 'alert'} style={{ display: 'flex', gap: 6, alignItems: 'center', padding: '3px 10px', flex: 'none', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)' }} data-dc-notice="" data-dc-notice-error={noticeError === undefined ? undefined : ''}>
                {noticeError === undefined
                  ? <span style={{ flex: 1 }}>{notice}</span>
                  : <span style={{ flex: 1, minWidth: 0 }}><ErrorCard error={noticeError} compact /></span>}
                <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => stores.ui.dismissNotice()} aria-label={t('关闭提示')}>×</button>
              </div>
            )}
            {configError !== undefined && <div className="dc-error" role="alert" style={{ padding: '3px 10px', flex: 'none' }}>{configError}</div>}
            <EditorArea />
            <ResultPane />
            <StatusBar />
          </div>
          {panel !== undefined && <ErrorBoundary report={report}><RefAiPanel bridge={panel} /></ErrorBoundary>}
        </div>
      </div>
      {settingsOpen && settingsChunk.module !== undefined && (
        <ErrorBoundary report={report}>
          <settingsChunk.module.SettingsDialogs ui={stores.ui} preferences={stores.preferences} locale={props.locale} api={api} />
        </ErrorBoundary>
      )}
      {settingsOpen && settingsChunk.module === undefined && settingsChunk.error !== undefined && (
        <Modal title={t('设置')} onClose={() => stores.ui.closeSettings()} testId="settings-error">
          <div className="dc-error" role="alert">{t('设置面板加载失败：{message}', { message: settingsChunk.error })}</div>
          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
            <button type="button" className="dc-btn" onClick={() => stores.ui.closeSettings()}>{t('关闭')}</button>
            <button type="button" className="dc-btn dc-btn-primary" onClick={settingsChunk.retry} data-dc-modal-autofocus="">{t('重试')}</button>
          </div>
        </Modal>
      )}
      {confirm !== undefined && (
        <ConfirmDialog title={confirm.title} confirmLabel={confirm.confirmLabel} cancelLabel={confirm.cancelLabel ?? t('取消')} danger={confirm.danger}
          onConfirm={() => stores.ui.settle(confirm.id, true)} onCancel={() => stores.ui.settle(confirm.id, false)}>
          {confirm.lines.map((line, index) => <div key={index} className={index === 0 ? undefined : 'dc-muted'}>{line}</div>)}
        </ConfirmDialog>
      )}
    </WorkbenchContext.Provider>
  )
}
