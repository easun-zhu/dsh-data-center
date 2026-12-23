import type { FeatureModule } from './types.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import * as schema from '../../shared/schemas/catalog.ts'

/** Metadata browse, DDL, routines and name search through the single `catalog` facet. */
export const catalogModule: FeatureModule = {
  slice: 'catalog',
  features: [
    { id: FEATURE_SLICES.catalog.browse, description: 'Namespaces, objects and descriptions.', facet: 'catalog' },
    { id: FEATURE_SLICES.catalog.ddl, description: 'Original DDL text.', facet: 'catalog' },
    { id: FEATURE_SLICES.catalog.routines, description: 'Routines and source text.', facet: 'catalog' },
    { id: FEATURE_SLICES.catalog.search, description: 'Object-name search.', facet: 'catalog' },
  ],
  routes: ['listNamespaces', 'listObjects', 'describeObject', 'getDdl', 'listRoutines', 'getRoutineSource', 'searchObjects'],
  schema,
}
