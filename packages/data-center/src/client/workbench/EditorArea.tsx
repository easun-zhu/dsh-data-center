/** Editor tabs: SQL tabs (restored CodeMirror 6) from the v2 workspace plus ephemeral connection-browser tabs. */
import { useEffect, useState, type ReactNode } from 'react'
import type { SQLNamespace } from '@codemirror/lang-sql'
import { useWorkbench } from './bridge.ts'
import { ConnectionDetail } from './ConnectionDetail.tsx'
import { SqlEditor } from './SqlEditor.tsx'
import { manifestFor, targetKey } from './helpers.ts'
import { errorText, Modal, panelProps, TabList, ui } from './ui.tsx'

export function EditorArea(): ReactNode {
  const { tabs, detailTabs, activeSqlTab, activeDetail, selectTab, selectDetail, closeTab, closeDetail, createTab, transactions, commit, rollback, runErrors, api, connections, drivers, updateTab, updateSelection, execute } = useWorkbench()
  const [closing, setClosing] = useState<{ readonly id: string; readonly title: string }>()
  const [closingBusy, setClosingBusy] = useState(false)
  const [completion, setCompletion] = useState<{ readonly namespace: SQLNamespace; readonly defaultSchema?: string }>()
  const closingError = closing === undefined ? undefined : runErrors[closing.id]
  const activeId = activeDetail?.id ?? activeSqlTab?.id
  const target = activeSqlTab?.targetRef
  const targetConnection = target === undefined ? undefined : connections.find((candidate) => candidate.id === target.connectionId)
  const profile = targetConnection === undefined ? undefined : manifestFor(drivers, targetConnection.driverId, targetConnection.productId)?.authoring
  const completionKey = target === undefined ? '' : targetKey(target)

  // Best-effort schema completion for the current SQL target. It reads the same v2 catalog routes as
  // the object browser; it never blocks editing and failures simply fall back to keyword completion.
  useEffect(() => {
    setCompletion(undefined)
    if (target === undefined) return
    let cancelled = false
    const timer = setTimeout(() => {
      void (async () => {
        try {
          let namespaceName = target.namespace?.[0]
          if (namespaceName === undefined) {
            const listed = await api.listNamespaces({ target })
            namespaceName = listed.items[0]
          }
          if (namespaceName === undefined || cancelled) return
          const listed = await api.listObjects({ target, namespace: [namespaceName], limit: 300 })
          if (cancelled) return
          const tables: Record<string, SQLNamespace> = {}
          const objects = listed.items.filter((object) => object.kind === 'table' || object.kind === 'view' || object.kind === 'materialized-view')
          for (const object of objects) tables[object.name] = []
          // Columns are fetched only for a bounded first slice; the full metadata stays in object browser.
          await Promise.all(objects.slice(0, 24).map(async (object) => {
            try {
              const description = await api.describeObject({ target, object: { namespace: [namespaceName], name: object.name, kind: object.kind } })
              tables[object.name] = description.object.columns.map((column) => column.name)
            } catch { /* table-name completion still works when one object cannot be described */ }
          }))
          if (!cancelled) setCompletion({ namespace: { [namespaceName]: tables }, defaultSchema: namespaceName })
        } catch { if (!cancelled) setCompletion(undefined) }
      })()
    }, 250)
    return () => { cancelled = true; clearTimeout(timer) }
  }, [completionKey, api])

  const onClose = (id: string): void => {
    if (detailTabs.some((tab) => tab.id === id)) closeDetail(id)
    else if (transactions.some((candidate) => candidate.owner.kind === 'tab' && candidate.owner.id === id && candidate.state === 'active')) {
      const tab = tabs.find((candidate) => candidate.id === id)
      setClosing({ id, title: tab?.title ?? 'SQL' })
    } else closeTab(id)
  }
  const closeWithTransaction = async (action: 'commit' | 'rollback'): Promise<void> => {
    if (closing === undefined) return
    setClosingBusy(true)
    try {
      const settled = await (action === 'commit' ? commit(closing.id) : rollback(closing.id))
      if (settled) { closeTab(closing.id); setClosing(undefined) }
    } finally { setClosingBusy(false) }
  }
  const tabItems = [
    ...tabs.map((tab) => {
      const tx = transactions.find((candidate) => candidate.owner.kind === 'tab' && candidate.owner.id === tab.id && candidate.state === 'active')
      return {
        id: tab.id, label: <span data-dc-tab-kind="sql">{tab.title}</span>, closeLabel: `关闭 ${tab.title}`, extra: { 'data-dc-tab-id': tab.id, 'data-dc-tab-kind': 'sql' },
        badge: tx === undefined ? undefined : <span title={`事务：${tx.statementCount} 条语句`} data-dc-tab-tx="active" style={{ fontSize: 'calc(var(--dsh-content-font-size-secondary, 13px) - 3px)', color: 'var(--dsw-alias-state-business-primary)' }}><span className="dc-vh">事务中</span>●</span>,
      }
    }),
    ...detailTabs.map((tab) => ({ id: tab.id, label: <span data-dc-tab-kind="connection">{tab.title}</span>, closeLabel: `关闭 ${tab.title}`, extra: { 'data-dc-tab-id': tab.id, 'data-dc-tab-kind': 'connection' } })),
  ]
  return (
    <div className="dc-panel" style={{ flex: 1, minHeight: 120 }} data-dc-editor="">
      <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px 0', borderBottom: 'var(--dsh-hairline-width, 0.5px) solid var(--dsw-alias-border-l3)', flex: 'none' }}>
        <TabList label="编辑器标签" activeId={activeId} onSelect={(id) => { if (detailTabs.some((tab) => tab.id === id)) selectDetail(id); else selectTab(id) }} onClose={onClose}
          style={{ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }} tabs={tabItems} />
        <button type="button" className="dc-btn dc-btn-ghost" onClick={createTab} title="新建 SQL 标签" aria-label="新建 SQL 标签" data-dc-editor-add="">+</button>
        <span className="dc-muted" style={{ marginLeft: 'auto', padding: '0 6px' }}>Ctrl+Enter / Alt+Enter 执行当前语句</span>
      </div>
      {activeDetail === undefined && activeSqlTab === undefined ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }} data-dc-editor-empty="">
          <span className="dc-muted">还没有打开的 SQL 标签</span>
          <button type="button" className="dc-btn" onClick={createTab} data-dc-editor-new="">新建 SQL</button>
        </div>
      ) : (
        <div {...panelProps(activeId ?? 'none')} style={{ flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0 }} data-dc-tab-panel={activeId}>
          {activeDetail !== undefined ? <ConnectionDetail tab={activeDetail} /> : activeSqlTab !== undefined ? (
            <SqlEditor key={activeSqlTab.id} value={activeSqlTab.text} ariaLabel={`SQL 编辑器：${activeSqlTab.title}`}
              profile={profile} namespace={completion?.namespace} defaultSchema={completion?.defaultSchema}
              placeholder="在此输入 SQL；多条语句以分号分隔，逐条执行"
              onChange={(text) => updateTab(activeSqlTab.id, { text })}
              onSelection={(from, to) => updateSelection(activeSqlTab.id, from, to)}
              onRun={() => { void execute(activeSqlTab.id, 'current') }} />
          ) : null}
        </div>
      )}
      {closing !== undefined && (
        <Modal title="关闭含未提交事务的标签" onClose={() => { if (!closingBusy) setClosing(undefined) }}>
          <div style={{ lineHeight: 1.6 }}>标签「{closing.title}」还有一个未提交的事务。关闭前请选择：</div>
          <div className="dc-muted">提交会永久写入数据库；回滚会撤销这个标签在本事务中的全部更改。提交或回滚失败时标签保持打开。</div>
          {closingError !== undefined && <div className="dc-error" role="alert" style={{ padding: '4px 0' }}>{errorText(closingError)}</div>}
          <div style={{ ...ui.row, justifyContent: 'flex-end', gap: 6, marginTop: 10 }}>
            <button type="button" className="dc-btn" disabled={closingBusy} onClick={() => setClosing(undefined)} data-dc-close-tx-cancel="">取消</button>
            <button type="button" className="dc-btn dc-btn-danger" disabled={closingBusy} onClick={() => void closeWithTransaction('rollback')} data-dc-close-tx-rollback="">回滚并关闭</button>
            <button type="button" className="dc-btn dc-btn-primary" disabled={closingBusy} onClick={() => void closeWithTransaction('commit')} data-dc-close-tx-commit="">提交并关闭</button>
          </div>
        </Modal>
      )}
    </div>
  )
}
