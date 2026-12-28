/**
 * Generates market/index.json, a plugin-market format-1 index for the DSH Discover page, from the
 * workspace's installable bundles: dsh-data-center-all, dsh-data-center and every DriverPack.
 *
 * Titles and descriptions come from each package's locale `meta` (en / zh), icons are copied beside the
 * index under market/icons/, and the version list comes from the npm registry (`npm view <name> time`)
 * so the index only lists versions that are actually published; `--offline` lists the local versions
 * instead, for a preview before the first publish.
 *
 * The result is validated with the installed dsh's own validator, @deepseek-ai/dsh-plugin-market-index.
 * A Desktop installation lives inside app.asar, which plain Node cannot read; the script re-runs itself
 * through the DSH runtime (`DSH_NODE_EXECUTABLE` as Node) and skips validation when no installation is
 * locatable. See docs/development/publishing.md.
 */
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { discoverDriverDirs } from './packages.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const offline = process.argv.includes('--offline')
const outDir = join(root, 'market')
const outFile = join(outDir, 'index.json')
const core = JSON.parse(readFileSync(join(root, 'packages/data-center/package.json'), 'utf8'))
const repository = String(core.repository?.url ?? '').replace(/^git\+/, '').replace(/\.git$/, '')
const ownerRepo = /github\.com\/([^/]+\/[^/]+)/.exec(repository)?.[1]
if (ownerRepo === undefined) throw new Error('market-index: packages/data-center/package.json must declare a GitHub repository')
const indexUrl = `https://${ownerRepo.split('/')[0]}.github.io/${ownerRepo.split('/')[1]}/market/index.json`

/** Display titles for label ids; an undeclared id falls back to the id itself. */
const LABEL_TITLES = {
  'all-in-one': { en: 'All-in-one', zh: '全家桶' },
  core: { en: 'Core', zh: '核心' },
  mysql: { en: 'MySQL', zh: 'MySQL' },
  oceanbase: { en: 'OceanBase', zh: 'OceanBase' },
  postgres: { en: 'PostgreSQL', zh: 'PostgreSQL' },
  sqlite: { en: 'SQLite', zh: 'SQLite' },
  oracle: { en: 'Oracle', zh: 'Oracle' },
  jdbc: { en: 'JDBC', zh: 'JDBC' },
}
const driverLabel = (dir) => dir.slice('driver-'.length)
const entries = [
  { dir: 'packages/bundle-all', labels: ['all-in-one', ...discoverDriverDirs().map(driverLabel)] },
  { dir: 'packages/data-center', labels: ['core'] },
  ...discoverDriverDirs().map((dir) => ({ dir: `packages/${dir}`, labels: [driverLabel(dir)] })),
]

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))
const localeMeta = (dir, locale) => {
  const file = join(root, dir, 'locale', `${locale}.json`)
  return existsSync(file) ? readJson(file).meta ?? {} : {}
}
const iconFile = (name) => `icons/${name.replace(/^@/, '').replace('/', '--')}.svg`

/** Published versions of one package from the registry, newest first; `--offline` lists the local one. */
function publishedVersions(name, local) {
  if (offline) {
    console.warn(`market-index: --offline lists ${name}@${local.version} as if published now`)
    return [{ version: local.version, publishTimestamp: Math.floor(Date.now() / 1000) }]
  }
  const result = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['view', name, 'time', '--json'], {
    encoding: 'utf8', shell: process.platform === 'win32', cwd: root,
  })
  if (result.status !== 0) throw new Error(`market-index: npm view ${name} time failed: ${result.stderr.trim() || result.stdout.trim()}`)
  const time = JSON.parse(result.stdout)
  return Object.entries(time)
    .filter(([version]) => /^\d+\.\d+\.\d+$/.test(version))
    .map(([version, published]) => ({ version, publishTimestamp: Math.floor(Date.parse(published) / 1000) }))
    .sort((a, b) => b.publishTimestamp - a.publishTimestamp)
}

mkdirSync(join(outDir, 'icons'), { recursive: true })
const plugins = []
for (const { dir, labels } of entries) {
  const pkg = readJson(join(root, dir, 'package.json'))
  const en = localeMeta(dir, 'en')
  const zh = localeMeta(dir, 'zh')
  const icon = join(root, dir, 'icon.svg')
  if (existsSync(icon)) copyFileSync(icon, join(outDir, iconFile(pkg.name)))
  const versions = publishedVersions(pkg.name, pkg).map((version) => ({
    ...version,
    source: { type: 'npm' },
    ...(pkg.engines?.dsh === undefined ? {} : { engines: { dsh: pkg.engines.dsh } }),
  }))
  plugins.push({
    name: pkg.name,
    title: { en: en.title ?? pkg.name, zh: zh.title ?? en.title ?? pkg.name },
    description: { en: en.description ?? pkg.description, zh: zh.description ?? en.description ?? pkg.description },
    ...(existsSync(icon) ? { icon: iconFile(pkg.name) } : {}),
    author: ownerRepo.split('/')[0],
    homepage: pkg.homepage,
    repository: { url: repository, directory: dir },
    metadata: { category: 'database', keywords: pkg.keywords ?? [], labels },
    versions,
  })
  console.log(`market-index: ${pkg.name} ${versions.length} version(s)`)
}

const labelIds = [...new Set(entries.flatMap((entry) => entry.labels))]
const index = {
  format: 1,
  title: { en: 'dsh-data-center plugin index', zh: 'dsh-data-center 插件索引' },
  description: {
    en: 'Database workbench for DeepSeek Harness and its driver packs. Install dsh-data-center-all for everything in one go, or dsh-data-center with single driver packs.',
    zh: 'DeepSeek Harness 的数据库工作台与驱动包索引。一次装齐选 dsh-data-center-all；只要部分驱动时选 dsh-data-center 加单个驱动包。',
  },
  metadata: {
    categories: { database: { title: { en: 'Database', zh: '数据库' } } },
    labels: Object.fromEntries(labelIds.map((id) => [id, { title: LABEL_TITLES[id] ?? { en: id, zh: id } }])),
  },
  plugins,
}
writeFileSync(outFile, JSON.stringify(index, null, 2) + '\n')
console.log(`market-index: wrote ${outFile.replace(`${root}/`, '')} (${plugins.length} plugins)`)

// ---- validate with the installed dsh's validator ------------------------------------------------
const installDir = process.env.DSH_INSTALL_DIR
if (installDir !== undefined && existsSync(join(installDir, 'package.json'))) {
  const require = createRequire(join(installDir, 'package.json'))
  const validator = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-plugin-market-index')).href)
  try {
    validator.parseMarketIndex(JSON.parse(readFileSync(outFile, 'utf8')), indexUrl)
    console.log('market-index: valid against format 1 (@deepseek-ai/dsh-plugin-market-index)')
  } catch (error) {
    console.error(`market-index: invalid index at ${error.path}: ${error.reason ?? error.message}`)
    process.exit(1)
  }
} else {
  const electron = process.env.DSH_NODE_EXECUTABLE
  if (installDir !== undefined && electron !== undefined && process.versions.electron === undefined) {
    const result = spawnSync(electron, [fileURLToPath(import.meta.url), ...(offline ? ['--offline'] : [])], {
      stdio: 'inherit', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    })
    process.exit(result.status ?? 1)
  }
  console.log(`market-index: validation skipped (${installDir === undefined ? 'DSH_INSTALL_DIR is not set' : `dsh installation not readable at ${installDir}`})`)
}
