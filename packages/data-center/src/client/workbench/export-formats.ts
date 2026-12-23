/** Export format vocabulary shared by the result grid menu and the lazily loaded exporter chunk. */
export type ExportFormat = 'csv' | 'json' | 'markdown' | 'insert' | 'html' | 'xml' | 'xlsx'
export const EXPORT_FORMATS: readonly ExportFormat[] = Object.freeze(['csv', 'json', 'markdown', 'insert', 'html', 'xml', 'xlsx'])
export interface ExportTextFile { readonly text: string; readonly filename: string; readonly mime: string }
export interface ExportBinaryFile { readonly bytes: Uint8Array; readonly filename: string; readonly mime: string }
export type ExportFile = ExportTextFile | ExportBinaryFile
