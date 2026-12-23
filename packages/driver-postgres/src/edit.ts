/** Parameterised INSERT/UPDATE/DELETE: the SDK builder with this dialect's spelling and Chinese summaries. */
import { buildSimpleEdit, type DialectRuntime, type EditDialectHooks, type EditFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { EditBuildRequest, EditPlan } from '@dsh-data-center/driver-sdk/wire'
import { postgresComparable, postgresDialect as postgresDialectForEdit } from './dialect.ts'

const summaries: EditDialectHooks['summarize'] = {
  insert: (target, columns) => `插入 ${target.qualified}（${columns.length} 列）`,
  update: (target, columns) => `更新 ${target.qualified}（${columns.length} 列）`,
  delete: (target, key) => `删除 ${target.qualified}（键 ${key.length} 列）`,
}

export function buildEditPlan(request: EditBuildRequest, dialect: DialectRuntime): EditPlan {
  return buildSimpleEdit(request, {
    quoteIdentifier: (name) => dialect.quoteIdentifier(name),
    qualify: (ref) => dialect.qualify(ref),
    placeholder: (position) => dialect.placeholder(position),
    literal: (cell, column) => dialect.literal(cell, column),
    comparable: postgresComparable,
    summarize: summaries,
  })
}

export const postgresEditFacet: EditFacet = {
  build: async (request) => buildEditPlan(request, postgresDialectForEdit),
}
