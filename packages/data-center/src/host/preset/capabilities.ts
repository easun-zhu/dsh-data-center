import { PRESET_CAPABILITY_GROUPS, presetCapabilityOf } from '../../shared/preset-capabilities.ts'
import type { PresetCapabilities } from '../../shared/types.ts'
import { DBA_PERSONA_ROW, DBA_PRESET } from './persona.ts'
import type { PresetDefinitionLike, PresetRow } from './rows.ts'
import { STANDARD_ROWS } from './standard-template.ts'

/** Standard's rows in template order, keeping every row whose switch is on; rows in no group always stay. */
export function standardRowsFor(capabilities: PresetCapabilities): PresetRow[] {
  return STANDARD_ROWS.filter((row) => {
    const key = presetCapabilityOf(row.id)
    return key === undefined || capabilities[key]
  })
}

/** The workbench preset for one saved switch set: the DBA persona, then the mounted Standard rows. */
export function buildPresetDefinition(capabilities: PresetCapabilities): PresetDefinitionLike {
  const off = PRESET_CAPABILITY_GROUPS.filter((group) => !capabilities[group.key]).map((group) => group.key)
  const standard = off.length === 0 ? 'Standard mode' : `Standard mode without ${off.join(', ')}`
  return {
    id: DBA_PRESET,
    name: 'Database workbench',
    description: `${standard}, plus the database workbench tools: db_inspect, db_read, db_explain, db_execute.`,
    order: 20,
    plugins: [DBA_PERSONA_ROW, ...standardRowsFor(capabilities)],
  }
}
