/**
 * Build installable folder copies for the core bundle and every DriverPack (packages/driver-*).
 * This never touches a DSH profile; the output is only local packaging material.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { discoverDriverDirs } from './packages.mjs'

const packages = [
  { dir: 'packages/data-center', dest: 'stage/dsh-data-center' },
  ...discoverDriverDirs().map((dir) => ({ dir: `packages/${dir}`, dest: `stage/dsh-data-center-${dir}` })),
]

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
  }
  let changed = writeIfChanged(join(dest, 'package.json'), JSON.stringify(staged, null, 2) + '\n') ? 1 : 0
  const wanted = new Set(['package.json'])
  let copied = 0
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
  console.log(`stage: ${dest} (${copied} file entries, ${changed} updated)`)
}
