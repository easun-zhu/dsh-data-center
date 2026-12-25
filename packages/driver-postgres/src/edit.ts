/** Parameterised INSERT/UPDATE/DELETE: the SDK builder with this dialect's spelling and Chinese summaries. */
import { buildBatchInsert, buildSimpleEdit, type DialectRuntime, type EditDialectHooks, type EditFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { EditBuildRequest, EditPlan } from '@dsh-data-center/driver-sdk/wire'
import { postgresComparable, postgresDialect as postgresDialectForEdit } from './dialect.ts'

const summaries: EditDialectHooks['summarize'] = {
  insert: (target, columns) => `插入 ${target.qualified}（${columns.length} 列）`,
  update: (target, columns) => `更新 ${target.qualified}（${columns.length} 列）`,
  delete: (target, key) => `删除 ${target.qualified}（键 ${key.length} 列）`,
}

function hooksFor(dialect: DialectRuntime): EditDialectHooks {
  return {
    quoteIdentifier: (name) => dialect.quoteIdentifier(name),
    qualify: (ref) => dialect.qualify(ref),
    placeholder: (position) => dialect.placeholder(position),
    literal: (cell, column) => dialect.literal(cell, column),
    comparable: postgresComparable,
    summarize: summaries,
  }
}

export function buildEditPlan(request: EditBuildRequest, dialect: DialectRuntime): EditPlan {
  return buildSimpleEdit(request, hooksFor(dialect))
}

/** The batch form is one multi-row `INSERT … VALUES (…), (…)` with the same placeholder rules. */
export function buildEditBatch(requests: readonly EditBuildRequest[], dialect: DialectRuntime): EditPlan {
  return buildBatchInsert(requests, hooksFor(dialect))
}

export function createPostgresEditFacet(dialect: DialectRuntime): EditFacet {
  return {
    build: async (request) => buildEditPlan(request, dialect),
    buildBatch: async (requests) => buildEditBatch(requests, dialect),
  }
}

export const postgresEditFacet: EditFacet = createPostgresEditFacet(postgresDialectForEdit)
