// Probe of node:sqlite facts the SQLite adapter relies on (design §7.2). Run: node scripts/probe-sqlite.mjs
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'dc-probe-'))
const path = join(dir, 'probe.sqlite')
console.log('node', process.versions.node, 'sqlite', process.versions.sqlite)
const db = new DatabaseSync(path, { timeout: 5000 })
console.log('isTransaction' in db, typeof db.isTransaction, 'isTransaction', db.isTransaction)
console.log('isOpen' in db, typeof db.isOpen, 'location', typeof db.location)
console.log('exec:', typeof db.exec, 'prepare:', typeof db.prepare, 'createSession', typeof db.createSession, 'applyChangeset', typeof db.applyChangeset, 'function', typeof db.function, 'aggregate', typeof db.aggregate, 'enableLoadExtension', typeof db.enableLoadExtension, 'setAuthorizer', typeof db.setAuthorizer)
db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, big BIGINT, name TEXT, blob BLOB, flag BOOLEAN, price DECIMAL(10,2), at DATETIME)')
const stmt = db.prepare('SELECT * FROM t')
console.log('columns', JSON.stringify(stmt.columns()))
stmt.setReadBigInts(true)
db.exec("INSERT INTO t (big, name, blob, flag, price, at) VALUES (9007199254740993, 'x', x'00ff', 1, 1.5, '2026-12-19 12:00:00')")
const rows = stmt.all()
console.log('row', rows[0], Object.fromEntries(Object.entries(rows[0]).map(([k, v]) => [k, typeof v])))
const run = db.prepare("INSERT INTO t (name) VALUES (?)").run('y')
console.log('run result', run, typeof run.changes, typeof run.lastInsertRowid)
const ins = db.prepare("INSERT INTO t (name) VALUES ('z')")
console.log('insert columns', JSON.stringify(ins.columns()))
try { db.prepare('SELECT * FROM nope').all() } catch (e) { console.log('error', e.code, e.errcode, e.errstr, JSON.stringify(e.message)) }
try { db.prepare('UPDATE t SET x = 1').all() } catch (e) { console.log('error2', e.code, e.errcode, JSON.stringify(e.message)) }
db.exec('BEGIN'); console.log('in tx', db.isTransaction); db.exec('ROLLBACK'); console.log('after rollback', db.isTransaction)
const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM t WHERE id = 1').all()
console.log('plan', plan, JSON.stringify(db.prepare('EXPLAIN QUERY PLAN SELECT * FROM t WHERE id = 1').columns()))
console.log('table_info', db.prepare('PRAGMA table_info(t)').all())
console.log('index_list', db.prepare('PRAGMA index_list(t)').all())
console.log('foreign_key_list', db.prepare('PRAGMA foreign_key_list(t)').all())
console.log('master', db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table','view')").all())
console.log('db list', db.prepare('PRAGMA database_list').all())
const ro = new DatabaseSync(path, { readOnly: true })
try { ro.exec('INSERT INTO t (name) VALUES (\'ro\')') } catch (e) { console.log('readonly error', e.code, e.errcode) }
ro.close()
db.close()
try { new DatabaseSync(join(dir, 'missing.sqlite')) ; console.log('created missing file (default behaviour)') } catch (e) { console.log('missing error', e.message) }
rmSync(dir, { recursive: true, force: true })
