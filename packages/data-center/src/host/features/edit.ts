import type { FeatureModule } from './types.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import * as schema from '../../shared/schemas/edit.ts'

/** Parameterised insert/update/delete DML built by the driver through the `edit` facet. */
export const editModule: FeatureModule = {
  slice: 'edit',
  features: [{ id: FEATURE_SLICES.edit.run, description: 'Parameterised insert/update/delete built by the driver.', facet: 'edit' }],
  routes: ['previewEdit', 'previewEditBatch', 'applyEdit', 'resolveResultEdit'],
  schema,
}
