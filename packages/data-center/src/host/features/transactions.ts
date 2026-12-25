import type { FeatureModule } from './types.ts'
import { FEATURE_SLICES } from '../../shared/features.ts'
import * as schema from '../../shared/schemas/transaction.ts'

/** Managed transactions on a pinned session through the `transaction` facet. */
export const transactionModule: FeatureModule = {
  slice: 'transaction',
  features: [{ id: FEATURE_SLICES.transaction.managed, description: 'Managed transactions on a pinned session.', facet: 'transaction' }],
  routes: ['beginTransaction', 'savepointTransaction', 'rollbackToSavepoint', 'commitTransaction', 'rollbackTransaction', 'listTransactions', 'watchTransactions'],
  schema,
}
