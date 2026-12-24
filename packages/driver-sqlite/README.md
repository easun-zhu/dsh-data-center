# @dsh-data-center/driver-sqlite 实现说明

> 嵌入式文件数据库、Node 内置 `node:sqlite`、可杀死的 runner 子进程。接入新数据库的通用流程见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)，本文只讲这个包自己怎么实现。

## 产品与能力

产品 `sqlite`（`DRIVER_ID` / `PRODUCT_ID` 都是 `sqlite`，`manifest.ts`）：label `{ zh: 'SQLite 数据库', en: 'SQLite database' }`，icon `productBadgeIcon('SQ', '#0F80CC')`。连接字段只有一个 `path`（kind `path`，必填）：`:memory:` 或数据库文件路径，不存在的文件不会自动创建（`runtime.ts` 的 `validateConnection` 与 `connect` 都拒绝）。`secretSlots` 为空。`namespaces` 声明一层 `database` 但没有对应字段，默认命名空间回落到 `main`（`runtime.ts` `normalizeDefaultNamespace`）；实际可用的库来自 `pragma_database_list`，含 ATTACH 进来的库（见「目录」）。打包时 `package.json` 的 `dshDataCenter.entries` 把 `src/runner.ts` 额外打成独立进程 `lib/sqlite-runner.js`（预算 hard 128 KiB / warn 96 KiB；`driver.js` 512 / 384 KiB）。

| 能力 id | 声明 / limits | 实现方式 |
|---|---|---|
| `query.execute` | ✅ | `session.execute` → runner `execute`（`session.ts` / `runner.ts`） |
| `query.cancel` | ✅ `mode: destroy-session` | 杀 runner 子进程：node:sqlite 在 C++ 循环里步进，无法从外部打断（`runner.ts` 头注释） |
| `result.continue` | ✅ `mode: cursor` | runner 里暂停的 `StatementSync` 迭代器 + 自增游标 id |
| `transaction.managed` | ✅ | runner `db.exec('BEGIN' / 'COMMIT' / 'ROLLBACK')`，回读 `db.isTransaction` |
| `catalog.browse` | ✅ | `sqlite_master` + 表值 PRAGMA 函数，参数全部绑定（`catalog.ts`） |
| `catalog.ddl` | ✅ | `sqlite_master.sql` |
| `catalog.search` | ✅ | `name LIKE ? ESCAPE '\'` |
| `catalog.routines` | — | 嵌入式库没有例程（`manifest.ts` 注释） |
| `planner.estimated` | — | 本包不提供执行计划（`manifest.ts` 注释） |
| `planner.analyze` | — | 同上 |
| `session.list` | — | 嵌入式文件库没有 DBA 会话管理（`manifest.ts` 注释） |
| `session.kill` | — | 同上 |
| `data.edit` | ✅ | SDK `buildSimpleEdit` + 本包方言 hooks（`edit.ts`） |

`authoring`（`manifest.ts`）：`identifierQuote` 为 `"`，字符串只加倍 `'`，注释 `--` 与 `/* */`；`routineObjectKeywords: ['TRIGGER']`，因为 `CREATE TRIGGER … BEGIN … END` 体内有 `;`；`PRAGMA` / `ATTACH` / `DETACH` / `VACUUM` / `ANALYZE` / `REINDEX` 归 `maintain`（有些 PRAGMA 会写）；`REPLACE` 归 `insert`；`EXPLAIN` 归 `explain`。入口 `index.ts` 只做注册；`contribution.load` 动态 import `runtime.ts`，导入入口不开文件、不起子进程。

## 连接

| 步骤 | 实现 |
|---|---|
| `validateConnection` | 路径为空 → `required`；`:memory:` → 通过；文件不存在 → `not-found`；存在但不是文件 → `not-a-file`；`statSync` 抛错 → `not-accessible`（`runtime.ts`） |
| 起 runner | `openRunnerClient` → `RunnerClient.open`：`resolveRunnerScript()` 依次找同目录的 `sqlite-runner.js`（`execArgv` 只有 `--no-warnings`，stage 出来的 bundle 走这条）、同目录 `runner.ts`（源码检出时走这条）、`../src/runner.ts`（后两者加 `--experimental-strip-types`），都没有 → `DC_RUNNER_NOT_FOUND`。`fork` 不传可执行路径（用当前进程的 Node），环境里加 `ELECTRON_RUN_AS_NODE: '1'`，`stdio: ['ignore', 'ignore', 'pipe', 'ipc']`，`serialization: 'advanced'`；参数 `EncodedParam` 含 bigint / `Uint8Array`（`runner-client.ts` / `protocol.ts`） |
| 打开库 | runner 收到 `open`：非 `:memory:` 且文件不存在 → errcode 14；`new DatabaseSync(path, { readOnly, timeout: 5000 })`，`PRAGMA foreign_keys = ON`，返回 `sqlite_version()` 与 `db.isTransaction`（`runner.ts`） |
| 超时 / 取消 | `connectMs` 缺省 15000；到时或 `signal` 中止就 `client.kill(...)`；信号在建连前已 abort 直接拒绝；打开后才发现超时 / 中止也按 timeout / cancelled 抛并 kill（`openRunnerClient`） |
| IPC | 请求 `open / execute / query / fetch / cursorClose / transaction / inTransaction / close`，每条带自增 `id`；回复 `{ id, ok: true, kind, … }` 或 `{ id, ok: false, error: { message, code?, errcode?, errstr? } }`，失败回复变成 `RunnerClientError`（`protocol.ts` / `runner-client.ts`） |
| 子进程异常 | 非预期退出（带退出码、信号和 stderr 最后 500 字）、`error` 事件、发送失败、IPC 未连接都是 `disconnect`：`DC_RUNNER_EXITED` / `DC_RUNNER_ERROR` / `DC_RUNNER_SEND` / `DC_RUNNER_CLOSED`，所有挂起请求一并拒绝；stderr 只保留最后 8000 字符，`stderrTail` 给最后 4000。会话在 `onUnexpectedExit` 里进入 `broken`（`runner-client.ts` / `session.ts`） |
| 只读 | `access === 'read-only'` → 以 `readOnly: true` 打开；写入被 SQLite 自己拒绝，分类为 `permission` + `SQLITE_READONLY`；`probe` 报 `readOnlyEnforcement: 'server'`（`runtime.ts`，测试） |
| 版本 | 打开时的 `sqlite_version()` 存进会话；`probe` 再查一次，非空就用它，否则用打开时的（`session.ts`） |

## 会话与执行

一条连接 = 一个 runner 子进程（`session.ts` 持有 `RunnerClient`）。状态 `open → cancelled | broken | closed`；非 `open` 时 `closed` 为 true，之后的调用都抛保存下来的那个错误。

- **execute**：先关活动游标；`params` 经 `valueCodec.encode` 变成 `EncodedParam`（`null | number | bigint | string | Uint8Array`）；`maxRows` / `fetchSize` / `offset` / `continuable` 经 `countOf` 规整后进 `execute` 请求（只认正有限数，否则回落：`fetchSize` → `maxRows`，`offset` → 0）。返回的 promise 用 `handled()` 先挂上 catch，免得取消先于调用方 `await` 时出现未处理拒绝（`session.ts` 注释）。runner 侧（`runner.ts`）：
  - `configureStatement`：`setReadBigInts(true)`（INTEGER 以 bigint 回来 → `int64`），有 `setReturnArrays` 就开；老版本没有就把对象行按列名映射成数组。
  - 无结果列 → `statement.run()`，`affectedRows = changes`，`insertId = last_insert_rowid()`。
  - 有结果列 → `statement.iterate(...params)`，先迭代跳过 `offset` 行，再 `pullRows`：取 `batchCount(maxRows, fetchSize)` 行并**多看一行**，所以整批时 `hasMore` 也精确。`hasMore && continuable` → 登记游标并回 `continuation: true`；否则关迭代器，只有 INSERT / UPDATE / DELETE / REPLACE 且已取尽时才补 `changes()` / `last_insert_rowid()` 统计。
  - 会话侧把 runner 列转成结果列（`ordinal` 从 1，`nullable: true`、`editable: false`，`values.ts` `resultColumnMetadata`），逐格 `decode`。
- **续取**：`fetch` 发 `cursorId`，runner 从同一个暂停的迭代器继续拉；`hasMore` 为 false 时删除游标、关迭代器。会话侧没有活动游标 → `noCursorError()`（`unsupported`，`DC_NO_ACTIVE_CURSOR`），runner 回 `DC_NO_ACTIVE_CURSOR` / `DC_CURSOR_CLOSED` 也转成它。`close` 幂等，发 `cursorClose`，吞掉错误。新 `execute` 和事务语句都先关游标。
- **取消**：`cancel(reason)` → `#invalidate(reason === 'timeout' ? 'timeout' : 'cancelled')`：状态置 `cancelled`，保存 `timeoutError` / `cancellationError`，`client.kill()`（先 `kill()`，2 s 内没退出 `SIGKILL`，再等 1 s）。只能杀进程、不能发取消命令的原因见能力表；取消后会话作废——后续 `execute` / `probe` 抛 `cancelled`，再 `cancel` 是空操作，`close` 只等 kill 完成不再发请求（测试）。
- **语句超时**：`statementMs > 0` 时 `#requestWithSignal` 起一个 `setTimeout`，到时 `controller.abort(new DOMException(…, 'TimeoutError'))`；`#triggerAbort` 按 `reason.name === 'TimeoutError'` 判成 `timeout` 再 `#invalidate`。外部 `signal` 中止同样 `#invalidate`，判成 `cancelled`（reason 是 `TimeoutError` 除外）；请求前已 abort 则先作废再抛。
- **probe**：`SELECT sqlite_version() AS "version"`；`features = deriveFeatureStates(productManifest)`，每个声明能力都回 `supported`；`facts.stringEscapes: 'standard'`。
- **事务**：`begin / commit / rollback` 发 `transaction` 请求，runner 先关所有游标再 `db.exec('BEGIN' | 'COMMIT' | 'ROLLBACK')`，回复带 `db.isTransaction`；会话侧回读验证——BEGIN 后不是 true、COMMIT / ROLLBACK 后还是 true 都抛 `protocol`。`inTransaction()` 读 `db.isTransaction`，手跑的 `BEGIN` / `ROLLBACK` 也能被看到（测试）。

## 值与类型

| 环节 | 规则（`values.ts`，除注明外） |
|---|---|
| 原生类型 → `LogicalType` | `logicalTypeForNativeType` 按**声明类型名**判断（去括号、大写）：空 → `unknown`；`BOOL(EAN)` → bool；含 `JSON` → json；`DATE` / `TIME` / `INTERVAL` → 同名；`TIMESTAMPTZ`、`TIMESTAMP WITH TIME ZONE` → timestamptz；`DATETIME` / `TIMESTAMP` → timestamp；`DECIMAL` / `MONEY` / `NUMERIC` → decimal；含 `INT` → integer；`CHAR` / `CLOB` / `TEXT` → text；`BLOB` / `BINARY` / `VARBINARY` → bytes；`REAL` / `FLOA` / `DOU` → number |
| `decode` | `bigint` → `int64` 字符串；`boolean` → bool；`number`：非有限 → opaque，整数列的安全整数 → `int64`，其余 `number`；`string` → text；`Uint8Array` → bytes（base64 + 长度）；其它 → opaque |
| `encode` | null → `null`；bool → `1 / 0`；`int64` → `BigInt`；`decimal` / `text` / temporal → 字符串；`bytes` → `Uint8Array`；`json` / `array` → JSON 文本；非有限数、非法 int64 / decimal → `protocol`；opaque → `unsupported`（`DC_OPAQUE_PARAMETER`） |
| `literal` | 只把 `'` 加倍；含 NUL 的文本用 `CAST(X'…' AS TEXT)`，因为 NUL 进不了 SQL 文本字面量；bytes → `X'hex'`；bool → `1 / 0`；opaque 拒绝渲染（`DC_OPAQUE_LITERAL`）（`dialect.ts`） |

`placeholder` 恒为 `?`；`qualify` 把空命名空间当 `main`（`"main"."t"`）；`paginateRead` 不提供——SQLite 用真游标续取，不按 offset 重查（测试断言）。

## 目录（catalog）

全部走会话的 `#query`（runner `query` 分支：一次取回、最多 100000 行、不留游标），参数全部绑定（`catalog.ts`）。

| 方法 | 查什么 |
|---|---|
| `namespaces` | `SELECT seq, name FROM pragma_database_list ORDER BY seq` → `main` / `temp` / ATTACH 进来的库；`isDefault` 标在与默认命名空间（`main`）同名的那条上 |
| `objects` | `<schema>.sqlite_master` 里 `type IN ('table','view')`，排除 `sqlite\_%`（`ESCAPE '\'`），按名排序；只回 `name / kind / schema`，没有 `comment`、`rowsEstimate` |
| `describe` | 头：`sqlite_master` 的 `type, sql`（没有 → `objectNotFoundError`，kind `not-found`）。列：`pragma_table_xinfo(?, ?)`——`hidden` 为 2 / 3 是生成列（`generated`，不可编辑），为 1 不可编辑，`notnull = 0 && pk = 0` 才 `nullable`；`identity` = 表、非 `WITHOUT ROWID`、单列主键、类型正好 `INTEGER`（rowid 别名）。索引：`pragma_index_list` 关联 `pragma_index_info` 一次联查（注释：子进程里每条语句都是一次 IPC 往返），`origin = 'pk'` → primary，否则按 `unique` 分；rowid 表的 `INTEGER PRIMARY KEY` 不是索引，补一条 `PRIMARY`。外键：`pragma_foreign_key_list` 按 `id` 分组，名字 `fk_<id>`，引用列缺失时用父表主键补 |
| `rowIdentity` | `deriveRowIdentity(indexes, columns, { uniqueKeyFallback: false, rowidAliases: ['rowid', '_rowid_', 'oid'] })`，视图和 `WITHOUT ROWID` 表不给别名（注释：SQLite 只靠 INTEGER PRIMARY KEY 或隐式 rowid 定位行，从不信任唯一索引）。落到 rowid 时往 `columns` 末尾补一条合成列（`INTEGER`、`identity: true`、不可编辑），让 Host 能像普通列一样类型化、绑定这个键 |
| `ddl` | `sqlite_master.sql`；对象不存在或 `sql` 为 NULL → `objectNotFoundError` |
| `search` | `name LIKE ? ESCAPE '\'`，先转义 `\ % _`；`limit` 封顶 10000，`≤ 0` 直接回空 |
| `routines` | 不提供（见能力表） |

测试钉住的行为：`ATTACH DATABASE ? AS aux` 后 `namespaces` 多出 `aux`；无主键表 `rowIdentity = rowid`（合成列 `ordinal` 排在最后），`WITHOUT ROWID` 表按主键；视图 `rowIdentity = none`、列全部不可编辑、无索引无外键；搜索 `'100%'` 按字面匹配，`' OR 1=1 --` 查不到东西。

## 执行计划（planner）

不提供：嵌入式文件库在这个包里没有执行计划的 DBA 用途（`manifest.ts` 注释）。manifest 不声明 `planner.*`，会话没有 `planner` facet（测试断言）。用户仍可在 SQL 标签手跑 `EXPLAIN` / `EXPLAIN QUERY PLAN`——`authoring.statementCategories` 把 `EXPLAIN` 归 `explain`。

## 服务器会话（sessions）

不提供：嵌入式文件库没有服务器会话可列、可杀（`manifest.ts` 注释）。不声明 `session.*`，会话没有 `sessions` facet（测试断言）。

## 数据编辑（edit）

`createEditFacet(dialect)` → `buildSimpleEdit(request, hooks)`，hooks 就是 `sqliteDialect` 的 `quoteIdentifier / qualify / placeholder / literal`（`edit.ts`）；比对规则用 SDK 默认（bytes 与 unknown 列不参与乐观比对）。rowid 定位直接可用：无主键表生成 `UPDATE "main"."notes" SET "body" = ? WHERE "rowid" = ?`；`rowIdentity.kind = none` 时 DELETE 被构造器拒绝为 `unsupported`（测试）。摘要文案是中文：`向表 X 插入 1 行（N 列）` / `更新表 X 的 N 列（定位 1 行）` / `删除表 X 的 1 行`。

## 错误分类

`classifyError`（`errors.ts`）先放行已是 `DriverError` 的值（本包自己抛的 `DriverFault` 都在 `errors.ts` 有工厂），再按顺序看：

| 输入 | kind | 备注 |
|---|---|---|
| `name = TimeoutError`，code `ERR_TIMEOUT` / `DC_TIMEOUT` | timeout | retryable，driverCode `SQLITE_INTERRUPT` |
| `AbortError`、`ABORT_ERR`、`DC_CANCELLED`、`DC_SESSION_CANCELLED` | cancelled | |
| `DC_NO_ACTIVE_CURSOR`、`DC_CURSOR_CLOSED`、`DC_EDIT_NO_ROW_IDENTITY`、`DC_NO_RESULT_SET` | unsupported | |
| `DC_SESSION_CLOSED`、`DC_RUNNER_EXITED`、`DC_RUNNER_CLOSED`、`DC_RUNNER_ERROR`、`DC_RUNNER_SEND` | disconnect | 会话级故障 |
| `DC_PROTOCOL` | protocol | |
| errcode 5 `BUSY`、6 `LOCKED`、7 `NOMEM` | transient | retryable |
| errcode 516 `ABORT_ROLLBACK` | transient | errcode 4 的其它值 → cancelled |
| errcode 3 `PERM`、8 `READONLY` | permission | 只读库的写入走这里（`SQLITE_READONLY`） |
| errcode 9 `INTERRUPT` | cancelled | |
| errcode 10 `IOERR`、14 `CANTOPEN`、15 `PROTOCOL`、26 `NOTADB` | disconnect | |
| errcode 19 `CONSTRAINT` | constraint | driverCode 用扩展码名（`SQLITE_CONSTRAINT_UNIQUE` 等） |
| errcode 23 `AUTH` | auth | |
| errcode 13 `FULL` | transient | 不 retryable |
| errcode 11 `CORRUPT`、1 `ERROR`、其它 | 看消息文本，否则 `unknown` | 见下 |

消息文本兜底（`classifyMessage`）：`no such table / column / …`、`has no column named` → not-found；`syntax error` / `incomplete input` / `unrecognized token` → syntax；`readonly` / `not authorized` → permission；`… constraint` → constraint；`interrupted` / `cancelled`（不含 transaction）→ cancelled；`database is locked` / busy → transient（retryable）；`timed out` → timeout；打不开文件、连接已关、runner 退出、磁盘 I/O 错、`not a database` → disconnect。本包自己的码：取消 `cancelled` / `SQLITE_INTERRUPT`，超时 `timeout`（retryable），取消或超时后的会话 `invalidatedSessionError`，会话关闭 `DC_SESSION_CLOSED`，文件不存在 `SQLITE_CANTOPEN`，对象不存在 `not-found` / `SQLITE_NOTFOUND`（目录找不到对象是数据错误，不是会话失效）。

## 测试与验证

- `test/drivers/sqlite.test.ts` 直接用真实的 `node:sqlite` 和真实的 runner 子进程（`mkdtemp` 临时目录里建 `test.db`），不需要任何环境变量；源码检出时 `resolveRunnerScript()` 解析到 `runner.ts` + `--experimental-strip-types`（测试断言）。
- 覆盖：manifest / 注册 / 连接校验；方言、codec、分类；execute 流式结果与 int64 / bytes 绑定；`maxRows` 与 `fetchSize`、整批时的 `hasMore`、游标续取与幂等关闭；取消杀进程、会话作废、事务里取消不落盘；事务回读；目录（索引 / 外键 / 生成列 / ATTACH）；编辑（rowid 键、注入样例的预览转义）；probe / 只读强制 / `:memory:` 每会话独立。
- 合约套件样本：`execute` `SELECT id, name FROM people`、`namespace` `['main']`、`describe` / `ddl` `people`、`search` `'peo'`、一条 UPDATE 编辑；断言 8 个声明能力全部 `present` + `supported`，`planner` / `sessions` facet 不存在。
- 真库矩阵 `test/integration/driver-matrix.integration.test.ts` 没有 SQLite 分支（只有 MySQL / PostgreSQL / Oracle / OceanBase，按 `DC_*_URL` 门控）——SQLite 的测试本身就跑在真引擎上。

## 已知限制

- 取消 / 超时 = 杀进程：之后这条会话作废；事务里取消时未提交的写入不会落盘（测试）。
- 结果列没有可空性 / 可编辑性元数据（`resultColumnMetadata` 一律 `nullable: true`、`editable: false`），只有表列才有。
- 行定位只认 INTEGER PRIMARY KEY 和 rowid，唯一索引永远不当定位器（`catalog.ts` 注释）；视图 `rowIdentity = none`，不可编辑。
- 测试钉住的类型行为：`DECIMAL(10,2)` 列里的 `'12.34'` 读回是 `number 12.34` 而不是 decimal；`BOOLEAN` 列的 `1` 读回是 `int64 '1'`。
- runner 靠与 bundle 同目录的 `sqlite-runner.js` 解析，找不到就 `DC_RUNNER_NOT_FOUND`；目录查询一次最多 100000 行。
