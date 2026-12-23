import type { FeatureModule } from './types.ts'

/** Parameterised insert/update/delete DML built by the driver through the `edit` facet. */
export const editModule: FeatureModule = {
  slice: 'edit',
  features: [{ id: 'data.edit', description: 'Parameterised insert/update/delete built by the driver.', facet: 'edit' }],
}
