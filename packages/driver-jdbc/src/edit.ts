/** Parameterised INSERT/UPDATE/DELETE builder for the data-edit facet: the SDK builder bound to the preset's dialect. */
import { buildBatchInsert, buildSimpleEdit, type DialectRuntime, type EditDialectHooks, type EditFacet } from '@dsh-data-center/driver-sdk/runtime'
import type { EditBuildRequest, EditPlan } from '@dsh-data-center/driver-sdk/wire'
import { buildBatchEditWith, buildEditWith, stringEscapesFromSqlMode } from '@dsh-data-center/database-kit/mysql-knowledge'
import type { JdbcPreset } from './presets.ts'

function hooksFor(dialect: DialectRuntime): EditDialectHooks {
  return {
    quoteIdentifier: (name) => dialect.quoteIdentifier(name),
    qualify: (ref) => dialect.qualify(ref),
    placeholder: (position) => dialect.placeholder(position),
    literal: (cell, column) => dialect.literal(cell, column),
    summarize: {
      insert: (target, columns) => `Insert 1 row into ${target.name} (${columns.length} columns)`,
      update: (target, columns) => `Update ${columns.length} columns of 1 row of ${target.name}`,
      delete: (target) => `Delete 1 row of ${target.name}`,
    },
  }
}

export function buildEditPlan(dialect: DialectRuntime, request: EditBuildRequest): EditPlan {
  return buildSimpleEdit(request, hooksFor(dialect))
}

export function buildBatchEditPlan(dialect: DialectRuntime, requests: readonly EditBuildRequest[]): EditPlan {
  return buildBatchInsert(requests, hooksFor(dialect))
}

export function createEditFacet(preset: JdbcPreset, dialect: DialectRuntime): EditFacet {
  return {
    async build(request: EditBuildRequest): Promise<EditPlan> { return buildEditPlan(dialect, request) },
    ...(preset.features.editBatch ? { buildBatch: async (requests: readonly EditBuildRequest[]): Promise<EditPlan> => buildBatchEditPlan(dialect, requests) } : {}),
  }
}

/**
 * MySQL-compatible JDBC editing uses the native MySQL builders: they wrap JSON key comparisons
 * with `CAST(? AS JSON)` and derive literal escaping from the session's live sql_mode, exactly as
 * native MySQL / OceanBase MySQL does. Generic JDBC hooks would silently drop both rules.
 */
export function createMysqlEditFacet(sqlMode: () => string, batch: boolean): EditFacet {
  const escapes = () => stringEscapesFromSqlMode(sqlMode())
  return {
    async build(request: EditBuildRequest): Promise<EditPlan> { return buildEditWith(escapes())(request) },
    ...(batch ? { buildBatch: async (requests: readonly EditBuildRequest[]): Promise<EditPlan> => buildBatchEditWith(escapes())(requests) } : {}),
  }
}
