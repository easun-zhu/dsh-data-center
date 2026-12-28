# Database workbench (all drivers)

One install for the DeepSeek Harness database workbench. This bundle carries no code of its own: its `cordis.patch.yml` inserts the core row and every first-party DriverPack row, and its `package.json` declares each of those packages under `dependencies`, so DSH resolves every row from this bundle's own installation instead of searching the profile.

## What you get

| Row | Package | Products |
|---|---|---|
| `database` | `dsh-data-center` | The workbench: connection pane, SQL editor, result grid, object browser, transactions, export tasks, the AI DBA pane and its `db_*` tools |
| `dc-driver-mysql` | `@dsh-data-center/driver-mysql` | MySQL |
| `dc-driver-oceanbase` | `@dsh-data-center/driver-oceanbase` | OceanBase MySQL mode (OBServer / ODP) |
| `dc-driver-postgres` | `@dsh-data-center/driver-postgres` | PostgreSQL 12 and later |
| `dc-driver-sqlite` | `@dsh-data-center/driver-sqlite` | SQLite files and `:memory:`, through Node's built-in `node:sqlite` |
| `dc-driver-oracle` | `@dsh-data-center/driver-oracle` | Oracle 12c and later (Thin mode) |
| `dc-driver-jdbc` | `@dsh-data-center/driver-jdbc` | Any database with a JDBC driver: local JARs run in a Java sidecar |

## Use it

After the installation, restart DSH (or let the profile recompose) and open **数据库 / Database** in the left sidebar. Choose **新建 / New** to create a connection: the product list shows every installed driver and the form is rendered from that driver's manifest. JDBC needs Java 11 or later on this machine plus the vendor JARs you add in the 驱动 dialog; nothing is downloaded for you. The walkthrough with screenshots is the repository README of `dsh-data-center`.

## Limits

- Install either this bundle or `dsh-data-center` together with single `@dsh-data-center/driver-*` packs. Both at once does not start two cores (DSH mounts one entry per row id, and the layer installed last wins), but it lists every row under two bundles and needs every update twice.
- Every driver is installed even when you use one database. Install the separate packs for a smaller footprint.
- The pinned versions move together: this bundle supports the DSH versions its packs support (`engines.dsh >=0.4.0-rc.1`), and an update repins the core and the packs as one release.
