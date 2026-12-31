/** A self-ticking duration label; only this span re-renders while a run or operation is active. */
import { useEffect, useState, type ReactNode } from 'react'
import { formatDuration } from './helpers.ts'

export function LiveDuration({ startedAt, intervalMs = 100 }: { readonly startedAt: number; readonly intervalMs?: number }): ReactNode {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [startedAt, intervalMs])
  return <span data-dc-live-duration="" aria-hidden="true">{formatDuration(Math.max(0, now - startedAt))}</span>
}
