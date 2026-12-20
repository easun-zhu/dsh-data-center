/**
 * Clipboard writes that tell the truth (M4 round 11, review P1-11): one helper for every copy in the
 * workbench, answering whether the write happened, so no caller shows "已复制" after a failure or
 * leaves an unhandled rejection behind. A missing `navigator.clipboard` (insecure context) is a failure.
 */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) return false
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}
