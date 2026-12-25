# @dsh-data-center/driver-sqlite 实现说明

> 嵌入式文件数据库、Node 内置 `node:sqlite`、经 SDK sidecar 协议通信的可杀死 runner 子进程。接入新数据库的通用流程见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)，本文只讲这个包自己怎么实现（apiVersion 3）。

## 产品与能力

产品 `sqlite`（`DRIVER_ID` / `PRODUCT_ID` 都是 `sqlite`，`manifest.ts`）：label `{ zh: 'SQLite 数据库', en: 'SQLite database' }`，icon `productBadgeIcon('SQ', '#0F80CC')`。连接字段两个（`runtime.ts` 读）：

| 字段 | 说明 |
|---|---|
| `path`（必填） | `:memory:`、数据库文件路径，或以 `file:` 开头的 SQLite URI 文件名。普通路径不存在时**不会自动创建**（`validateConnection` 与 `connect` 都拒绝）；`file:` 名交给 SQLite 自己解释（`file:data.db?mode=ro` 只读、`cache=shared`、`vfs=…`），此时创建与否遵循 SQLite 的 URI 语义，不再预检 |
| `busyTimeoutMs`（整数，默认 5000，0–600000） | `PRAGMA busy_timeout`：遇到锁等待的毫秒数，0 表示立即以 `SQLITE_BUSY` 失败。超出上限按上限；非数值回落默认 |

`secretSlots` 为空；只读由连接记录的 `access` 控制。`namespaces` 声明一层 `database` 但没有对应字段，默认命名空间回落到 `main`；实际可用的库来自 `pragma_database_list`，含 ATTACH 进来的库。`package.json` 的 `dshDataCenter.entries` 把 `src/runner.ts` 额外打成独立进程 `lib/sqlite-runner.js`（预算 hard 128 KiB / warn 96 KiB；`driver.js` 512 / 384 KiB）。

| 能力 id | 声明 / limits | 实现方式 |
|---|---|---|
| `query.execute` | ✅ | `session.execute` → runner `execute`（`session.ts` / `runner.ts`） |
| `query.cancel` | ✅ `mode: destroy-session` | 杀 runner 子进程：node:sqlite 在 C++ 循环里步进、也不暴露 `sqlite3_interrupt`，无法从外部打断（`runner.ts` 头注释） |
| `result.continue` | ✅ `mode: cursor` | runner 里暂停的 `StatementSync` 迭代器 + 自增游标 id |
| `transaction.managed` | ✅ `{ isolations: ['serializable'], savepoints: false, readOnlyBegin: false }` | runner `db.exec('BEGIN' / 'BEGIN IMMEDIATE' / 'COMMIT' / 'ROLLBACK')`，回读 `db.isTransaction`；`status()` 以 runner 真值 + 本地隔离级别 |
| `catalog.browse` | ✅ | `pragma_table_list` + `sqlite_master` + 表值 PRAGMA 函数 + DDL 文本解析，参数全部绑定（`catalog.ts` / `ddl.ts`） |
| `catalog.ddl` | ✅ | `sqlite_master.sql`（表、视图、触发器、索引） |
| `catalog.search` | ✅ | 对象列表外包一层 `name LIKE ? ESCAPE '\'` |
| `catalog.routines` | — | 嵌入式库没有例程 |
| `planner.*`、`session.*` | — | 本包不提供执行计划与服务器会话管理（`manifest.ts` 注释） |
| `data.edit` | ✅ | SDK `buildSimpleEdit` + 本包方言 hooks（`edit.ts`） |

`authoring`（`manifest.ts`）：`identifierQuote` 为 `"`，字符串只加倍 `'`，注释 `--` 与 `/* */`，`lineCommentRequiresWhitespace: false`（`5--3` 是 `5` 加注释）；`routineObjectKeywords: ['TRIGGER']`，因为 `CREATE TRIGGER … BEGIN … END` 体内有 `;`；`PRAGMA` / `ATTACH` / `DETACH` / `VACUUM` / `ANALYZE` / `REINDEX` 归 `maintain`；`REPLACE` 归 `insert`；`EXPLAIN` 归 `explain`。入口 `index.ts` 只做注册；`contribution.load` 动态 import `runtime.ts`，导入入口不开文件、不起子进程。

## 架构与 sidecar 协议

```
Host 进程                                 runner 子进程（一个连接一个）
SqliteSession ── SidecarClient ── stdin ──▶ serveSidecar ──▶ handle() ──▶ node:sqlite DatabaseSync
                 (SDK runtime)   ◀─ stdout ──  JSON lines
```

- 传输完全走 SDK `sidecar.ts`：`createRunnerClient` 用 `SidecarClient`（`spawn: process.execPath [...execArgv, script]`，环境加 `ELECTRON_RUN_AS_NODE: '1'`；`idleMs: 0`，会话自己决定生命周期；`shutdownRequest: { kind: 'shutdown' }`）。不用 `fork`（不能同时传脚本路径和 Node 参数）。`resolveRunnerScript()` 依次找同目录 `sqlite-runner.js`（stage 出来的 bundle）、同目录 `runner.ts`、`../src/runner.ts`（源码检出，加 `--experimental-strip-types`），都没有 → `DC_RUNNER_NOT_FOUND`。
- 帧格式（`protocol.ts`）：请求 `{ id, kind, … }`，回复 `{ id, ok: true, kind, … }` 或 `{ id, ok: false, error: { message, code?, errcode?, errstr? } }`。请求种类：`open / execute / query / fetch / cursorClose / transaction / inTransaction / close`。线上只有 JSON：
  - 参数 `EncodedParam`：`null | number | string | boolean | { $int64: '十进制文本' } | { $bytes: base64 }`（int64 经 JSON 不丢精度；node:sqlite 不接受 boolean，runner 把它绑成 `1 / 0`）。
  - 单元格 `RawCell`：`null | number | string | boolean | { $int64 } | { $bytes, truncated? } | { $text, truncated? } | { $float: 'NaN' | 'Infinity' | '-Infinity' } | { $opaque }`。
- runner 一条请求对应一条回复；`shutdown` 帧由 SDK 处理：先关库、关游标，回 `{ id, ok: true }` 再 `process.exit(0)`。

## 连接

| 步骤 | 实现 |
|---|---|
| `validateConnection` | 路径为空 → `required`；`:memory:` 或 `file:` → 通过；文件不存在 → `not-found`；不是文件 → `not-a-file`；`statSync` 抛错 → `not-accessible`（`runtime.ts`） |
| 起 runner | `openRunnerClient`：`connectMs` 缺省 15000；到时或 `signal` 中止就 `client.kill(...)`（连接超时 `timeout`、中止 `cancelled`） |
| 打开库 | runner `open`：非 `:memory:`、非 URI 且文件不存在 → errcode 14；`new DatabaseSync(path, { readOnly, timeout: busyTimeoutMs })`（`timeout` 即 `busy_timeout`），`PRAGMA foreign_keys = ON`，回复 `sqlite_version()` 与 `db.isTransaction` |
| open 失败分类 | `errors.ts` `openFailure`：runner 的失败码按同一张表分类，但**不带语句阶段**——只有这里 `SQLITE_CANTOPEN` / `NOTADB` / `IOERR` 才结束连接（`disconnect` + `SQLITE_CANTOPEN`）；锁文件是 `transient` |
| 子进程异常 | 非预期退出、spawn 失败、写入失败都是 `disconnect`（SDK 码 `DC_SIDECAR_EXIT` / `DC_SIDECAR_SPAWN` / `DC_SIDECAR_SEND` …），所有挂起请求一并拒绝；会话在 `onUnexpectedExit` 里进入 `broken` |
| 只读 | `access === 'read-only'` → `readOnly: true` 打开；写入被 SQLite 自己拒绝，分类 `permission` + `SQLITE_READONLY`；`probe` 报 `readOnlyEnforcement: 'server'`。`file:…?mode=ro` 同样由服务器拒绝，但 probe 按 access 报 `policy-only` |
| 版本 | 打开时的 `sqlite_version()` 存进会话；`probe` 再查一次 |

## 会话与执行

一条连接 = 一个 runner 子进程。状态 `open → cancelled | broken | closed`；非 `open` 时 `closed` 为 true，之后的调用抛保存下来的那个错误。

- **结果模型（apiVersion 3）**：`execute()` 回 `StatementOutcome { results: [一个结果] }`。有结果列（`SELECT` / `PRAGMA` / `EXPLAIN` / 带 `RETURNING` 的 DML / `WITH … RETURNING`）→ `rows`（`columns`、`rows`、`hasMore`、`commandTag`、`warnings: []`）；没有结果列 → `status`（`commandTag` 取首个关键字、`affectedRows`、INSERT / REPLACE 另带 `insertId`）。`hasMore` 是服务端数据事实（还有没取回的行），**唯一**的续取开关：只有 `continuable: true` 的请求才在会话上留游标；非 continuable 的读取截到 `maxRows` 仍报 `hasMore: true`，但没有游标可 fetch。
- **行数统计**：`affectedRows` 用 `total_changes()` 前后差值。`changes()` 在 DDL 之后会回显上一条 DML 的数字，`total_changes` 不受 DDL 影响、且包含触发器改动的行；匹配 0 行就是 0。`insertId` 只给 INSERT / REPLACE（`last_insert_rowid()`）。
- **多语句检测**：node:sqlite 对 `prepare()` 的文本只执行第一条、其余静默丢弃，也不暴露 prepare 尾巴（Node 24 的 `StatementSync` 没有 `remainingSql`）。runner 用 SDK `splitSqlBoundaries`（与 Host 同一个切分权威）检查：多于一条 → `unsupported` / `DC_MULTI_STATEMENT`，**一条都不跑**；只有空白或注释 → `data` / `DC_EMPTY_STATEMENT`；切分器读不了的文本（未闭合的字面量 / 注释）原样交给 SQLite，由服务器报语法错。触发器体 `BEGIN … END` 内的 `;` 是一条语句。
- **续取**：`fetch` 发 `cursorId`，runner 从同一个暂停的迭代器继续拉；`hasMore` 为 false 时删除游标。会话侧没有活动游标 → `unsupported` / `DC_NO_ACTIVE_CURSOR`。新 `execute` 和事务语句都先关游标。
- **截断与预算**：`maxCellBytes` 按 UTF-8 字节截断 text / blob（不切多字节字符；整格不超限就不截），线上以 `{ $text, truncated: true }` / `{ $bytes, truncated: true }` 回来；`maxBytes` 是单批行字节预算（按每行 JSON 线上大小计），第一批总会给出至少一行，超预算的行留作 pending 给下一次 fetch。
- **取消 = 杀进程**：`cancel(reason)` → `#invalidate` → `client.kill()`。取消后会话作废——后续调用抛 `cancelled`（超时为 `timeout`），`close` 只等 kill 完成。事务里取消时未提交的写入随进程消失。`statementMs > 0` 时另起计时器，到时按 `timeout` 处理。
- **probe**：`SELECT sqlite_version()`；`features = deriveFeatureStates(productManifest)`；`facts.stringEscapes: 'standard'`。

## 事务

- `begin(signal, options?)`：`{ immediate: true }` → `BEGIN IMMEDIATE`（立刻拿写锁；普通 `BEGIN` 推迟到首次写）；`{ isolation: 'serializable' }` 是无操作的接受值（SQLite 只有一种隔离级别），其它隔离级别 → `unsupported` / `DC_TX_ISOLATION`；`{ readOnly: true }` → `unsupported` / `DC_TX_READ_ONLY`。两者都不带 `featureId`——不可用的是这个选项，不是 `transaction.managed` 本身——并且不开事务。
- `commit()` 回 `{ commandTag: 'COMMIT' }`；`rollback()`；每步都回读 `db.isTransaction` 校验（BEGIN 后不在事务、COMMIT 后还在事务都是 `protocol` 错误）。
- `status()` 回 `{ open, aborted: false, isolation? }`：`open` 以 runner 的 `isTransaction` 为真值（手跑的 `BEGIN` / `ROLLBACK` 也看得见），`isolation` 是本地记录的开启级别（SQLite 失败的语句不会中止事务，所以 `aborted` 恒为 false）。
- 锁等待：另一连接持写锁时，`busyTimeoutMs` 内重试，超时以 `SQLITE_BUSY`（errcode 5 / 773）失败，分类 `transient`、可重试。

## 值与类型

| 环节 | 规则（`values.ts`，除注明外） |
|---|---|
| 原生类型 → `LogicalType` | `logicalTypeForNativeType` 按**声明类型名**判断（去括号、大写）：空 → `unknown`；`BOOL(EAN)` → bool；含 `JSON` → json；`DATE` / `TIME` / `INTERVAL` → 同名；`TIMESTAMPTZ`、`TIMESTAMP WITH TIME ZONE` → timestamptz；`DATETIME` / `TIMESTAMP` → timestamp；`DECIMAL` / `MONEY` / `NUMERIC` → decimal；含 `INT` → integer；`CHAR` / `CLOB` / `TEXT` → text；`BLOB` / `BINARY` / `VARBINARY` → bytes；`REAL` / `FLOA` / `DOU` → number |
| 声明类型的数字 | `declaredTypeBounds`：`DECIMAL(10,2)` / `NUMERIC(8,3)` → `precision` + `scale`；`VARCHAR(50)` / `CHAR(5)` → `length`；单参数的非字符类型 → `precision` |
| 结果列 | `resultColumnMetadata`：`ordinal` 从 1，`nullable: true`、`editable: false`；直接引用的表列带 `source: { namespace, table, column }`（表达式列没有），声明类型的数字一并带上 |
| `decode` | 既认原生值也认线上 `RawCell`：`bigint` / `$int64` → `int64` 字符串；`number` 有限 → `number`，非有限 / `$float` → `float-special`；`string` → text（`$text` 带 `truncated`）；`Uint8Array` / `$bytes` → bytes（base64 + 长度，可带 `truncated`）；`boolean` → bool；其它 / `$opaque` → opaque |
| `encode` | null → `null`；bool → `1 / 0`；`int64` → `{ $int64 }`，超出 SQLite INTEGER 范围 → `data` / `DC_INT64_RANGE`；`decimal` / `text` / temporal → 字符串；`bytes` → `{ $bytes }`；`json` / `array` → 原文 / JSON 文本；非有限数、非法 int64 / decimal → `protocol`；opaque → `unsupported`（`DC_OPAQUE_PARAMETER`） |
| `literal` | 只把 `'` 加倍；含 NUL 的文本用 `CAST(X'…' AS TEXT)`；bytes → `X'hex'`；bool → `1 / 0`；opaque 与 IEEE 特殊值拒绝渲染（`dialect.ts`） |

`placeholder` 恒为 `?`；`qualify` 把空命名空间当 `main`；`paginateRead` 不提供——续取用真游标。

## 目录（catalog）

全部走会话的 `#query`（runner `query` 分支：一次取回、最多 100000 行、不留游标；单元格经 codec 解码并摊平成普通 JSON，int64 以十进制文本到达目录），名字全部绑定，只有库名拼引号标识符（PRAGMA 不接受参数）。

| 方法 | 查什么 |
|---|---|
| `namespaces` | `SELECT seq, name FROM pragma_database_list ORDER BY seq`；`isDefault` 标在与默认命名空间同名的那条上 |
| `objects` / `search` | 一条语句列出全部对象（`catalog.ts` `listSql`）：表、视图和虚拟表来自 `pragma_table_list WHERE schema = ? AND type IN ('table','view','virtual')`——它的 `type` 已经把**影子表**（FTS3/4/5 的 `*_content` / `*_data` / `*_idx` / `*_docsize` / `*_config` / `*_segments` / `*_segdir` / `*_stat`、rtree 的 `*_node` / `*_parent` / `*_rowid`）标成 `shadow`，所以从不出现；`sqlite_%` 系统表排除；触发器来自 `sqlite_master type='trigger'`（`kind: 'trigger'`，`details: { table }`）；`sqlite_sequence` 存在时作为 `kind: 'sequence'` 列出。按名排序；`search` 在外面套 `name LIKE ? ESCAPE '\'` + `LIMIT`（封顶 10000）；`kinds` 过滤对两者都生效 |
| `describe` | 头：`sqlite_master` 的 `type, sql`（只认表 / 视图，没有 → `objectNotFoundError`，`not-found` / `SQLITE_NOTFOUND`）。列：`pragma_table_xinfo(?, ?)`——`hidden` 为 2 / 3 是生成列，为 1 不可编辑；`nullable` **只看 `notnull`**（SQLite 允许 rowid 表的主键列为 NULL，除非声明 NOT NULL），rowid 别名列例外；`defaultValue` 是 `dflt_value` 原文（`'0.00'` 带引号）；`identity` = 表、非 `WITHOUT ROWID`、单列主键、声明类型正好 `INTEGER`、且**不是 `DESC`**（`ddl.ts` `primaryKeyIsDescending`：`INTEGER PRIMARY KEY DESC` 和 `PRIMARY KEY(id DESC)` 是带自动索引的真键，不是 rowid 别名）。索引：`pragma_index_list` 关联 `pragma_index_info` 一次联查，`origin = 'pk'` → primary；rowid 表的 `INTEGER PRIMARY KEY` 不是索引，补一条 `PRIMARY`。外键：`pragma_foreign_key_list` 按 `id` 分组，名字 `fk_<id>`，引用列缺失时用父表主键补，`onDelete` / `onUpdate` 取 `on_delete` / `on_update`（`NO ACTION` 省略）。触发器：`sqlite_master WHERE type='trigger' AND tbl_name = ?`，时机 / 事件从 `CREATE TRIGGER` 头解析（`PRAGMA trigger_list` 在 SQLite 3.53 返回空）；`UPDATE OF a, b` 原样列出，未写时机的触发器按 SQLite 的默认报 `BEFORE`。CHECK：表级 CHECK 从 `CREATE TABLE` 文本解析（`ddl.ts` `tableCheckConstraints`，按顶层逗号切段，`CONSTRAINT name CHECK (…)` 保留名字，无名者按序号 `check_1`、`check_2`…；列级 CHECK 属于列定义，不列）。`WITHOUT ROWID` 表和视图不给 rowid 别名 |
| `rowIdentity` | `deriveRowIdentity(indexes, columns, { uniqueKeyFallback: false, rowidAliases: ['rowid', '_rowid_', 'oid'] })`——主键优先（含 `DESC` 主键的自动索引），从不信任唯一索引；落到 rowid 时往 `columns` 末尾补一条合成列（`INTEGER`、`identity: true`、不可编辑） |
| `ddl` | `sqlite_master.sql`，对表、视图、触发器、索引都适用；不存在或 `sql` 为 NULL → `objectNotFoundError` |
| `describe` 触发器 | 不提供表结构（`not-found`），用 `ddl()` 读它的文本 |

## 数据编辑（edit）

`createEditFacet(dialect)` → `buildSimpleEdit(request, hooks)`，hooks 就是 `sqliteDialect` 的 `quoteIdentifier / qualify / placeholder / literal`（`edit.ts`）。rowid 定位直接可用：无主键表生成 `UPDATE "main"."notes" SET "body" = ? WHERE "rowid" = ?`；`rowIdentity.kind = none` 时 DELETE 被构造器拒绝为 `unsupported`。摘要文案是中文。

## 错误分类

`classifyError`（`errors.ts`）先放行已是 `DriverError` 的值，再按顺序看：

| 输入 | kind | 备注 |
|---|---|---|
| `name = TimeoutError`、code `DC_TIMEOUT` / `ERR_TIMEOUT` | timeout | retryable，`SQLITE_INTERRUPT` |
| `AbortError`、`DC_CANCELLED` | cancelled | |
| `DC_NO_ACTIVE_CURSOR`、`DC_CURSOR_CLOSED`、`DC_MULTI_STATEMENT`、`DC_OPAQUE_PARAMETER`、`DC_TX_READ_ONLY`、`DC_TX_ISOLATION` | unsupported | 多语句文本、不可绑定 opaque、不存在的事务选项 |
| `DC_INT64_RANGE`、`DC_BAD_PARAM`、`DC_BAD_CELL`、`DC_EMPTY_STATEMENT` | data | 值层面的错误 |
| `DC_SESSION_CLOSED`、`DC_RUNNER_*`、`DC_SIDECAR_*`（除 `FRAME` / `NOT_STARTED`） | disconnect | 会话级故障，所有挂起请求一并拒绝 |
| `DC_PROTOCOL`、`DC_SIDECAR_FRAME`、`DC_SIDECAR_NOT_STARTED` | protocol | |
| 带 SQLSTATE 的包装错误 | SDK 公共规则 | node:sqlite 自己从不给 SQLSTATE |
| node:sqlite 参数错误 `ERR_INVALID_ARG_VALUE` / `ERR_INVALID_ARG_TYPE` / `ERR_OUT_OF_RANGE`（int64 过大 → `DC_INT64_RANGE`） | data | 值或绑定错了，连接无恙 |
| errcode 1 `SQLITE_ERROR` | 看消息：`syntax error` / `incomplete input` / `unrecognized token` → syntax；`no such table / column …` → not-found（`details`）；`… constraint failed` → constraint；`database is locked` → transient；`readonly` → permission；否则 data | errcode 1 默认 `data` |
| errcode 3 `PERM`、8 `READONLY` | permission | 只读库的写入：`SQLITE_READONLY` |
| errcode 4 `ABORT` | cancelled；516 `ABORT_ROLLBACK` → transient（retryable） | |
| errcode 5 `BUSY`、6 `LOCKED` | transient | retryable，driverCode 用扩展码名（`SQLITE_BUSY` / `SQLITE_BUSY_TIMEOUT` / `SQLITE_LOCKED_SHAREDCACHE`） |
| errcode 7 `NOMEM`、10 `IOERR`、11 `CORRUPT`、26 `NOTADB` | disconnect | |
| errcode 9 `INTERRUPT` | cancelled | |
| errcode 13 `FULL` | transient | 不 retryable |
| errcode 14 `CANTOPEN`、15 `PROTOCOL` | 语句阶段（ATTACH 等）→ data；open 阶段 → disconnect | `statementFailure` / `openFailure` 打上阶段 |
| errcode 19 `CONSTRAINT`、20 `MISMATCH` | constraint | 扩展码名 `SQLITE_CONSTRAINT_UNIQUE` 等；UNIQUE / NOT NULL / PRIMARY KEY 的 `details` 带约束、表、列 |
| errcode 21 `MISUSE` | protocol；23 `AUTH` → auth；25 `RANGE` → syntax；12 `NOTFOUND` → not-found | |
| 无任何码的普通 Error | unknown | 带服务器码的错误永远不会是 unknown |

`details`：UNIQUE / NOT NULL / PRIMARY KEY 失败的 `t.c` 拆成 `constraint`、`table`、`column`；`no such table: x` / `no such column: t.c` 同样填 `table` / `column`。本包自己的码：取消 `cancelled` / `SQLITE_INTERRUPT`，超时 `timeout`（retryable），会话关闭 `DC_SESSION_CLOSED`，文件不存在 `SQLITE_CANTOPEN`，对象不存在 `not-found` / `SQLITE_NOTFOUND`（目录找不到对象是数据错误，不是会话失效）。

## 测试与验证

- `test/drivers/sqlite.test.ts`：manifest / 注册 / 连接校验 / `busyTimeoutMs`；方言、codec、声明类型、分类；execute 的值与统计（`RETURNING`、`WITH … RETURNING`、changes 修复、`source` / `precision`）；多语句 / 空语句 / 触发器体；`maxRows` / `fetchSize` / `offset` / `hasMore` / 游标续取；`maxCellBytes` 截断与 `maxBytes` 预算；IEEE 特殊值与 JSON 往返；取消杀进程；事务（`status()`、`BEGIN IMMEDIATE` 持锁、隔离级别 / 只读选项、BUSY）；`busy_timeout` 配置与等待；编辑；probe / 只读 / `:memory:` / `file:` URI；合约套件（带下面两张样本表）。
- `test/drivers/sqlite-catalog.test.ts`：影子表隐藏、触发器与 `sqlite_sequence` 列出、`kinds` 过滤、ATTACH 库；`describe` 的 identity / nullable / 默认值 / 精度 / CHECK / 触发器 / 外键动作；`INTEGER PRIMARY KEY DESC`；DDL 解析器单测；目录输出过 wire schema。
- `test/drivers/sqlite-samples.ts`：合约套件 v3 的两张样本表——`errorSamples`（29 条：语法错、UNIQUE / PK / NOT NULL / CHECK / FK、no such table / column、BUSY / BUSY_TIMEOUT / LOCKED、READONLY、IOERR、CANTOPEN 两阶段、NOTADB、CORRUPT、INTERRUPT、ABORT_ROLLBACK、FULL、int64 溢出、多语句、超时 / 中止、无码错误；用 `Object.assign(new Error(msg), { code: 'ERR_SQLITE_ERROR', errcode, errstr })` 伪造）和 `lexicalSamples`（47 条：触发器体内的 `;`、`CASE … END`、`5--3`、`--` / `/* */`、字符串和 `"a;b"` 里的 `;`、`ON CONFLICT … DO UPDATE SET x = (SELECT …)`、`'||'`、UNION / CTE、EXPLAIN / PRAGMA、多行、尾部无 `;`、只有注释和空白、连续 `;`、`INSERT … VALUES ('a;b'), ('c;d')` 等）。
- 全部直接跑真实的 `node:sqlite` 和真实的 runner 子进程，不需要环境变量。

## 已知限制

- 取消 / 超时 = 杀进程：之后这条会话作废；事务里取消时未提交的写入不会落盘。
- 多语句靠 SDK 切分器判定（node:sqlite 不暴露 prepare 尾巴）；方括号 `[a;b]` 与反引号标识符里的 `;` 切分器不认（profile 只声明 `"` 为标识符引号）。
- 结果列没有可空性 / 可编辑性元数据，只有表列才有。
- 行定位只认 INTEGER PRIMARY KEY 和 rowid，唯一索引永远不当定位器；视图 `rowIdentity = none`，不可编辑。
- `DECIMAL(10,2)` 列里的 `'12.34'` 读回是 `number 12.34`；`BOOLEAN` 列的 `1` 读回是 `int64 '1'`（SQLite 没有这两类存储类型）。
- runner bundle 以 `zod` 为外部依赖（SDK runtime 的 wire schema 随 `serveSidecar` 一起打进来），从所在目录向上解析；目录查询一次最多 100000 行。
