/** Race a promise against a timer without leaking the timer after the promise settles. */
export async function withDeadline(promise: Promise<unknown>, ms: number): Promise<{ readonly timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), Math.max(1, ms)); (timer as unknown as { unref?: () => void }).unref?.() })
  const result = await Promise.race([promise.then(() => 'done' as const, () => 'done' as const), timeout])
  if (timer !== undefined) clearTimeout(timer)
  return { timedOut: result === 'timeout' }
}
