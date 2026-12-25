/** Parameterised INSERT/UPDATE/DELETE builder for the data-edit facet: the SDK builder bound to a dialect. */
import { buildBatchInsert, buildSimpleEdit, type DialectRuntime, type EditDialectHooks, type EditFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { EditBuildRequest, EditPlan } from '@dsh-data-center/driver-sdk/wire'

function hooksFor(dialect: DialectRuntime): EditDialectHooks {
  return {
    quoteIdentifier: (name) => dialect.quoteIdentifier(name),
    qualify: (ref) => dialect.qualify(ref),
    placeholder: (position) => dialect.placeholder(position),
    literal: (cell, column) => dialect.literal(cell, column),
    summarize: {
      insert: (target, columns) => `向表 ${target.name} 插入 1 行（${columns.length} 列）`,
      update: (target, columns) => `更新表 ${target.name} 的 ${columns.length} 列（定位 1 行）`,
      delete: (target) => `删除表 ${target.name} 的 1 行`,
    },
  }
}

export function buildEditPlan(dialect: DialectRuntime, request: EditBuildRequest): EditPlan {
  return buildSimpleEdit(request, hooksFor(dialect))
}

export function buildBatchEditPlan(dialect: DialectRuntime, requests: readonly EditBuildRequest[]): EditPlan {
  return buildBatchInsert(requests, hooksFor(dialect))
}

export function createEditFacet(dialect: DialectRuntime): EditFacet {
  return {
    async build(request: EditBuildRequest): Promise<EditPlan> { return buildEditPlan(dialect, request) },
    async buildBatch(requests: readonly EditBuildRequest[]): Promise<EditPlan> { return buildBatchEditPlan(dialect, requests) },
  }
}
