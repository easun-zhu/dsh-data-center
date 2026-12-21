// @ts-ignore -- node-oracledb 6.10 ships no TypeScript declarations; oracledb-types.ts declares the narrow surface we use.
import oracledbModule from 'oracledb'
import type { OracleModule } from './oracledb-types.ts'

export const oracle = oracledbModule as unknown as OracleModule

// These are connection-independent fetch settings. Exact NUMBER text is mandatory (a JS number
// loses precision); CLOB/NCLOB come back as strings, BLOB as Buffer. DATE/TIMESTAMP are fetched as
// the session's NLS text so sub-millisecond fractions survive; decode also parses Date objects if a
// particular server ignores the fetch conversion. If a fetch setting is rejected, decode remains
// correct for the values the driver returns by default (Date/Number/Buffer).
try {
  oracle.fetchAsString = [oracle.NUMBER, oracle.CLOB, oracle.NCLOB, oracle.DB_TYPE_TIMESTAMP, oracle.DB_TYPE_JSON]
  oracle.fetchAsBuffer = [oracle.BLOB]
} catch {
  // Keep the module defaults; ValueCodec handles both representations.
}
