import { Component, type ErrorInfo, type ReactNode } from 'react'
import { t } from '../i18n.ts'
import { errorReportText, errorSummary } from './helpers.ts'

/** Every slot entry and the optional AI pane carries its own boundary; a render error never unmounts the app root. */
export class ErrorBoundary extends Component<{ readonly children?: ReactNode; readonly report?: (message: string) => void }, { readonly error?: Error; readonly detail?: string }> {
  override state: { readonly error?: Error; readonly detail?: string } = {}
  static getDerivedStateFromError(error: Error): { readonly error: Error } { return { error } }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    const summary = errorSummary(error.name, error.message, error.stack)
    this.props.report?.(`render error: ${summary}`)
    console.error(`database workbench render error: ${summary}`, info.componentStack)
    this.setState({ detail: errorReportText(summary, info.componentStack ?? undefined) })
  }
  override render(): ReactNode {
    if (this.state.error !== undefined) {
      return (
        <div className="dc-panel" style={{ padding: 12, gap: 8, flex: 1 }} role="alert" data-dc-error-boundary="">
          <div className="dc-error">{t('数据库工作台界面出错（已隔离，应用其余部分不受影响）：{message}', { message: this.state.error.message })}</div>
          {this.state.detail !== undefined && (
            <details data-dc-error-detail="">
              <summary>{t('错误详情（可复制）')}</summary>
              <pre className="dc-ddl" style={{ maxHeight: 200, overflow: 'auto' }}>{this.state.detail}</pre>
            </details>
          )}
          <div><button type="button" className="dc-btn" onClick={() => this.setState({ error: undefined })}>{t('重试')}</button></div>
        </div>
      )
    }
    return this.props.children
  }
}
