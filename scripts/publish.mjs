/**
 * Publish the staged packages to npm in dependency order: core, every DriverPack, then the
 * all-in-one bundle whose `dependencies` pin the others. Each `npm publish` inherits this
 * terminal, so npm's browser 2FA flow works. A version that already exists on the registry is
 * skipped, which makes a failed run resumable by running the same command again.
 *
 *   npm run publish            stage, then publish
 *   npm run publish --dry-run  stage, then `npm publish --dry-run` each (no authentication)
 *
 * Always publishes from stage/, never from packages/: the staged manifests drop the build-time
 * SDK workspace dependency and carry LICENSE / README / DETAIL. See docs/development/publishing.md.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { discoverDriverDirs } from './packages.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dryRun = process.argv.includes('--dry-run') || /^(?:1|true)$/i.test(process.env.npm_config_dry_run ?? '')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'

/** Run npm with this terminal's stdio; `capture` returns the output instead. */
function run(args, { cwd = root, capture = false } = {}) {
  const result = spawnSync(npm, args, {
    cwd, encoding: capture ? 'utf8' : undefined, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    shell: process.platform === 'win32',
  })
  return capture ? { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' } : { status: result.status }
}

const stage = spawnSync(process.execPath, [join(root, 'scripts', 'stage.mjs')], { cwd: root, stdio: 'inherit' })
if (stage.status !== 0) {
  console.error('publish: staging failed (run npm run build first)')
  process.exit(stage.status ?? 1)
}

const order = [
  'stage/dsh-data-center',
  ...discoverDriverDirs().map((dir) => `stage/dsh-data-center-${dir}`),
  'stage/dsh-data-center-all',
]
let published = 0
for (const dir of order) {
  const cwd = join(root, dir)
  const { name, version } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'))
  const existing = run(['view', `${name}@${version}`, 'version', '--json'], { cwd, capture: true })
  if (existing.status === 0 && existing.stdout.trim().replace(/"/g, '') === version) {
    console.log(`publish: ${name}@${version} already on the registry, skipping`)
    continue
  }
  console.log(`publish: ${name}@${version} from ${dir}${dryRun ? ' (dry run)' : ''}`)
  const result = run(['publish', ...(dryRun ? ['--dry-run'] : [])], { cwd })
  if (result.status !== 0) {
    console.error(`publish: ${name}@${version} failed (exit ${result.status}). Fix the cause and run \`npm run publish\` again: published versions are skipped.`)
    process.exit(result.status ?? 1)
  }
  if (!dryRun) published += 1
}
console.log(dryRun
  ? `publish: dry run complete for ${order.length} packages`
  : `publish: ${published} package(s) published. Next: \`npm run market:index\`, commit market/index.json, push.`)
