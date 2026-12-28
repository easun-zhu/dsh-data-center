/**
 * Build installable folder copies for the core bundle, every DriverPack (packages/driver-*) and the
 * all-in-one bundle (packages/bundle-all) that inserts them all. This never touches a DSH profile;
 * the output is only local packaging material.
 */
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { discoverDriverDirs } from './packages.mjs'

const packages = [
  { dir: 'packages/data-center', dest: 'stage/dsh-data-center' },
  ...discoverDriverDirs().map((dir) => ({ dir: `packages/${dir}`, dest: `stage/dsh-data-center-${dir}` })),
  { dir: 'packages/bundle-all', dest: 'stage/dsh-data-center-all' },
]
// The all-in-one declares the core and every DriverPack under `dependencies`; DSH resolves its rows
// from the bundle's own directory (app-boot "Bundle plugin rows"). A registry install gets those
// packages as siblings from pnpm; the staged copy reproduces that shape with junctions.
const ALL_IN_ONE = 'stage/dsh-data-center-all'

/** Write only when bytes changed: a running DSH may hold an unchanged sidecar JAR open on Windows. */
function syncFile(source, destination) {
  mkdirSync(join(destination, '..'), { recursive: true })
  if (existsSync(destination)) {
    const before = readFileSync(destination)
    const after = readFileSync(source)
    if (before.equals(after)) return false
  }
  copyFileSync(source, destination)
  return true
}

/** Mirror one build output tree in place, preserving identical files and removing files the build no longer emits. */
function syncTree(source, destination) {
  const info = statSync(source)
  if (!info.isDirectory()) return syncFile(source, destination)
  mkdirSync(destination, { recursive: true })
  const wanted = new Set(readdirSync(source))
  let changed = 0
  for (const name of wanted) changed += syncTree(join(source, name), join(destination, name))
  for (const name of readdirSync(destination)) {
    if (wanted.has(name)) continue
    rmSync(join(destination, name), { recursive: true, force: true })
    changed += 1
  }
  return changed
}

function writeIfChanged(path, content) {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return false
  writeFileSync(path, content)
  return true
}

for (const { dir, dest } of packages) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  mkdirSync(dest, { recursive: true })
  const staged = { ...pkg }
  if (staged.dependencies !== undefined) {
    staged.dependencies = { ...staged.dependencies }
    // SDK code is compiled into each Host bundle; the workspace link is build-time only.
    delete staged.dependencies['@dsh-data-center/driver-sdk']
    // First-party compatibility kernels are bundled into each DriverPack as well.
    delete staged.dependencies['@dsh-data-center/database-kit']
  }
  let changed = writeIfChanged(join(dest, 'package.json'), JSON.stringify(staged, null, 2) + '\n') ? 1 : 0
  // The root LICENSE is mirrored into every staged package (npm includes it in the tarball), and a
  // package README.md travels with it. The sweep below removes top-level entries the build no longer
  // emits, so it must keep the top-level segment of every `files` entry (docs/DETAIL.md keeps `docs`).
  const wanted = new Set(['package.json', 'LICENSE'])
  for (const item of pkg.files ?? []) wanted.add(item.split('/')[0])
  const readme = existsSync(join(dir, 'README.md'))
  if (readme) wanted.add('README.md')
  // The dependency junctions are recreated below; the sweep must not remove their directory.
  if (dest === ALL_IN_ONE) wanted.add('node_modules')
  let copied = 0
  changed += syncFile('LICENSE', join(dest, 'LICENSE')) ? 1 : 0
  if (readme) changed += syncFile(join(dir, 'README.md'), join(dest, 'README.md')) ? 1 : 0
  for (const item of pkg.files ?? []) {
    if (item === 'package.json') continue
    if (!existsSync(join(dir, item))) throw new Error(`${dir}: files entry missing: ${item} (run npm run build first)`)
    wanted.add(item)
    changed += syncTree(join(dir, item), join(dest, item))
    copied += 1
  }
  for (const name of readdirSync(dest)) {
    if (wanted.has(name)) continue
    rmSync(join(dest, name), { recursive: true, force: true })
    changed += 1
  }
  // The sweep must never remove something a `files` entry names; a nested entry lost here ships an
  // incomplete package (the core's docs/DETAIL.md once vanished this way).
  for (const item of pkg.files ?? []) {
    if (!existsSync(join(dest, item))) throw new Error(`${dest}: files entry missing after staging: ${item}`)
  }
  console.log(`stage: ${dest} (${copied} file entries, ${changed} updated)`)
}

const stagedName = new Map(packages
  .filter(({ dest }) => dest !== ALL_IN_ONE)
  .map(({ dest }) => [JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8')).name, dest]))
const allInOne = JSON.parse(readFileSync(join(ALL_IN_ONE, 'package.json'), 'utf8'))
mkdirSync(join(ALL_IN_ONE, 'node_modules'), { recursive: true })
for (const [name, range] of Object.entries(allInOne.dependencies)) {
  const target = stagedName.get(name)
  if (target === undefined) throw new Error(`${ALL_IN_ONE}: dependency ${name}@${range} has no staged package`)
  const link = join(ALL_IN_ONE, 'node_modules', name)
  if (existsSync(link)) {
    // Only ever remove the link itself; a real directory here is a mistake that must not be wiped.
    if (!lstatSync(link).isSymbolicLink()) throw new Error(`${link}: expected a junction, found a real directory`)
    unlinkSync(link)
  }
  mkdirSync(dirname(link), { recursive: true })
  symlinkSync(resolve(target), link, process.platform === 'win32' ? 'junction' : 'dir')
}
console.log(`stage: ${ALL_IN_ONE} linked ${Object.keys(allInOne.dependencies).length} dependencies to the staged packages`)
