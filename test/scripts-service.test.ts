import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { ScriptsService } from '../packages/data-center/src/host/application/scripts.ts'

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dc-scripts-'))
  let folder: string | undefined = root
  const service = new ScriptsService(() => folder)
  const cleanup = (): void => rmSync(root, { recursive: true, force: true })
  return { root, service, cleanup, setFolder: (next: string | undefined) => { folder = next } }
}

test('scripts: list shows folders first, then .sql files (any case), nested; hidden entries and other extensions are skipped', async () => {
  const { root, service, cleanup } = fixture()
  try {
    mkdirSync(join(root, 'reports'))
    mkdirSync(join(root, '.git'))
    writeFileSync(join(root, 'b.sql'), '-- b')
    writeFileSync(join(root, 'a.SQL'), '-- a')
    writeFileSync(join(root, 'notes.txt'), 'x')
    writeFileSync(join(root, 'reports', 'daily.sql'), 'SELECT 1')
    writeFileSync(join(root, '.git', 'hidden.sql'), 'x')
    const tree = await service.list()
    assert.equal(tree.folder, resolve(root))
    assert.deepEqual(tree.entries.map((node) => [node.kind, node.path]), [['folder', 'reports'], ['file', 'a.SQL'], ['file', 'b.sql']])
    assert.deepEqual(tree.entries[0]!.children?.map((node) => node.path), ['reports/daily.sql'])
  } finally { cleanup() }
})

test('scripts: without a configured folder the list is empty and reads/writes are refused with bad-request', async () => {
  const { service, setFolder } = fixture()
  setFolder(undefined)
  assert.deepEqual(await service.list(), { entries: [] })
  await assert.rejects(service.read('a.sql'), { code: 'database/bad-request' })
  await assert.rejects(service.write('a.sql', 'x'), { code: 'database/bad-request' })
})

test('scripts: resolve refuses every escape from the folder before touching the filesystem', () => {
  const { root, service, cleanup } = fixture()
  try {
    for (const path of ['../x.sql', '/x.sql', 'a/../x.sql', 'a/./x.sql', 'a//x.sql', 'C:/x.sql', 'a\\x.sql', 'x.sql:stream', 'x.txt', 'folder', '']) {
      assert.throws(() => service.resolve(path), { code: 'database/bad-request' }, JSON.stringify(path))
    }
    assert.equal(service.resolve('a/b.sql'), resolve(root, 'a', 'b.sql'))
  } finally { cleanup() }
})

test('scripts: write creates missing parent folders and read returns exactly what was written', async () => {
  const { service, cleanup } = fixture()
  try {
    const written = await service.write('reports/2026/daily.sql', 'SELECT 1;\n')
    assert.deepEqual(written, { path: 'reports/2026/daily.sql', name: 'daily.sql', content: 'SELECT 1;\n' })
    assert.deepEqual(await service.read('reports/2026/daily.sql'), written)
    const tree = await service.list()
    assert.equal(tree.entries[0]?.path, 'reports')
    assert.equal(tree.entries[0]?.children?.[0]?.path, 'reports/2026')
    assert.equal(tree.entries[0]?.children?.[0]?.children?.[0]?.path, 'reports/2026/daily.sql')
  } finally { cleanup() }
})

test('scripts: a missing file is not-found and a directory named like a script is bad-request', async () => {
  const { root, service, cleanup } = fixture()
  try {
    mkdirSync(join(root, 'dir.sql'))
    await assert.rejects(service.read('missing.sql'), { code: 'database/not-found' })
    await assert.rejects(service.read('dir.sql'), (error: unknown) => {
      const code = (error as { code?: string }).code
      return code === 'database/bad-request' || code === 'database/permission-denied'
    })
  } finally { cleanup() }
})

test('scripts: directories and files reached through a symbolic link or junction never escape the selected folder', async (t) => {
  const { root, service, cleanup } = fixture()
  const outside = mkdtempSync(join(tmpdir(), 'dc-scripts-outside-'))
  try {
    writeFileSync(join(outside, 'secret.sql'), 'outside secret', 'utf8')
    try {
      symlinkSync(outside, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if ((error as { code?: string }).code === 'EPERM' || (error as { code?: string }).code === 'EACCES') {
        t.skip('this environment cannot create directory links')
        return
      }
      throw error
    }
    assert.deepEqual((await service.list()).entries, [], 'the linked directory is absent from the tree')
    await assert.rejects(service.read('linked/secret.sql'), { code: 'database/bad-request' })
    await assert.rejects(service.write('linked/created.sql', 'overwritten'), { code: 'database/bad-request' })
    assert.equal(readFileSync(join(outside, 'secret.sql'), 'utf8'), 'outside secret')
    assert.equal(existsSync(join(outside, 'created.sql')), false)
  } finally {
    rmSync(outside, { recursive: true, force: true })
    cleanup()
  }
})
