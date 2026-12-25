// @ts-ignore -- node-oracledb 6.10 ships no TypeScript declarations; oracledb-types.ts declares the narrow surface we use.
import oracledbModule from 'oracledb'
import type { OracleModule, OraFetchTypeHandler, OraMetaData } from './oracledb-types.ts'

export const oracle = oracledbModule as unknown as OracleModule

// Connection-independent fetch settings. NUMBER must arrive as exact text (a JS number loses
// precision; BINARY_FLOAT / BINARY_DOUBLE follow and arrive as Oracle's own text, `NaN` and
// `Infinity` included). JSON arrives as the server's text so a big integer is never rounded
// through a JS number. DATE / TIMESTAMP are deliberately NOT fetched as strings: node-oracledb
// Thin converts them through `Date#toString()` (`Fri Dec 25 2026 10:31:13 GMT+0800 (中国标准时间)`),
// which loses microseconds and the zone; the codec formats the JS `Date` to milliseconds instead
// (README). CLOB / NCLOB / BLOB are decided per execute by `lobFetchHandler`. A setting the module
// refuses leaves its defaults; the codec handles both representations.
try {
  oracle.fetchAsString = [oracle.NUMBER, oracle.DB_TYPE_JSON]
  oracle.fetchAsBuffer = []
} catch {
  // Keep the module defaults; ValueCodec handles both representations.
}

/**
 * The per-execute fetch handler: character LOBs as strings and BLOBs as buffers, so nothing needs
 * an asynchronous read. With a per-cell limit the LOBs stay `Lob` locators instead: the session
 * reads at most `maxCellBytes` of each (`lob.getData(1, limit)`) and marks the cell truncated.
 */
export function lobFetchHandler(maxCellBytes?: number): OraFetchTypeHandler {
  return (meta: OraMetaData) => {
    const type = meta.dbType
    if (type === oracle.DB_TYPE_CLOB || type === oracle.DB_TYPE_NCLOB) return maxCellBytes === undefined ? { type: oracle.STRING } : undefined
    if (type === oracle.DB_TYPE_BLOB) return maxCellBytes === undefined ? { type: oracle.BUFFER } : undefined
    return undefined
  }
}
