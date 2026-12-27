/**
 * The PostgreSQL product knowledge a JDBC connection reuses (design: docs/JDBC驱动接入设计 §6.7,
 * §8.1): the catalog, planner and session-admin facets, the dialect, the lexical profile and the
 * error table — everything but the `pg` transport. The JDBC bundle imports this module and feeds
 * the facet factories a `QueryRunner` backed by its bridge's `query` frame, so a `jdbc:postgresql`
 * connection browses, explains and administers sessions exactly like the native pack.
 *
 * Nothing here imports `pg` (the type-parser hook lives in `pg-types.ts` for that reason).
 */
export { createCatalogFacet, type CatalogOptions } from './catalog.ts'
export { createPlannerFacet } from './planner.ts'
export { createSessionAdminFacet } from './admin.ts'
export { postgresDialect, createPostgresDialect, literal, quoteIdentifier, qualifyObject, placeholder, POSTGRES_TRIVIA } from './dialect.ts'
export { kindForSqlState, pgErrorDetails, makeDriverError, classifyFault } from './errors.ts'
export { postgresProduct } from './manifest.ts'
export type { QueryRunner } from './client.ts'
export type { PostgresQueryResult } from './client.ts'

import { postgresProduct } from './manifest.ts'

/** The lexical / classification profile every PostgreSQL connection shares (the native pack's). */
export const postgresAuthoring = postgresProduct.authoring
