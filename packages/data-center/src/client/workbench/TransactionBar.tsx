/**
 * The tab's transaction bar: shown under the toolbar while the tab is in manual-commit mode (with
 * or without an open transaction). An open transaction shows what the server reports (isolation
 * level, read-only, statement count, an aborted block) and, where the product supports them, its
 * savepoints with "roll back to"; without one it shows how the next BEGIN will be opened (isolation
 * level, read-only). Committing an aborted block is confirmed first: the server will roll back.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { FEATURE_SLICES } from '../../shared/features.ts'
import type { IsolationLevel } from '../../shared/types.ts'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import { filterBeginOptions, isolationLabel, selectActiveForTab, transactionLimitsOf } from '../store/transactionStore.ts'
import { useWorkbench } from './bridge.ts'
import { useTargetSnapshot } from './catalog-hooks.ts'
import { cx } from './ui.tsx'

export const SAVEPOINT_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

export function TransactionBar({ tabId }: { readonly tabId: string }): ReactNode {
  const { stores } = useWorkbench()
  const { transactions, ui, editor } = stores
  const transaction = useStoreSelector(transactions.store, (state) => selectActiveForTab(state.transactions, tabId))
  const manual = useStoreSelector(transactions.store, (state) => state.manualTabs[tabId] === true)
  const beginOptions = useStoreSelector(transactions.store, (state) => state.beginOptions[tabId])
  const target = editor.tabOf(tabId)?.targetRef
  const snapshot = useTargetSnapshot(target)
  const limits = transactionLimitsOf(snapshot?.capabilities.features[FEATURE_SLICES.transaction.managed])
  const [adding, setAdding] = useState(false)
  const [name, setName] = useState('')
  useEffect(() => {
    if (snapshot === undefined || beginOptions === undefined) return
    const filtered = filterBeginOptions(beginOptions, limits)
    if (filtered?.isolation === beginOptions.isolation && filtered?.readOnly === beginOptions.readOnly) return
    // The tab was rebound (or the target's capabilities changed): drop options the new product
    // does not accept instead of sending a stale BEGIN or hiding them without clearing them.
    transactions.setBeginOptions(tabId, { isolation: filtered?.isolation, readOnly: filtered?.readOnly })
  }, [snapshot, limits, beginOptions, tabId, transactions])
  if (!manual && transaction === undefined) return null
  const busy = transaction?.busy === true
  const open = transaction !== undefined
  // The store merges the patch; an `undefined` field is the user picking "server default" again.
  const setOptions = (patch: { readonly isolation?: IsolationLevel | undefined; readonly readOnly?: boolean | undefined }): void => { transactions.setBeginOptions(tabId, patch) }
  const defaultName = `sp${String((transaction?.savepoints.length ?? 0) + 1)}`
  const submitSavepoint = (candidate: string): void => {
    if (!SAVEPOINT_NAME.test(candidate)) return
    setAdding(false); setName('')
    void transactions.savepoint(tabId, candidate)
  }
  const draft = name.trim() || defaultName
  const rollbackTo = async (savepoint: string): Promise<void> => {
    const after = transaction?.savepoints.indexOf(savepoint) ?? -1
    const drops = after >= 0 && after < (transaction?.savepoints.length ?? 0) - 1
    const accepted = await ui.confirm({
      title: t('回滚到保存点 {name}', { name: savepoint }), confirmLabel: t('回滚到此处'), cancelLabel: t('取消'),
      lines: [t('撤销这个保存点之后执行的语句；保存点本身保留。'), ...(drops ? [t('之后建立的保存点（{names}）会被丢弃。', { names: transaction!.savepoints.slice(after + 1).join(', ') })] : [])],
    })
    if (accepted) void transactions.rollbackTo(tabId, savepoint)
  }
  return (
    <div className="dc-toolbar-row" style={{ minHeight: 30, gap: 6 }} data-dc-toolbar-row="transaction" data-dc-tx-bar="" data-dc-tx-open={open ? '' : undefined} data-dc-tx-aborted={transaction?.aborted === true ? '' : undefined}>
      <span className="dc-muted">{t('本标签事务')}</span>
      {open ? (
        <>
          {transaction.isolation !== undefined && <span className="dc-pill" data-dc-tx-isolation="">{t('隔离：{level}', { level: isolationLabel(transaction.isolation) })}</span>}
          {transaction.readOnly === true && <span className="dc-pill" data-dc-tx-read-only="">{t('只读')}</span>}
          <span className="dc-pill">{t('{count} 条语句', { count: transaction.statementCount })}</span>
          {transaction.aborted && <span className="dc-error" role="alert" data-dc-tx-aborted-flag="">{t('⚠ 已中止：本事务有语句失败，后续语句被拒绝，提交实际会回滚；只能回滚')}</span>}
          {limits?.savepoints === true && (
            <>
              <span className="dc-divider" aria-hidden="true" />
              <span className="dc-muted">{t('保存点')}</span>
              {transaction.savepoints.length === 0 && !adding && <span className="dc-muted" data-dc-tx-no-savepoint="">{t('（还没有）')}</span>}
              {transaction.savepoints.map((savepoint) => (
                <button key={savepoint} type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} disabled={busy} onClick={() => void rollbackTo(savepoint)}
                  title={t('回滚到保存点 {name}：撤销它之后的语句', { name: savepoint })} data-dc-tx-savepoint={savepoint}>{savepoint} ↶</button>
              ))}
              {adding ? (
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }} data-dc-tx-savepoint-form="">
                  <input className="dc-input" style={{ width: 120, padding: '0 6px' }} value={name} placeholder={defaultName} aria-label={t('保存点名称')} autoFocus
                    aria-invalid={name.trim() !== '' && !SAVEPOINT_NAME.test(name.trim())} onChange={(event) => setName(event.target.value)}
                    onKeyDown={(event) => { if (event.key === 'Enter') submitSavepoint(draft); if (event.key === 'Escape') { setAdding(false); setName('') } }} />
                  <button type="button" className="dc-btn" style={{ padding: '0 6px' }} disabled={!SAVEPOINT_NAME.test(draft)} onClick={() => submitSavepoint(draft)} data-dc-tx-savepoint-ok="">{t('建立')}</button>
                  <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => { setAdding(false); setName('') }}>{t('取消')}</button>
                </span>
              ) : (
                <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} disabled={busy} onClick={() => { setAdding(true); setName('') }} data-dc-tx-savepoint-add="">+ {t('保存点')}</button>
              )}
            </>
          )}
        </>
      ) : (
        <>
          <span className="dc-muted">{t('下一次运行开启事务：')}</span>
          {limits !== undefined && limits.isolations.length > 0 && (
            <select className="dc-input" style={{ width: 'auto', padding: '0 6px' }} value={beginOptions?.isolation ?? ''} aria-label={t('隔离级别')} data-dc-tx-isolation-pick=""
              onChange={(event) => setOptions({ isolation: event.target.value === '' ? undefined : event.target.value as IsolationLevel })}>
              <option value="">{t('服务器默认')}</option>
              {limits.isolations.map((level) => <option key={level} value={level}>{isolationLabel(level)}</option>)}
            </select>
          )}
          {limits?.readOnlyBegin === true && (
            <label className={cx('dc-grid-check')} style={{ gap: 4 }} title={t('以只读事务开始：服务器拒绝其中的写语句')} data-dc-tx-read-only-pick="">
              <input type="checkbox" checked={beginOptions?.readOnly === true} onChange={(event) => setOptions({ readOnly: event.target.checked || undefined })} />
              <span>{t('只读开始')}</span>
            </label>
          )}
        </>
      )}
    </div>
  )
}
