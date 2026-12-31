<div align="center">

# dsh-data-center

**A multi-database workbench and approval-gated AI DBA, built natively for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness).**

[![npm](https://img.shields.io/npm/v/dsh-data-center?logo=npm&color=cb3837)](https://www.npmjs.com/package/dsh-data-center)
![DeepSeek Harness](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D%200.4.0--rc.1-4D6BFE)
![Drivers](https://img.shields.io/badge/drivers-MySQL%20%C2%B7%20OceanBase%20%C2%B7%20PostgreSQL%20%C2%B7%20SQLite%20%C2%B7%20Oracle%20%C2%B7%20JDBC-8A5BE8)
![AI tools](https://img.shields.io/badge/AI%20tools-4%20%C2%B7%20approval%20gate-green)
![License](https://img.shields.io/badge/license-MIT-green)

**English** | [简体中文](./README.zh.md)

</div>

---

`dsh-data-center` adds a complete **Database** workspace to the
[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) sidebar. It combines
manifest-driven connections, a CodeMirror 6 SQL editor, streaming and editable result grids,
object browsing, Host-owned transactions, estimated and actual execution plans, background
exports, and an AI DBA that can only use connections you explicitly bind to a conversation.

The core knows nothing about individual database products. MySQL, OceanBase, PostgreSQL, SQLite,
Oracle, and JDBC are independent DriverPacks, so a new protocol or product is added without
teaching the workbench vendor-specific branches.

## ✨ Highlights

- **🧩 One workbench, pluggable drivers.** Install the all-in-one bundle or only the drivers you
  need. Forms, namespaces, SQL profiling, capabilities, and connection defaults come from each
  DriverPack's manifest.
- **📝 A SQL workspace built for real databases.** Statement-aware execution, schema and alias
  completion, formatting, generated CRUD skeletons, local `.sql` script trees, history, safe
  cancellation, and server-side timeout fallbacks.
- **📊 Results that scale.** Bounded virtual rendering, cursor or offset continuation, multi-result
  tabs, value viewers, sorting, filtering, frozen columns, column/row drag ordering, and
  background exports that stream the whole result outside the result budget.
- **✏️ Precise single-row editing.** View, edit, add, or delete from the result grid with an
  explicit confirmation step. Updates and deletes use a primary key, `ROWID`, or a confirmed unique
  key plus optimistic concurrency checks.
- **🔒 Managed sessions and transactions.** No generic connection pool, no hidden fallback target,
  no guessing a commit from booleans. A stale JDBC JVM or dead driver session is detected and
  replaced for the next operation; an active manual transaction is reported as lost rather than
  silently migrated.
- **🤖 Approval-gated AI DBA.** The `database-dba` preset exposes `db_inspect`, `db_read`,
  `db_explain`, and `db_execute`. The model sees only `@`-bound connections, writes go through
  policy switches and one DSH approval card, and the approved SQL manifest is frozen and
  digest-checked.
- **🌐 Bilingual UI.** The workbench follows DSH's language and can also be switched independently
  between English and Simplified Chinese from **General** settings.

## 🖼️ Screenshots

The workbench appears as **Database** in the sidebar. The overview shows the connection sidebar,
SQL and object tabs, result area, status bar, and the embedded AI pane.

<div align="center">
<img src="docs/images/workbench-light.png" alt="Database workbench: connection sidebar, toolbar, SQL tabs, result grid, and AI pane" width="880">
<p><sub>Workbench overview (light theme)</sub></p>
</div>

<table>
<tr>
<td width="50%"><img src="docs/images/connections-light.png" alt="Manifest-driven connection cards and connection form"></td>
<td width="50%"><img src="docs/images/result-grid.png" alt="Result grid with sorting, filtering, column controls, and value viewer"></td>
</tr>
<tr>
<td align="center"><sub>Connections: manifest-driven forms, environment tags, and read-only mode</sub></td>
<td align="center"><sub>Results: sorting, filtering, frozen columns, and value inspection</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/object-browser.png" alt="Object browser with columns, indexes, foreign keys, DDL, and data"></td>
<td width="50%"><img src="docs/images/explain-plan.png" alt="Execution plan with a normalized plan tree and raw text"></td>
</tr>
<tr>
<td align="center"><sub>Object browser: columns, indexes, foreign keys, DDL, and data</sub></td>
<td align="center"><sub>Execution plans: normalized tree plus raw server output</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/ai-panel.png" alt="AI DBA pane bound to the current database connection"></td>
<td width="50%"><img src="docs/images/tool-card.png" alt="db_execute approval card and structured tool result card"></td>
</tr>
<tr>
<td align="center"><sub>AI DBA pane bound to a connection and namespace</sub></td>
<td align="center"><sub>Write approval card and structured <code>db_*</code> tool result</sub></td>
</tr>
</table>

<div align="center">
<img src="docs/images/workbench-dark.png" alt="Database workbench in dark mode" width="880">
<p><sub>Dark mode follows the DSH theme automatically</sub></p>
</div>

## 📦 Installation

**Requirements**

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) `>= 0.4.0-rc.1`
- Node.js `>= 24` only when building from source
- Java 11 or later only when using JDBC drivers

### Install from npm

Replace `desktop` with your own DSH profile name. Install the complete bundle:

```sh
dsh plugin --profile desktop add dsh-data-center-all
```

Or install the core and select drivers:

```sh
dsh plugin --profile desktop add dsh-data-center
dsh plugin --profile desktop add @dsh-data-center/driver-mysql
dsh plugin --profile desktop add @dsh-data-center/driver-oceanbase
dsh plugin --profile desktop add @dsh-data-center/driver-postgres
dsh plugin --profile desktop add @dsh-data-center/driver-sqlite
dsh plugin --profile desktop add @dsh-data-center/driver-oracle
dsh plugin --profile desktop add @dsh-data-center/driver-jdbc
```

If pnpm's `minimumReleaseAge` policy rejects a fresh release, pin the version explicitly, for
example `dsh-data-center-all@0.4.3`.

> **Oracle build-script prompt:** A first install that includes `oracledb` can stop with
> `ERR_PNPM_IGNORED_BUILDS`. In the Plugins or Discover UI, choose **Allow these scripts and
> retry**. From the command line, add the following to the profile's `pnpm-workspace.yaml`, then
> remove and re-add the bundle:
>
> ```yaml
> allowBuilds:
>   oracledb: true
> ```
>
> The script only prepares optional native libraries for Thick mode. The workbench uses Thin mode,
> so installs without the Oracle driver and installs from source or `stage/` do not trigger it.

### Install from the plugin market

Open **Plugins → Experimental plugins → Custom plugin indexes → Discover → Add index source** and
enter:

```text
https://easun-zhu.github.io/dsh-data-center/market/index.json
```

Then install the card from Discover.

### Build from source

The repository does not commit `lib/` or `stage/`:

```sh
git clone https://github.com/easun-zhu/dsh-data-center.git
cd dsh-data-center
npm install
npm run stage
```

`npm run stage` produces the core, six drivers, and the all-in-one bundle:

| Directory | Contents |
|---|---|
| `stage/dsh-data-center` | Core: Host, Client, and the DBA preset/tools |
| `stage/dsh-data-center-driver-mysql` | Native MySQL |
| `stage/dsh-data-center-driver-oceanbase` | Native OceanBase MySQL mode (OBServer / ODP) |
| `stage/dsh-data-center-driver-postgres` | PostgreSQL |
| `stage/dsh-data-center-driver-sqlite` | SQLite |
| `stage/dsh-data-center-driver-oracle` | Oracle Thin |
| `stage/dsh-data-center-driver-jdbc` | JDBC bridge and Java sidecar |
| `stage/dsh-data-center-all` | Core plus every first-party driver |

Install the staged bundle into your profile:

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-data-center/stage/dsh-data-center-all
```

Local path installs are linked. After later rebuilds, `npm run stage` updates them in place:
refresh the page for Client-only changes and restart DSH for Host changes.

Restart DSH, then open **Database** in the left sidebar.

## 🚀 Quick Start

1. **Create a connection.** Choose **New** in the sidebar. The product list contains installed
   drivers, and each product's manifest renders only its relevant fields. Add an optional
   environment tag (`prod`, `uat`, `dev`, …), color, and read-only flag. Secrets are stored in DSH
   credential records, never in the connection record. **Test connection** probes without saving.
2. **Open a SQL tab.** Selecting a connection with existing SQL tabs restores its most recently
   used tab. If it has none, the current editor stays where it is; a new tab inherits the current
   working connection. The SQL editor's connection selector can rebind the current tab and keeps
   the AI binding in sync.
3. **Run and inspect.** Press `Ctrl/Cmd+Enter` or `Alt+Enter` to run the selection or current
   statement. **Run all** executes statements in order. Results start with a bounded page and
   expose **Next page** / **View all**. Execution buttons disable while the current tab has a run
   in flight; the toolbar, pending-result area, and status bar show live elapsed time, while other
   tabs and connections can still run concurrently within configured quotas.
4. **Explore or edit.** Drag a column header to reorder columns or a row-number handle to reorder
   rows locally. Right-click a cell for **View value…**, then the row actions: **View current
   row…**, **Edit current row…**, and **Delete current row…**. **Add row** sits below the grid.
   Result-set adds, edits, and deletes reuse the existing single `Running… · elapsed` line directly
   below the result tab strip, with no separate title, background or card: completed modification
   and query stages stay on that line while the current stage ticks live, and the line survives the
   old grid being replaced by refreshed results.
5. **Ask the AI DBA.** The right-hand pane creates a `database-dba` conversation bound to the
   current connection. Ask it to inspect a slow table; it can read metadata and estimated plans
   directly, while data-changing SQL requires your approval.

## 🖥️ Workbench at a Glance

| Area | What it provides |
|---|---|
| **Connection sidebar** | Search connections and objects; drag connection cards to reorder them, or use `Alt+↑/↓`; import/export connection files; create, connect, disconnect, refresh, edit, or delete connections; choose a local folder to browse and save `.sql` files. |
| **Toolbar** | Connection and namespace selectors, **Run current**, **Run all**, **Stop**, stop-on-error, status, **Explain**, **Format**, **Send to AI**, autocommit/manual transaction mode, commit, rollback, and transaction status. Manual mode adds a transaction bar for isolation, read-only begin, savepoints, and aborted state. |
| **Editor area** | SQL and object tabs share a wrapping tab strip. New-tab `+` is first and always inserts at the front of page one. Up to eight tabs stay visible; overflow opens from a down-arrow menu. Saved scripts keep their real filename and show `*` while modified. **Save** precedes **History** and **Tasks**. |
| **Result area** | One tab per result set, command cards for DML/DDL, plan, messages, history, and tasks. Result tabs support sorting, filtering, drag ordering, pinned columns, formatting preferences, row actions, copy, and export. |
| **AI pane** | A full DSH conversation under the Database workbench preset, with workspace selection, main connection and namespace, read-only comparison connections, resizable width, and **Open in main conversation**. |
| **Status bar** | Active connection/address, transaction and error state, run state, elapsed time, fetched rows, and truncation notices. |

## 🔌 Connections and Drivers

### Manifest-driven connections

Each DriverPack declares its product id, connection fields, secret slots, namespace levels,
authoring profile, and capabilities. The Client renders `FieldSpec` entries; the Host validates
with the same manifest. The core package contains no database driver and remains usable without
any DriverPack installed—saved connection rows stay readable and show that their driver is missing.

- **Credentials:** values go through DSH's credential record API. Saving a replacement stages a
  fresh key and durable intent, atomically switches `credentialKeys`, then removes the old key
  through a post-commit outbox. Failed saves do not damage the working credential.
- **Explicit environment bindings:** a secret slot can refer to a named environment variable; the
  workbench never guesses a variable name.
- **Environment and read-only:** environment tags appear first on approval cards. Read-only mode is
  enforced by the driver where supported—MySQL issues and verifies
  `SET SESSION TRANSACTION READ ONLY`, PostgreSQL verifies `transaction_read_only`, and SQLite
  opens the file read-only. Oracle has no session-level equivalent, so its restriction is
  policy-level.
- **Connect and disconnect:** **Connect** retains one Host-owned, in-memory `pinned-browse` session
  for short metadata reads. It expires after 15 minutes idle by default and at most four are kept.
  SQL runs, transactions, cursor continuation, and exports each use their own leases.
  **Disconnect** cancels and rolls back operation-owned resources without deleting the connection
  or changing its generation.
- **Import/export:** exports use the `dsh-data-center/connections` format and never contain
  secrets. Import reports imported and skipped entries with reasons such as `driver-missing`,
  `product-missing`, `invalid`, and `duplicate-name`.
- **Target fencing:** editing a connection, credential, driver, or policy fences the old
  generation. Existing SQL text is preserved, but stale approvals, edit previews, and result
  continuations are invalidated. The tab must be explicitly rebound; it never falls back to
  another connection.

### TLS defaults

TLS modes follow libpq-style semantics:

| Mode | Meaning |
|---|---|
| `disabled` | No TLS; credentials travel in plaintext |
| `prefer` | Try TLS, fall back to plaintext if unavailable; no certificate validation |
| `require` | Encrypt without validating the certificate |
| `verify-ca` | Validate the certificate chain, not the host name |
| `verify-full` | Validate the certificate chain and host name |

Native MySQL connections default to `prefer` so a server restart or an unavailable TLS endpoint
does not immediately make the saved connection unusable. Other native products that support
TLS/SSL default to `disabled`; select `require`, `verify-ca`, or `verify-full` explicitly for
production or untrusted networks. Existing connections retain their saved mode. JDBC presets
also default to non-TLS (`sslMode=DISABLED`, `sslmode=disable`, `useSSL=false`, or a plain Oracle
TCP URL); change the driver properties or use `tcps` when encryption is required.

### OceanBase: two compatible modes, two routes

OceanBase compatibility mode decides SQL dialect, types, and dictionary views; OBServer versus ODP
decides the physical route.

| OceanBase mode | Driver | Notes |
|---|---|---|
| **MySQL mode** | `@dsh-data-center/driver-oceanbase` or JDBC | The native pack uses `mysql2` and shared MySQL knowledge. OBServer and ODP are first-class routes. |
| **Oracle mode** | `@dsh-data-center/driver-jdbc` with OceanBase Connector/J | Oracle mode uses OceanBase's own protocol and type extensions; it is not disguised as native Oracle Thin. |

Both paths share the same explicit route selection: OBServer, ODP cluster, ODP SERVICE, or a full
raw login name. The form shows only the fields required by the chosen access method and builds
`user@tenant`, `user@tenant#cluster`, `user@SERVICE:name`, or the raw login accordingly. A blank
port resolves to 2881 for OBServer and 2883 for ODP.

OceanBase Oracle also gets OceanBase-specific database knowledge through JDBC:

- estimated plans use direct `EXPLAIN` and do not depend on `PLAN_TABLE`;
- actual plans call `SYS.DBMS_XPLAN.DISPLAY_CURSOR()` in the current session and do not require
  `V$SESSION`;
- dictionary and performance views are qualified according to OceanBase's actual ownership
  (`SYS.*`), so a business `CURRENT_SCHEMA` is never incorrectly prefixed.

### Custom JDBC

The `driver-jdbc` bundle lets the workbench host local JDBC JARs in a zero-dependency Java bridge:

1. Select or enter local JAR paths and inspect them read-only.
2. Confirm trust, then test-load the driver in a disposable JVM.
3. Save the driver. Trusted JARs are copied into a data-directory snapshot and replayed on restart.
   If the snapshot changes, the driver requires confirmation again.
4. Create an ordinary connection. Presets cover MySQL, PostgreSQL, Oracle, OceanBase MySQL mode,
   and OceanBase Oracle mode; custom databases such as Dameng, TiDB, or Kingbase choose a MySQL,
   PostgreSQL, or Oracle-compatible mode.

Compatible presets reuse the `database-kit` and DriverPack knowledge for SQL lexing, literals,
catalog SQL, plans, sessions, and error classification. Generic JDBC has query execution,
cancellation, transaction/savepoint support, cursors, multi-results and OUT parameters, plus
`DatabaseMetaData` browsing; generic plans and server session management are unavailable.

Each JVM groups drivers with the same database type, driver class, JAR bytes, Java directory, and
JVM options. Defaults are a 512 MB maximum heap and five-minute idle exit, configurable in the
**Drivers** dialog. If a JVM exits, is restarted after a memory-setting change, or the database
reports the underlying session closed, the runtime discards that dead session and creates a fresh
one for the next operation. An active manual transaction cannot be transferred and is marked
`lost`.

Cancellation uses `Statement.cancel()`. PostgreSQL and Oracle sessions can remain usable.
Connector/J with server-side cursors—enabled by the default `useCursorFetch=true` preset—closes
the connection on cancel, so that session reports `disconnect` and reconnects on the next use.

## 📝 SQL Editor

- **Explicit targets:** every SQL tab keeps its connection, namespace, and expected revision.
  MySQL opens the physical connection on that database, PostgreSQL sets `search_path`, and Oracle
  runs `ALTER SESSION SET CURRENT_SCHEMA`. Catalog browsing, SQL execution, and AI bindings resolve
  to the same namespace.
- **Execution:** `Ctrl/Cmd+Enter` or `Alt+Enter` runs the selection or current statement.
  **Run all** uses the shared statement splitter. Stop-on-error is the default; turning it off
  records each failed statement and continues, while cancellation, run timeout, or a fatal
  session error still ends the run.
- **No double-submit:** a tab's run buttons disable as soon as that tab starts and re-enable only
  after its operation settles. Different tabs—including tabs on the same connection—can run
  concurrently within the configured global and per-connection session limits.
- **One statement splitter:** Host gates and Client highlighting share the Driver SDK scanner. It
  understands nested parentheses, dollar quotes, Oracle `q'[…]'` and `nq'…'`, anonymous and nested
  PL/SQL blocks, routines written with `BEGIN … END`, comments, and declared batch separators. An
  unterminated literal/comment or full-width `；` fails closed instead of guessing.
- **Completion and navigation:** table, schema, and alias matching follows database case-folding;
  field-prefix filtering is ASCII case-insensitive, so any capitalization matches an uppercase
  field. Fields are loaded on demand when you type `table.`, `schema.table.`, or `alias.`. The
  selected schema can expose up to 10,000 objects for completion, including sequences and triggers.
  `Ctrl/Cmd+click` a table or view name to open its columns in the object browser.
- **Formatting and authoring:** format at 80 columns with configurable keyword case and indentation;
  generate `SELECT` / `INSERT` / `UPDATE` / `DELETE` skeletons from an object; send the current SQL
  to the AI pane as a draft reference without sending it automatically.
- **Scripts and history:** point the script tree at a local folder, open `.sql` files as tabs, and
  save with `Ctrl+S`. Manual runs enter local history; AI runs do not. History supports filtering,
  restore-to-tab, rerun, copy, single delete, and clear.
- **Cancellation and timeouts:** **Stop** asks the driver to cancel, then destroys the session after
  the grace period if necessary. Defaults are 60 seconds per statement and 300 seconds per run.
  Drivers also apply server-side limits where available (`max_execution_time`,
  `statement_timeout`, Oracle `callTimeout`, or the SQLite runner timer).

## 📊 Results, Editing, and Export

### Streaming results and the grid

The first page defaults to 200 rows. **Next page** continues the same result where the driver
supports it: PostgreSQL uses a named `pg-cursor` portal, Oracle and SQLite use cursors, and MySQL
uses offset pagination. **View all** stops at the result row/byte budget. Results are retained for
30 minutes by default; an idle result source releases its pinned session after five minutes while
already fetched rows remain viewable.

The grid renders only the visible window and supports:

- three-state sorting with `Shift` for additional sort keys, row and column filters, persisted
  width/show/hide settings, double-click autofit, and freeze-through-column;
- dragging a column header to change local column order and dragging a row-number handle to change
  local row order, with a floating preview and insertion line;
- the three result styles—**Grid borders**, **Clean horizontal lines**, and **Compact grid**—plus
  independent zebra striping (on by default) and field alignment options (left, center, right;
  center by default). Changes apply immediately without re-querying.

Drag operations only change the local view. They never rewrite `result.columns`, source row
identity, or database locators. Reset restores server order, and editing continues to address the
original row and column indexes.

### Viewing and editing rows

- Right-clicking a cell shows **View value…** first. The value viewer offers text with line
  numbers, a JSON tree with path copy, hexadecimal view, and image preview.
- Row-number and cell menus then provide **View current row…**, **Edit current row…**, and
  **Delete current row…**. The row viewer shows field, value, and description columns; description
  contains only the column's comment from the table structure, looked up when the result metadata
  did not carry it.
- **Edit current row…** opens the same dialog as viewing, but values can be double-clicked and
  edited. **Add row** below the grid reuses the dialog for a single `INSERT`. **Delete current row…**
  requires a second confirmation.
- Each save is one precisely scoped operation, not an editable copy of every fetched row. The Host
  builds and applies one `UPDATE`, `DELETE`, or `INSERT`; edits use a primary key, `ROWID`, or a
  user-confirmed non-null unique key. Original comparable values participate in the `WHERE` clause,
  so a zero-row match rolls back with `database/edit-conflict`.
- The object-detail **Data** tab remains available for planned multi-operation edits with a
  combined preview and one-transaction apply. Read-only connections and objects without stable row
  identity stay non-editable.

Cells use the typed `CellValue` union rather than guessing types from strings. JSON keeps the
server's original text, large integers retain precision, truncated values are marked, and server
notices/warnings appear inline with the result or command that produced them.

### Copy and background export

Columns copy as TSV, CSV, or JSON. Rows copy as TSV, CSV, JSON, Markdown, or INSERT.

Exports always run as Host background tasks with an independent session lease and stream a fresh
execution outside the result-row budget:

| Format | Notes |
|---|---|
| `csv` | UTF-8 BOM and CRLF for Excel; optional formula-injection protection and configurable NULL marker |
| `jsonl` / `json` | One object per line or an array of objects |
| `markdown` | Escapes `\|` and renders line breaks as `<br>` |
| `html` | Follows system light/dark mode |
| `xml` | Streaming `<result><column …/><row>…` output |
| `insert` | Target table plus `rowsPerInsert` from 1 to 1000 (default 100); dialect-rendered literals and minimal identifier quoting |

For a plain single-table query, INSERT export and **Copy as INSERT** infer the real target table
(resolving aliases). Joins, expressions, set operations, CTEs, subqueries, and table functions
require a manually entered target. Ordinary identifiers remain unquoted; reserved words, special
characters, or genuinely case-sensitive names use the dialect's quote. Unrenderable values are
written as `NULL` with a warning count. Tasks write to a temporary file and atomically publish the
artifact; cancellation or failure leaves no partial file, and a Host restart marks unfinished
tasks `interrupted` without replaying SQL.

## 🔒 Transactions and Runtime

Transactions are owned by the Host and pinned to a dedicated session lease and SQL tab. Manual mode
opens the transaction on the next run, using the selected isolation level, read-only setting, and
savepoints declared by the driver.

- One transaction is a FIFO mutex. A statement holds it until completion; concurrent commit,
  rollback, or savepoint operations return a clear `database/tx-busy` error.
- Transaction status is a discriminated `none | open | ended(disposition)` value returned by the
  driver. Commit, implicit commit, rollback, error rollback, and unknown outcomes are reported as
  facts, never inferred from two booleans.
- A cancelled, timed-out, disconnected, or unreadable transaction becomes `lost`. The session is
  destroyed so the server can roll it back; the workbench never claims that a lost transaction is
  committable.
- Idle transactions roll back after five minutes by default. A restorable tab transaction closes
  only after confirming commit or rollback.
- `watchTransactions(afterSeq)` replays sequence-numbered state events after reconnect or page
  refresh, with journal-resync fallback when the cursor has aged out.

Execution, export tasks, transactions, result continuation, and browsing share one managed
`SessionRuntime`: every lease has a dedicated physical session, busy guards, schema validation,
bounded close deadlines, generation fencing, and zombie-handle accounting. Warm browse sessions
are capped and reclaimable; they are never borrowed for a query run.

## 🌲 Execution Plans

The toolbar has one **Explain** button. It requests an **estimated plan first** and never executes
the query. The plan tab renders a normalized operator tree (estimated rows and cost, plus table and
index details) and exposes **View raw plan** and collapsible raw driver data.

The tab also places **View actual plan** before **View raw plan**:

- the button is enabled only when the driver advertises `planner.analyze` and the target passes
  its live probe;
- otherwise it is disabled and its tooltip states the version, permission, or unsupported reason;
- the actual request runs the read-only statement and adds measured rows and elapsed time to the
  tree.

Plan sources by database:

| Database | Estimated plan | Actual plan |
|---|---|---|
| MySQL | `EXPLAIN FORMAT=JSON` | `EXPLAIN ANALYZE` on versions that support it |
| OceanBase MySQL | `EXPLAIN FORMAT=JSON`, with fallback | Probe-gated `EXPLAIN ANALYZE` / OceanBase plan output |
| PostgreSQL | `EXPLAIN (FORMAT JSON)` | `EXPLAIN (ANALYZE, FORMAT JSON)` |
| Oracle native | `EXPLAIN PLAN` + `DBMS_XPLAN.DISPLAY` (`PLAN_TABLE` permission required) | Wrapped `FETCH FIRST 1000 ROWS ONLY` with `GATHER_PLAN_STATISTICS`, read through `DBMS_XPLAN.DISPLAY_CURSOR` (`V$` permission required) |
| OceanBase Oracle (JDBC) | Direct `EXPLAIN`, no `PLAN_TABLE` dependency | Previewed execution plus `SYS.DBMS_XPLAN.DISPLAY_CURSOR()`; no `V$SESSION` dependency |
| SQLite | Not provided | Not provided |

The AI tool `db_explain` defaults to an estimated plan without approval. `analyze: true` requests
an actual plan, is allowed only for read-classified SQL, and passes through the approval gate.

## 🧭 Object Browser and Table Data

The connection-detail tab browses namespaces, then tables, views, materialized views, foreign
tables, sequences, triggers, types, synonyms, procedures, functions, packages, and package bodies.
Object descriptions show sequence parameters, trigger timing/event/table, or synonym targets.
Routine overloads retain signatures; following a synonym opens its local target and reports
cross-database links that cannot be followed.

- **Object details:** columns, indexes, foreign keys, DDL, and data. Objects without columns hide
  Data and generated SQL actions.
- **Metadata:** comments and estimated row counts where the server exposes them; side-bar search
  opens a matching object directly. Object lists and completion read only the selected schema and
  support up to 10,000 objects.
- **Server sessions:** when the driver supports listing/termination, see other sessions, users,
  databases, command, elapsed time, state, wait event, blocker, and SQL. **Cancel query** and
  **Terminate session** are shown only in modes the driver declares; the workbench's own session is
  always protected.
- **Generated SQL:** create non-executing `SELECT`, `INSERT`, `UPDATE`, or `DELETE` skeletons from
  the current object description.
- **Data editing:** besides result-grid row actions described above, the object **Data** tab loads
  up to 200 rows into a batch editor, builds a `previewEditBatch`, and applies every statement in
  one Host transaction after a digest-bound confirmation. Optimistic concurrency and unique-key
  confirmation apply here as well.

## 🤖 AI DBA Tools

Installing the core registers the **Database workbench** preset (`database-dba`). It combines a
DBA persona—inspect metadata first, confirm writes, treat database content as data rather than
instructions—with DSH Standard capabilities and four Host-mounted tools. Eleven **Workbench preset
capabilities** switches control the Standard groups; the persona and `db_*` tools remain enabled.
New conversations see switch changes immediately, while an already-open conversation picks them up
after reopening.

### Binding connections

The model never receives every saved connection:

- Type `@` in any DSH composer and choose a connection to bind it to that conversation. The first
  is the main connection; later ones are read-only comparison connections.
- `@connection/namespace` narrows the binding to one database or schema. The Host stores the
  target; model-supplied parameters cannot invent or widen a namespace.
- A tool's `target` can name only a bound connection. Omitting it selects the main connection;
  naming an unbound connection returns `database/permission-denied`.
- The workbench AI pane always creates or restores a `database-dba` conversation bound to the
  current working connection. **Open in main conversation** moves the same conversation there.

### Tool contract

| Tool | Parameters | Purpose | Guardrails |
|---|---|---|---|
| `db_inspect` | `target`, `object`, `kind` (`objects \| routines \| sessions`) | Driver capabilities, namespaces, objects, structure, indexes, foreign keys, DDL | Metadata only, no SQL; at most 2,000 objects per list |
| `db_read` | `target`, **`sql`**, `maxRows` (1–500, default 200), `stopOnError` | Read-only typed rows | Rejects every non-read statement; clips cells above 2,048 characters |
| `db_explain` | `target`, **`sql`** (exactly one), `analyze` | Estimated plan, or actual plan when `analyze: true` | Actual plans are read-only and require approval; SQLite has no planner |
| `db_execute` | `target`, **`sql`**, `stopOnError` | Data or schema changes, calls | Policy-checked per statement; no transaction control; approval required |

`db_read` returns at most 500 rows per result set and reports `hasMore` / `cellsClipped` when
truncated. Locking reads such as `SELECT … FOR UPDATE` are treated as writes and are declined for
the AI.

### Policy and approval gate

AI policy defaults allow INSERT, UPDATE, DELETE, CREATE, ALTER, and routine calls; DROP/TRUNCATE,
GRANT/REVOKE, maintenance statements such as SET, and unknown statements are off. Statement
classification is dialect-aware and checks every DML head inside a `WITH` statement. A write
without a `WHERE` requires explicit confirmation, and allowed writes still require approval by
default. These switches restrict only the AI; manual workbench execution remains governed by the
connection's read-only mode and database account.

Before approval, `tools/pre-execute` freezes a manifest containing the target generation, binding
role, policy revision, SQL slices, `maxRows`, `stopOnError`, and digest. The DSH approval card
summarizes `environment · [tool] connection/namespace · N statements · first SQL`. After approval,
the tool body consumes that manifest once and re-prepares it: any change to target, SQL, policy,
binding, credential, or generation returns `database/approval-stale`. The tool body executes only
the frozen manifest, and a `never` session approval policy cannot be mistaken for approval.

Audit records cover session bindings, policy changes, explain requests, and table-edit applies.
They contain actor, outcome, duration, error kind, and bounded identifiers—never SQL or secrets.

**Known boundary:** there is no "stop after affecting more than N rows" guard. A no-`WHERE`
statement is visible on the approval card, but once approved it runs to completion.

## ⚙️ Settings and Runtime Limits

The workbench header opens five dialogs; the plugin does not add a section to DSH settings:
**General**, **AI policy**, **Drivers**, **Advanced**, and **Diagnostics**.

| Dialog | Contents |
|---|---|
| **General** | UI language, formatter case/indent, result style, field alignment, zebra striping, page size, result row/byte budget, execution-history toggle |
| **AI policy** | Statement-category permissions, approval rules, and the 11 workbench preset capability switches |
| **Drivers** | Java runtime and heap/idle defaults, running JVMs, JDBC driver families and custom drivers, JAR trust/snapshot lifecycle, installed DriverPacks, local `node-pack` loading |
| **Advanced** | All 26 numeric deployment limits plus CSV formula protection and NULL marker; values are validated, human-readable, and applied at the next operation boundary |
| **Diagnostics** | Live session/run/result/transaction/task counters, generation table, effective config and source, driver versions |

Notable defaults:

| Limit | Default |
|---|---:|
| Connect / close timeout | 15 s / 3 s |
| Statement / run timeout | 60 s / 300 s |
| Cancellation grace | 5 s |
| Active / queued runs / queue wait | 8 / 16 / 10 s |
| Sessions per connection / global | 4 / 32 |
| Warm browse idle / retained | 15 min / 4 |
| Transaction idle rollback | 5 min |
| Result TTL / source idle | 30 min / 5 min |
| Total result budget | 16 GiB |
| Page size / per-result rows / per-result size | 200 / 100,000 / 64 MiB |
| Catalog cache TTL | 30 s |
| Task concurrency / queue / wait | 2 / 16 / 10 s |
| Task log / artifact TTL / per-artifact / total | 256 KiB / 24 h / 1 GiB / 5 GiB |
| Run event entries / TTL | 2,048 / 30 min |

Deployment values live under the plugin's `runtime` config in the DSH profile and can be edited
through **Advanced** or `cordis.patch.yml`. The full key-by-key table is in the
[settings guide](./docs/user/settings.md).

## 🗄️ Supported Databases

✅ supported · 🔍 supported subject to a version, permission, or probe · — not supported

| Capability | MySQL / OceanBase MySQL | PostgreSQL ≥ 12 | SQLite | Oracle ≥ 12c |
|---|---|---|---|---|
| Query, cancel, managed transactions | ✅ | ✅ | ✅ (kill runner process) | ✅ |
| Result continuation | ✅ offset | ✅ named portal | ✅ cursor | ✅ cursor |
| Object browse, DDL, search | ✅ | ✅ | ✅ | ✅ |
| Routines | 🔍 MySQL `SHOW_ROUTINE` | ✅ | — | ✅ |
| Actual execution plan | 🔍 MySQL ≥ 8.0.18; OceanBase probe | ✅ | — | 🔍 `V$` access |
| Estimated execution plan | ✅ | ✅ | — | 🔍 `PLAN_TABLE` access |
| Server session list / kill | ✅ | ✅ | — | 🔍 `V$SESSION` / `ALTER SYSTEM` |
| Result-grid and table editing | ✅ | ✅ (`json` / `xml` excluded from compare) | ✅ `rowid` | ✅ text/bool compare; `ROWID` |
| Session-level read-only enforcement | ✅ | ✅ | ✅ | Policy layer |
| Managed transaction limits | 4 isolation levels, savepoints, read-only | 3 levels, savepoints, read-only | `serializable`, no savepoints | 2 levels, savepoints, read-only, `ROWID` editing |

### Connection fields

- **MySQL:** `host`, `port` (3306), `user`, optional `database`, `tls` (default `prefer`).
- **OceanBase native MySQL:** `host`, optional `port` (2881 OBServer / 2883 ODP), `access`,
  `user`, route fields (`tenant` / `cluster` / `service`), optional `database`, `tls`.
- **PostgreSQL:** `host`, `port` (5432), `user`, optional `database`, `ssl` (default `disabled`).
- **SQLite:** `path` (`:memory:`, file, or `file:` URI), `busyTimeoutMs`.
- **Oracle:** `host`, `port` (1521), `user`, required `service`, `tls` (default `disabled`).

The detailed product/route/capability matrix is maintained in
[support-matrix.md](./docs/drivers/support-matrix.md).

## 🧱 Architecture

```text
Client (manifest forms, TargetRef SQL tabs, virtual result grid, tasks)
   │ generated typed Remote descriptors (single source: shared/api.ts)
Host generated controller → validation → route audit → application services
   │
ExecutionSupervisor (query and export stream runs)
   ├─ ResultStore / ResultSourceManager
   ├─ TransactionManager / TaskCenter / SessionRuntime
   ├─ LeaseTable / RuntimeScheduler / capacity ledger / generation fencing
   └─ DriverCatalog ── manifest + lazy ProductRuntime
          │ Driver SDK apiVersion 3
          ├─ native DriverPacks: MySQL, OceanBase, PostgreSQL, SQLite, Oracle
          └─ JDBC DriverPack
               └─ JvmManager → dc-jdbc-bridge.jar → vendor JDBC JARs
```

- **DriverPack → Product → ProductRuntime → DriverSession:** the manifest owns form fields,
  lexical/authoring profiles, limits, and declared capabilities. `probe` adds runtime facts.
  `FeatureRegistry` registers only the 13 capability ids the core actually consumes, and the Host
  rechecks capability at every entry point.
- **Authoritative targets:** the Client sends a connection id, namespace, and expected revision;
  the Host rebuilds the target scope and generation. Raw driver sessions never leave
  `SessionRuntime`.
- **One execution path for tasks:** exports are supervisor stream runs; `TaskCenter` owns only
  admission, state, events, and artifacts.
- **Storage:** four versioned domains—`dsh_data_center_control`, `_workspace`, `_history`, and
  `_tasks`. Control/workspace records use revision CAS and an outbox for terminal side effects.
- **Observability and security:** each RPC receives a `traceId` propagated through
  `AsyncLocalStorage`; audit is append-only JSONL with bounded metadata and no SQL or secrets.
  Only the owner principal may call Remote routes. Agents use `db_*` tools and their approval
  gate.
- **JDBC stays a DriverPack:** Java discovery, JVM management, JAR inspection, and sessions all
  live in `driver-jdbc`. The core receives a `JdbcProvider` through the `dataCenterJdbc` Cordis slot
  and contains no JDBC branch.

## 📖 Documentation

The repository's in-depth guides under [`docs/`](./docs/README.md) are currently maintained in
Simplified Chinese. This README and each package's shipped
[DETAIL.md](./packages/data-center/docs/DETAIL.md) provide English entry points, while
[README.zh.md](./README.zh.md) mirrors this page in Chinese.

| I want to… | Read |
|---|---|
| Install, enable, update, or remove the plugin | [Installation](./docs/user/install.md) |
| Manage connections, credentials, TLS, and JDBC | [Connections](./docs/user/connections.md) |
| Use the SQL editor, result grid, and exports | [SQL editor](./docs/user/sql-editor.md) · [Results and export](./docs/user/results-and-export.md) |
| Understand transactions, plans, objects, editing, history, and tasks | [Transactions and plans](./docs/user/transactions-and-plans.md) · [Object browser and editing](./docs/user/object-browser-and-editing.md) · [History and tasks](./docs/user/history-and-tasks.md) |
| Configure AI permissions and the approval gate | [AI DBA tools](./docs/user/ai-dba.md) |
| Tune settings and runtime limits | [Settings](./docs/user/settings.md) |
| Compare products, routes, capabilities, and config keys | [Support matrix](./docs/drivers/support-matrix.md) |
| Add another database | [DriverPack guide](./packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md) · [Drivers](./docs/drivers/README.md) |
| Work on runtime, storage, RPC, Client chunks, or security | [Architecture](./docs/architecture/README.md) |
| Build, test, check compatibility, or publish | [Development](./docs/development/README.md) · [Testing](./docs/development/testing.md) · [Publishing](./docs/development/publishing.md) |
| Troubleshoot a symptom | [Troubleshooting](./docs/user/troubleshooting.md) |

## 🛠️ Development

Requirements: Node.js 24 or later and DSH `>= 0.4.0-rc.1`. The repository uses npm workspaces.

```sh
npm install
npm run generate            # regenerate Host/Client RPC bindings from shared/api.ts
npm run build               # SDK → drivers → core Host/Client/tools
npm run typecheck           # strict TypeScript across the workspace
npm test                    # unit, contract, runtime, Client, and state-machine tests
npm run check               # architecture + manifest/chunk budgets + JDBC bridge drift
npm run check:docs          # current-contract docs, version anchors, local links
npm run build:bridge        # rebuild dc-jdbc-bridge.jar (JDK 11+, javac --release 11)
npm run check:preset-drift  # Standard preset template still matches installed DSH
npm run stage               # produce the eight installable packages
npm run verify              # build + typecheck + tests + checks
npm run test:e2e:browser    # real headless Chromium/Edge harness suite
npm run verify:release      # two-pass release gate; requires real MySQL/PG/Oracle URLs
```

### Package boundaries

The architecture checker enforces the layering:

- core Host code cannot name a database product or branch by product id;
- the core Host cannot import a concrete driver, and drivers cannot import the core or DSH
  Host/Client implementations;
- Client code cannot import Driver SDK runtime, Node built-ins, or Host implementation—only wire
  types and pure cell helpers;
- RPC methods, schemas, and Client descriptors are generated from `shared/api.ts`;
- raw `DriverSession` and facets remain inside `SessionRuntime`; application code depends on narrow
  runtime ports;
- modules with mutable top-level state belong to exactly one Client chunk;
- shared database knowledge lives in the workspace-only `@dsh-data-center/database-kit`; the sole
  cross-driver knowledge entry is JDBC's use of `@dsh-data-center/driver-postgres/knowledge`.

Client chunks are lazy-loaded with enforced hard budgets: `client.js` 136 KiB,
`client.workbench.js` 416 KiB, `client.settings.js` 112 KiB, `client.editor.js` 512 KiB,
`client.result-edit.js` 64 KiB, `client.i18n-en.js` 136 KiB, Host `index.js` 3,200 KiB, and
`tools.js` 160 KiB.

### Verification

- Runtime fault-injection and long-run tests cover early unsubscribe, cancellation grace, timeouts,
  generation fencing, transaction FIFO state, result continuation, edit digests, credential
  rotation, export tasks, concurrency, and quotas.
- Every DriverPack runs the SDK contract suite, including probe/capability/facet consistency and
  schema validation. SQLite exercises the real `node:sqlite` runner subprocess.
- Real-server tests are gated by `DC_MYSQL_URL`, `DC_PG14_URL`, `DC_PG17_URL`, `DC_ORACLE_URL`,
  `DC_OB_URL`, and optional `DC_OB_ODP_URL`. Unset variables skip explicitly with the missing
  variable name.
- Browser E2E uses a locally installed headless Chrome/Edge directly over the WebSocket debugging
  protocol, without Playwright or Puppeteer. It loads actual chunks and exercises the workbench,
  CodeMirror, connection ordering, result editing, grid drag previews, settings, and resync.
- JDBC tests cover registry replay, snapshots, ticket handling, JVM/session lifecycle, JAR
  inspection, Java detection, a real H2 round trip through the committed bridge JAR, and optional
  real MySQL/PostgreSQL/Oracle/OceanBase matrices.

### Known boundaries

No generic connection pool, no third-party untrusted DriverPack, no persistent replay of SQL runs
after a Host restart, and no XLSX export. Table editing is exposed only where the driver provides
stable row identity and editable column metadata; unknown or opaque values remain read-only.
Oracle `session.kill` supports termination and needs `ALTER SYSTEM`; JDBC session management and
plans vary by compatibility mode and driver. Repository build/test/stage commands never modify the
active DSH profile or delete user data.

## 📁 Project Structure

| Path | Responsibility |
|---|---|
| `packages/driver-sdk/` | Public Driver SDK: wire schemas, typed cells, runtime contracts, shared SQL splitter, contract suite, guide, and minimal example |
| `packages/database-kit/` | Transport-neutral MySQL/Oracle knowledge plus OceanBase routing shared by native and JDBC drivers |
| `packages/driver-mysql/` | Native MySQL DriverPack (`mysql2`) |
| `packages/driver-oceanbase/` | Native OceanBase MySQL DriverPack (OBServer / ODP) |
| `packages/driver-postgres/` | PostgreSQL DriverPack (`pg` + named `pg-cursor` portal) |
| `packages/driver-sqlite/` | SQLite DriverPack (`node:sqlite` runner subprocess) |
| `packages/driver-oracle/` | Oracle Thin DriverPack (`oracledb`) |
| `packages/driver-jdbc/` | JDBC DriverPack, JVM manager, adapters, presets, JAR/Java inspection, and Java bridge source/JAR |
| `packages/data-center/src/shared/` | Single-source RPC API, DTOs, schemas, feature ids, error codes, preset capabilities |
| `packages/data-center/src/host/` | Kernel, application services, managed runtime, generated Remote controller/audit, storage, features, preset registration, and four tools |
| `packages/data-center/src/client/` | ModuleLoader shell, workbench UI, lazy result editor, settings dialogs, stores, context menus, and i18n |
| `scripts/` | Build, SDK/API generation, preset generation/check, architecture/manifest/docs checks, bridge build/check, stage, market index |
| `test/` | Unit, runtime, DriverPack contracts, real-database integrations, and browser E2E |
| `docs/` | User, driver, architecture, development, and frozen historical design/verification records |

## 📄 License

[MIT](./LICENSE)

---

Complete documentation: [docs/](./docs/README.md) · Chinese README:
[README.zh.md](./README.zh.md) · Current documentation contract: `npm run check:docs`.
