/** Late-bound workbench commands used by old shell integrations (the SQL fence's 「在工作台打开」). */
export interface WorkbenchRuntime {
  openSqlInTab(sql: string): void
}
let runtime: WorkbenchRuntime | undefined
let pendingSql: string | undefined

export function provideWorkbenchRuntime(next: WorkbenchRuntime): () => void {
  runtime = next
  return () => { if (runtime === next) runtime = undefined }
}
export function openSqlInWorkbench(sql: string): void {
  if (sql.trim() === '') return
  if (runtime !== undefined) runtime.openSqlInTab(sql)
  else pendingSql = sql
}
export function takePendingWorkbenchSql(): string | undefined {
  const sql = pendingSql
  pendingSql = undefined
  return sql
}
