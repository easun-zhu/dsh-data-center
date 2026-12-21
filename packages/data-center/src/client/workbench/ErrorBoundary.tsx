import { Component, type ErrorInfo, type ReactNode } from 'react'

/** Every slot entry and the optional AI pane carries its own boundary; a render error never unmounts the app root. */
export class ErrorBoundary extends Component<{ readonly children?: ReactNode; readonly report?: (message: string) => void }, { readonly error?: Error }> {
  override state: { readonly error?: Error } = {}
  static getDerivedStateFromError(error: Error): { readonly error: Error } { return { error } }
  override componentDidCatch(error: Error, info: ErrorInfo): void {
    void info
    this.props.report?.(`render error: ${error.message}`)
  }
  override render(): ReactNode {
    if (this.state.error !== undefined) {
      return (
        <div className="dc-panel" style={{ padding: 12, gap: 8, flex: 1 }} role="alert" data-dc-error-boundary="">
          <div className="dc-error">数据库工作台界面出错（已隔离，应用其余部分不受影响）：{this.state.error.message}</div>
          <div><button type="button" className="dc-btn" onClick={() => this.setState({ error: undefined })}>重试</button></div>
        </div>
      )
    }
    return this.props.children
  }
}
