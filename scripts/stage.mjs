/**
 * Build installable folder copies for the core bundle and every DriverPack (packages/driver-*).
 * This never touches a DSH profile; the output is only local packaging material.
 */
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { discoverDriverDirs } from './packages.mjs'

const packages = [
  { dir: 'packages/data-center', dest: 'stage/dsh-data-center' },
  ...discoverDriverDirs().map((dir) => ({ dir: `packages/${dir}`, dest: `stage/dsh-data-center-${dir}` })),
]

for (const { dir, dest } of packages) {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  const staged = { ...pkg }
  if (staged.dependencies !== undefined) {
    staged.dependencies = { ...staged.dependencies }
    // SDK code is compiled into each Host bundle; the workspace link is build-time only.
    delete staged.dependencies['@dsh-data-center/driver-sdk']
  }
  writeFileSync(join(dest, 'package.json'), JSON.stringify(staged, null, 2) + '\n')
  let copied = 0
  for (const item of pkg.files ?? []) {
    if (item === 'package.json') continue
    if (!existsSync(join(dir, item))) throw new Error(`${dir}: files entry missing: ${item} (run npm run build first)`)
    cpSync(join(dir, item), join(dest, item), { recursive: statSync(join(dir, item)).isDirectory() })
    copied += 1
  }
  console.log(`stage: ${dest} (${copied} file entries)`)
}
