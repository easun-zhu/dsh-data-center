// Lists the DSH installation packages relevant to the S0 spikes (ASAR-aware: run via DSH's Electron).
const path = require('node:path')

console.log('DSH_INSTALL_DIR:', process.env.DSH_INSTALL_DIR)
console.log('DSH_PROFILE:', process.env.DSH_PROFILE, 'DSH_PROFILE_DIR:', process.env.DSH_PROFILE_DIR)
const anchor = process.env.DSH_INSTALL_DIR || require('node:path').dirname(require.resolve('@deepseek-ai/dsh-agent-preset/package.json'))
const cli = require(path.join(anchor, 'package.json'))
console.log('cli package:', cli.name, cli.version)
const nm = path.dirname(anchor)
const names = require('node:fs').readdirSync(nm).filter((n) => /typert|remote|gateway|storage|settings|preset|approval|commands|forge|layout|sidebar|shortcuts|conversation|slots|client-ui-entry|plugin-manager|user-approval|tool-registry|^dsh-tools$|client-ui-tool|session-controller|api-/i.test(n))
console.log(names.join('\n'))
