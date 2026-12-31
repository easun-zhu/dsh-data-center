/**
 * Inline one-line execution status for multi-stage data edits. It uses the same plain status row
 * as an ordinary run's “执行中… · 耗时” line: completed stages, the running stage and the final
 * total flow in place without adding a separate card or dialog.
 */
import { useEffect, type ReactNode } from 'react'
import { t } from '../i18n.ts'
import { useStoreSelector } from '../store/react.ts'
import type { OperationProgress, OperationStatus } from '../store/uiStore.ts'
import { useWorkbench } from './bridge.ts'
import { formatDuration } from './helpers.ts'
import { LiveDuration } from './live-duration.tsx'
import { cx } from './ui.tsx'

const COMPLETED_VISIBLE_MS = 1_600

function stepText(step: OperationProgress['steps'][number]): string {
  switch (step.status) {
    case 'running': return step.runningText
    case 'completed': return step.completedText
    case 'failed': return step.failedText
    case 'cancelled': return step.cancelledText
  }
}

function statusMark(status: OperationStatus): string {
  switch (status) {
    case 'running': return '…'
    case 'completed': return '✓'
    case 'failed': return '✕'
    case 'cancelled': return '–'
  }
}

export function OperationProgressLine({ scope = 'result' }: { readonly scope?: 'result' | 'object' } = {}): ReactNode {
  const { stores } = useWorkbench()
  const operation = useStoreSelector(stores.ui.store, (state) => state.operation)
  const runState = useStoreSelector(stores.runs.store, (state) => (operation === undefined ? undefined : state.runs[operation.tabId]?.state))
  const visible = operation !== undefined && (scope === 'object' ? operation.tabId === '' : operation.tabId !== '')
  const operationId = visible ? operation.id : undefined
  const operationStatus = visible ? operation.status : undefined
  useEffect(() => {
    if (operationId === undefined || operationStatus !== 'completed') return
    const timer = setTimeout(() => stores.ui.dismissOperation(operationId), COMPLETED_VISIBLE_MS)
    return () => clearTimeout(timer)
  }, [operationId, operationStatus, stores])

  if (operation === undefined || !visible) return null
  const running = operation.status === 'running'
  const active = operation.steps.find((step) => step.status === 'running')
  const cancelable = running && active?.key === 'query' && operation.tabId !== ''
  const stopping = runState === 'stopping'
  const failed = operation.status === 'failed' || operation.status === 'cancelled'
  return (
    <div
      className="dc-muted"
      role="status"
      aria-live="polite"
      data-dc-operation-progress={operation.status}
      data-dc-operation-tab={operation.tabId}
      style={{
        flex: 'none',
        display: 'flex',
        alignItems: 'baseline',
        gap: 6,
        padding: scope === 'object' ? '0' : '6px 10px',
        lineHeight: 1.5,
        flexWrap: 'wrap',
      }}
    >
      <span data-dc-operation-log="" style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6, flex: '1 1 420px', minWidth: 0, flexWrap: 'wrap' }}>
        {operation.steps.map((step, index) => {
          const stepFailed = step.status === 'failed' || step.status === 'cancelled'
          return (
            <span key={step.key} style={{ display: 'inline-flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
              <span data-dc-operation-step={step.key} data-dc-operation-status={step.status}
                style={{ color: stepFailed ? 'var(--dsw-alias-state-error-primary)' : undefined }}>
                <span aria-hidden="true">{statusMark(step.status)}</span>{' '}
                <span data-dc-operation-text="">{stepText(step)}</span>
                {step.detail !== undefined && step.detail !== '' && <span data-dc-operation-detail="">（{step.detail}</span>}
                <span data-dc-operation-elapsed="">
                  {step.detail !== undefined && step.detail !== '' ? '，' : ' · '}{step.status === 'running'
                    ? <>{t('已耗时')} <LiveDuration startedAt={step.startedAt} /></>
                    : t('耗时 {duration}', { duration: formatDuration(step.durationMs ?? 0) })}{step.detail !== undefined && step.detail !== '' ? '）' : ''}
                </span>
              </span>
              {index < operation.steps.length - 1 && <span aria-hidden="true">·</span>}
            </span>
          )
        })}
        {operation.finishedAt !== undefined && (
          <span className={cx(failed && 'dc-error')} data-dc-operation-total="">
            · {t('本次操作共耗时 {duration}', { duration: formatDuration(operation.finishedAt - operation.startedAt) })}
          </span>
        )}
      </span>
      {cancelable && (
        <button type="button" className="dc-btn dc-btn-danger" disabled={stopping} onClick={() => { void stores.runs.cancel(operation.tabId) }} data-dc-operation-cancel="">
          {stopping ? t('正在取消查询…') : t('取消查询')}
        </button>
      )}
      {!running && <button type="button" className="dc-btn dc-btn-ghost" style={{ padding: '0 6px' }} onClick={() => { stores.ui.dismissOperation(operation.id) }} data-dc-operation-close="">{t('关闭')}</button>}
    </div>
  )
}
