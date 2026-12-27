import type { PresetCapabilities } from './types.ts'

/**
 * The Standard-mode preset rows each switch owns. Every row of the Standard template that is not `persona`
 * belongs to exactly one group (`npm run check:preset-drift` proves it), so a switch off removes its rows and
 * nothing else; the DBA persona and the db_* tools are not rows and never change.
 */
export const PRESET_CAPABILITY_GROUPS = [
  { key: 'shell', rows: ['tool-bash', 'tool-pwsh'] },
  { key: 'files', rows: ['tool-fs', 'tool-fs-search'] },
  { key: 'skills', rows: ['skill-filesystem', 'tool-skill'] },
  { key: 'web', rows: ['tool-web'] },
  { key: 'subagents', rows: ['tool-subagent-control', 'tool-subagent', 'tool-subagent-fork'] },
  { key: 'planMode', rows: ['planning'] },
  { key: 'compaction', rows: ['compaction'] },
  { key: 'automation', rows: ['command-goal', 'tool-goal', 'tool-jobs', 'tool-schedule'] },
  { key: 'agentContext', rows: ['agent-instructions', 'time-context'] },
  { key: 'interaction', rows: ['progress-updates', 'tool-ask-user', 'tool-todo'] },
  { key: 'extras', rows: ['tool-cordis', 'present', 'tool-document', 'tool-plugin-manager', 'tool-plugin-market'] },
] as const satisfies readonly { readonly key: keyof PresetCapabilities; readonly rows: readonly string[] }[]

export const PRESET_CAPABILITY_KEYS: ReadonlyArray<keyof PresetCapabilities> = PRESET_CAPABILITY_GROUPS.map((group) => group.key)

/** Every group on: the workbench preset is Standard mode plus the database tools. */
export const PRESET_CAPABILITIES_DEFAULTS: PresetCapabilities = Object.freeze({
  shell: true, files: true, skills: true, web: true, subagents: true, planMode: true, compaction: true,
  automation: true, agentContext: true, interaction: true, extras: true,
})

/** The switch a Standard row belongs to, or undefined for a row that is always mounted. */
export function presetCapabilityOf(rowId: string): keyof PresetCapabilities | undefined {
  return PRESET_CAPABILITY_GROUPS.find((group) => (group.rows as readonly string[]).includes(rowId))?.key
}
