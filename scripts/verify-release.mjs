/** Runs the complete release gate twice; a second clean pass catches leaks and timing flakes. */
import { spawnSync } from 'node:child_process'

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const commands = ['verify', 'check:docs', 'test:e2e:browser']

for (let round = 1; round <= 2; round += 1) {
  for (const command of commands) {
    console.log(`verify-release: round ${round}/2 — npm run ${command}`)
    const result = spawnSync(npm, ['run', command], { stdio: 'inherit', shell: process.platform === 'win32' })
    if (result.error !== undefined) {
      console.error(`verify-release: failed to start npm run ${command}: ${result.error.message}`)
      process.exit(1)
    }
    if (result.status !== 0) process.exit(result.status ?? 1)
  }
}
console.log('verify-release: two consecutive full passes completed')
