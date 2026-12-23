import type { FeatureModule } from './types.ts'

/** Managed transactions on a pinned session through the `transaction` facet. */
export const transactionModule: FeatureModule = {
  slice: 'transaction',
  features: [{ id: 'transaction.managed', description: 'Managed transactions on a pinned session.', facet: 'transaction' }],
}
