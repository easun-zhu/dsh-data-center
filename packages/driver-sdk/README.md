# @dsh-data-center/driver-sdk

Public SDK for `dsh-data-center` DriverPacks. The current Driver API is **apiVersion 3**; manifests
declaring any other version are rejected at registration. SQL authoring profiles use `version: 2`
(the shape introduced for API v3).

**Adding a new database?** Read the integration guide first (Chinese): [docs/DRIVER-PACK-GUIDE.md](./docs/DRIVER-PACK-GUIDE.md)
— package skeleton, every manifest field, the 13 feature ids, the session / facet contracts, the
error table, the contract-test kit and the build / install steps. A minimal compiling DriverPack lives in
[examples/minimal-driver.ts](./examples/minimal-driver.ts) (ships with the package; type-checked with the workspace).

## Entry points

| Subpath | Contents |
|---|---|
| `@dsh-data-center/driver-sdk/wire` | Serialisable wire contracts and their zod schemas, ids, cell values, manifest types |
| `@dsh-data-center/driver-sdk/cells` | Browser-safe canonical cell helpers (no zod, no Node) |
| `@dsh-data-center/driver-sdk/runtime` | `DriverContribution`, `ProductRuntime`, `DriverSession`/`DriverSessionFacets`, `FeatureRegistry`, error carrier and host-side driver helpers |
| `@dsh-data-center/driver-sdk/contract` | `runContractSuite` and per-shape validators used by DriverPack tests and core tests |
| `@dsh-data-center/driver-sdk/sql` | Product-neutral SQL lexical scanner and statement splitter driven by the manifest's `SqlAuthoringProfile` |

The published package contains `lib/*.js`, `lib/*.d.ts` and `lib/*.js.map` only. Every export
resolves inside `lib/`; consumers never need this repository's `src/` tree.

## Driver API v3 at a glance

- `DriverManifest.apiVersion` is `3`. `execute()` returns `{ results: ResultSet[], outParams? }`;
  `ResultSet` is discriminated by `kind: 'rows' | 'status'`, and `status` always carries
  `affectedRows`.
- A `DriverSession` exposes feature facets through one explicit map, `session.facets`
  (`continuation`, `transaction`, `catalog`, `planner`, `sessions`, `edit`). An absent key means
  the facet is not implemented; there are no optional facet properties on the session itself.
- `DriverSession.dialect` is session-bound (quoting, literal escaping, placeholders/pagination).
  `authoring` is required and carries the session's live lexical profile. `TransactionFacet.status()`
  is a discriminated union: `{ state: 'none' }`, `{ state: 'open', aborted, isolation?, readOnly? }`,
  or `{ state: 'ended', disposition: 'committed' | 'implicit-commit' | 'rolled-back' |
  'error-rollback' | 'unknown', reason? }`. `commit()` returns `{ commandTag: 'COMMIT' | 'ROLLBACK' }`.
- Canonical `CellValue`s include `int64`, `decimal`, finite `number` plus `float-special`,
  `temporal`, `json{raw}`, `bytes`, recursive `array` and `opaque`. `bytes.length` must equal the
  decoded base64 length. `RowsChunk.warnings` is required (use `[]`).
- Product facts live in the manifest (`SqlAuthoringProfile`, fields, secret slots, declared
  features). Static authoring facts are editor defaults; session-sensitive facts (for example
  MySQL `sql_mode` or PostgreSQL `standard_conforming_strings`) must be exposed through
  `session.authoring`; the Host re-splits the complete script with that live profile after acquiring
  the lease and refuses any boundary or risk change. Permission, risk and policy decisions stay in
  the Host core.
- Every feature id is registered with its definition in the Host core before a DriverPack may
  declare it. The contract-test kit checks schema validity, manifest/probe/facet agreement,
  `describe`, continuation/next, transaction status, savepoint, cancel, kill, planner analyze and
  warning samples. Set `strict: true` (and provide the documented samples) for release gating.
- Errors use the shared `DriverError` vocabulary (`data` included), SQLSTATE baseline,
  `retryableByKind`, optional details and feature id. `DriverFault` is the SDK carrier.
- `SidecarClient` owns JSON-lines framing, request ids, timeouts, cancellation and bounded buffers.
  Request payloads cannot set reserved `id` or `ok` fields; `start()` rejects a failed spawn.

## Trust model: DriverPacks are trusted in-process code

A DriverPack is **not** a security sandbox. The Host loads `contribution.load(productId)` inside
its own Node.js process, where driver code has the same filesystem, network and memory privileges
as the Host itself. Core's runtime boundary (`SessionRuntime`, per-call `SessionOperations`,
cancellation/deadline/destroy, capability gates, credential isolation in the driver-facing
contract) contains driver bugs and hung database calls and keeps secrets and policy out of the
types a driver sees, but it cannot stop a malicious driver. Only install DriverPacks whose code you
trust as much as the Host.
