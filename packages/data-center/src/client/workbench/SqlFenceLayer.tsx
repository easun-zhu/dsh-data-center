/** Restores the old bound-conversation SQL fence action: open the code in a new workbench tab, never run it automatically. */
import { useEffect, useState, type ReactNode } from 'react'
import { t } from '../i18n.ts'
import { useUiLocaleRevision } from '../i18n-react.ts'

export interface SqlFenceLayerProps {
  readonly lang?: string
  readonly code: string
  readonly streaming?: boolean
  readonly children: ReactNode
  readonly sessionId?: string
  readonly isBound: (sessionId: string) => Promise<boolean>
  readonly showWorkbench: () => void
  /** The shell-owned bridge to the workbench (`shell-bindings.ts`): runs now or holds the SQL until the workbench mounts. */
  readonly openSqlInWorkbench: (sql: string) => void
}

export function SqlFenceLayer(props: SqlFenceLayerProps): ReactNode {
  useUiLocaleRevision()
  const { code, streaming = false, children, sessionId, isBound, showWorkbench, openSqlInWorkbench } = props
  const [bound, setBound] = useState(false)
  useEffect(() => {
    if (sessionId === undefined || sessionId === '') { setBound(false); return }
    let cancelled = false
    setBound(false)
    void isBound(sessionId).then((value) => { if (!cancelled) setBound(value) }).catch(() => { if (!cancelled) setBound(false) })
    return () => { cancelled = true }
  }, [sessionId, isBound])
  if (!bound || streaming || code.trim() === '') return children
  return (
    <div style={{ position: 'relative' }} data-dc-sql-fence="">
      {children}
      <button type="button" className="dc-btn dc-btn-ghost" style={{ position: 'absolute', top: 4, right: 8, background: 'var(--dsw-alias-bg-base)' }}
        title={t('把这段 SQL 放进新的工作台标签；不会自动执行')} data-dc-sql-open=""
        onClick={() => { openSqlInWorkbench(code); showWorkbench() }}>
        {t('在工作台打开')}
      </button>
    </div>
  )
}
