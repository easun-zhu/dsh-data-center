/**
 * The ```sql fence layer (design §5.2 "AI → 编辑器"): keeps DSH's rendered fence and adds 「在工作台打开」,
 * which puts the statement into an editor tab and brings the workbench forward. Offered only in
 * conversations bound to a connection (the DBA sessions), so ordinary sessions' fences stay untouched.
 */
import type { ReactNode } from 'react'
import { useStore, type Workbench } from '../stores/index.ts'
import { ui, type Translate } from '../views/index.ts'

export interface SqlFenceLayerProps {
  readonly t: Translate
  readonly lang: string
  readonly code: string
  readonly streaming: boolean
  /** The next inner layer: DSH's own code block. */
  readonly children: ReactNode
  /** Session scope standard prop (the conversation the fence is rendered in). */
  readonly sessionId: string
  /** Slot inject: late-bound workbench and the navigation that shows the workbench panel. */
  readonly workbench: () => Workbench | undefined
  readonly showWorkbench: () => void
}

export function SqlFenceLayer(props: SqlFenceLayerProps): ReactNode {
  const workbench = props.workbench()
  if (workbench === undefined || props.streaming || props.code.trim() === '') return props.children
  return <SqlFenceOf t={props.t} code={props.code} sessionId={props.sessionId} showWorkbench={props.showWorkbench} workbench={workbench}>{props.children}</SqlFenceOf>
}

function SqlFenceOf(props: { readonly t: Translate; readonly code: string; readonly sessionId: string; readonly showWorkbench: () => void; readonly workbench: Workbench; readonly children: ReactNode }): ReactNode {
  const { t, code, children, sessionId, workbench, showWorkbench } = props
  const ai = useStore(workbench.ai)
  if (!ai.bindings.some((binding) => binding.sessionId === sessionId)) return children
  return (
    <div style={{ position: 'relative' }} data-dc-sql-fence="">
      {children}
      <button
        type="button" className="dc-btn dc-btn-ghost" style={{ position: 'absolute', top: 4, right: 8, background: 'var(--dsw-alias-bg-base)' }}
        title={t('ai.openInWorkbenchHint')} data-dc-sql-open=""
        onClick={() => { workbench.openSqlInEditor(code); showWorkbench() }}
      >
        {t('ai.openInWorkbench')}
      </button>
    </div>
  )
}
