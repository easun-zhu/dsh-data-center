# @dsh-data-center/driver-sdk

Public SDK for `dsh-data-center` DriverPacks. The current Driver API is **apiVersion 2**; manifests
declaring any other version are rejected at registration.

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

## Driver API v2 at a glance

- `DriverManifest.apiVersion` is `2`.
- A `DriverSession` exposes feature facets through one explicit map, `session.facets`
  (`continuation`, `transaction`, `catalog`, `planner`, `sessions`, `edit`). An absent key means
  the facet is not implemented; there are no optional facet properties on the session itself.
- Product facts live in the manifest (`SqlAuthoringProfile`, fields, secret slots, declared
  features). Lexical scanning and statement splitting come from the SDK `./sql` entry point driven
  by those facts. Permission, risk and policy decisions stay in the Host core.
- Every feature id is registered with its definition in the Host core before a DriverPack may
  declare it; the contract-test kit checks manifest declaration, probe result and actual facet
  behaviour against each other.

## Trust model: DriverPacks are trusted in-process code

A DriverPack is **not** a security sandbox. The Host loads `contribution.load(productId)` inside
its own Node.js process, where driver code has the same filesystem, network and memory privileges
as the Host itself. Core's runtime boundary (`SessionRuntime`, per-call `SessionOperations`,
cancellation/deadline/destroy, capability gates, credential isolation in the driver-facing
contract) contains driver bugs and hung database calls and keeps secrets and policy out of the
types a driver sees, but it cannot stop a malicious driver. Only install DriverPacks whose code you
trust as much as the Host.
