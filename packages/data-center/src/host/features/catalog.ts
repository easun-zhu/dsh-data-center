import type { FeatureModule } from './types.ts'

/** Metadata browse, DDL, routines and name search through the single `catalog` facet. */
export const catalogModule: FeatureModule = {
  slice: 'catalog',
  features: [
    { id: 'catalog.browse', description: 'Namespaces, objects and descriptions.', facet: 'catalog' },
    { id: 'catalog.ddl', description: 'Original DDL text.', facet: 'catalog' },
    { id: 'catalog.routines', description: 'Routines and source text.', facet: 'catalog' },
    { id: 'catalog.search', description: 'Object-name search.', facet: 'catalog' },
  ],
}
