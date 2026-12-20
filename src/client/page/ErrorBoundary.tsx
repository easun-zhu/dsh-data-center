/**
 * Error boundary around every slot entry (design hard requirement from S0/S2): a throw inside a `main`
 * entry unmounts the whole application root, so the boundary reports and shows an inline alert instead.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react'
import { ui } from '../views/index.ts'
import type { Translate } from '../views/index.ts'

interface BoundaryProps {
  readonly t: Translate
  readonly report: (message: string) => void
  readonly children: ReactNode
}

export class ErrorBoundary extends Component<BoundaryProps, { readonly failed: string | null }> {
  state: { readonly failed: string | null } = { failed: null }

  static getDerivedStateFromError(error: unknown): { readonly failed: string } {
    return { failed: error instanceof Error ? `${error.name}: ${error.message}` : String(error) }
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    const stack = error instanceof Error ? (error.stack ?? '') : ''
    this.props.report(`${this.state.failed ?? ''}\n${stack.slice(0, 1500)}\n${typeof info.componentStack === 'string' ? info.componentStack.slice(0, 1500) : ''}`)
  }

  render(): ReactNode {
    if (this.state.failed !== null) {
      return (
        <div role="alert" data-dc-error="" className="dc-panel" style={{ padding: 16, whiteSpace: 'pre-wrap' }}>
          <div className="dc-error">{this.props.t('app.failed')}</div>
          <div className="dc-muted" style={{ marginTop: 6 }}>{this.state.failed}</div>
        </div>
      )
    }
    return this.props.children
  }
}
