# @dsh-data-center/driver-postgres 实现说明

> 产品 `postgres`（PostgreSQL），用 `pg` + `pg-cursor`（`package.json`），每个会话一条 `pg.Client`，按 host / port / user / database / ssl 加密码秘密槽连接。最低版本 12：`manifest.ts` 给 9 个能力标了 `minServerVersion: '12'`，但那只是说明性字段，真正的门禁在 `probe()`——`server_version_num < 120000` 时全部能力回 `unavailable` / `reason: 'version'`（`session.ts`）。
>
> 接入概念（manifest、facet、能力 id、合约套件）见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)；本文只讲这个驱动怎么实现。入口 `index.ts` 的 `load` 只认产品 `postgres`，动态 import `runtime.ts`。

## 产品与能力

| 项 | 值（`manifest.ts`） |
|---|---|
| 驱动 | id `postgres`，版本 `1.0.0`，label「PostgreSQL 驱动」 |
| 产品 | id `postgres`，label `{ zh: 'PostgreSQL', en: 'PostgreSQL' }`，`icon: productBadgeIcon('PG', '#336791')`，命名空间一层 `schema`（模式） |
| 连接字段 | `host` · `port` · `user` · `database` · `ssl`；秘密槽 `password`（可选） |
| bundle | `cordis.patch.yml` 插入行 id `dc-driver-postgres`；`budgetBytes.driver` hard 2 MiB / warn 1.6 MiB |

13 个能力全部声明 `available: true`，没有未声明的；除 `query.execute` / `query.cancel` / `result.continue` / `transaction.managed` 外都带 `minServerVersion: '12'`。

| 能力 | 声明 | `limits` | `minServerVersion` | 实现方式 |
|---|---|---|---|---|
| `query.execute` | ✅ | — | — | 一次一条，扩展协议 `client.query({ rowMode: 'array', queryMode: 'extended' })`；首关键字 `SELECT` / `VALUES` / `TABLE` 走命名 portal（`session.ts`、`dialect.ts` `isCursorRead`） |
| `query.cancel` | ✅ | `{ mode: 'protocol' }` | — | 第二条连接 `pg_cancel_backend(pid)`，先比对 `pg_stat_activity.query`（`session.ts` `#doCancel`） |
| `result.continue` | ✅ | `{ mode: 'cursor' }` | — | pg-cursor 命名 portal 分批 `read`；不提供 `paginateRead`（`cursor.ts`、`dialect.ts`） |
| `transaction.managed` | ✅ | — | — | 原样发 `BEGIN` / `COMMIT` / `ROLLBACK`；`inTransaction` 读 `getTransactionStatus()`（`session.ts`） |
| `catalog.browse` | ✅ | — | 12 | `pg_namespace`、`information_schema.tables` + `pg_matviews`、`pg_attribute`、`pg_index`、`pg_constraint`（`catalog.ts`） |
| `catalog.ddl` | ✅ | — | 12 | 视图 `pg_get_viewdef`；表 DDL 由目录列拼出（`catalog.ts`） |
| `catalog.routines` | ✅ | — | 12 | `pg_proc`（`prokind ∈ f, p`）+ `pg_get_functiondef`（`catalog.ts`） |
| `catalog.search` | ✅ | — | 12 | 关系 + 例程名做 `ILIKE` 参数化匹配（`catalog.ts`） |
| `planner.estimated` | ✅ | — | 12 | `EXPLAIN (FORMAT JSON) <sql>` → `normalizePostgresPlan`（`planner.ts`） |
| `planner.analyze` | ✅ | — | 12 | `EXPLAIN (ANALYZE, FORMAT JSON) <sql>`；probe 附注「EXPLAIN ANALYZE 仅用于核心判定为只读的语句」（`planner.ts`、`session.ts`） |
| `session.list` | ✅ | — | 12 | `pg_stat_activity`，只列 `backend_type = 'client backend'`（`admin.ts`） |
| `session.kill` | ✅ | — | 12 | `pg_terminate_backend($1)`；拒绝自己的 pid（`admin.ts`） |
| `data.edit` | ✅ | — | 12 | SDK `buildSimpleEdit` + `postgresComparable`；只读连接在 probe 回 `unavailable` / `configuration`（`edit.ts`、`session.ts`） |

## 连接

| 字段 | 必填 | 默认 | 说明（`manifest.ts`） |
|---|---|---|---|
| `host` | ✅ | `localhost` | 主机 |
| `port` | | `5432` | 整数 1–65535 |
| `user` | ✅ | | 用户 |
| `database` | ✅ | | 数据库 |
| `ssl` | | `prefer` | `disabled` 禁用 · `prefer` 优先 TLS（不校验证书）· `require` 要求 TLS（严格校验） |
| `password`（秘密槽） | | | 密码，经 DSH credentials 解析 |

- `validateConnection`（`runtime.ts`）：产品 id 必须是 `postgres`；`parsePostgresOptions` 检查 host 非空字符串、port 是 1–65535 的整数（接受数字字符串）、user / database 非空、ssl 在三档之内、password 是字符串；问题为 `{ path, message, code: 'invalid' }`。
- `connect`（`runtime.ts`）：signal 已取消 → 直接 `cancelled`，不建 client；选项非法 → `unknown` / `DC_INVALID_OPTIONS`。然后 `new pg.Client({ host, port, user, database, password?, ssl, application_name: 'dsh-data-center', connectionTimeoutMillis })`。`connectMs`（非有限或 ≤ 0 时取 15000，上限 2147483647）既是 pg 的拨号超时，也是 `raceAbort` 的 `timeoutMs`；**迟到的连接**由 `onLate` 关掉（`closeClientQuietly(client, 100)`）。连上后在同一个截止时间内依次：
  1. `SELECT pg_backend_pid()` → pid；拿不到正整数报 `protocol` / `DC_NO_BACKEND_PID`。pid 供 `sessions` 判 `self` 和取消用。
  2. `timeouts.statementMs`（> 0 且 ≤ 2³¹−1）→ `SET statement_timeout = <ms>`（`runtime.ts` `statementTimeoutMs`）：服务端自己的语句界限，到期报 57014「canceling statement due to statement timeout」；服务器拒绝（如 42501）时静默放弃，会话照常建立、probe 报 `statementTimeout: 'host'`。
  3. `access === 'read-only'` → `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY`。
  4. `namespace[0]` 非空 → `SET search_path TO "<schema>"`（`quoteIdentifier`，带引号的 schema 也安全），为空则用服务器默认 search_path。
  
  任一步失败：`destroyClientStream` 后 200 ms 宽限关闭，再抛出。
- `sslOption`（`runtime.ts`）：`disabled → false`；`require → true`；`prefer → { rejectUnauthorized: false }`（要 TLS 但不验证证书）。
- `client.on('error')`：connect 时先挂空监听防止未处理异常；`session.ts` 构造时再挂一个把错误存成 `#fatalError`，下一次调用 `#assertUsable` 抛出它的分类。

## 会话与执行

- **物理会话**：一个 `PostgresSession` 持一条 `pg.Client`，不用 pool（`runtime.ts` 建一条，`session.ts` 持有）。原因：pg 客户端同一时刻只有一条活动查询，挂起的 portal 会占住它，另一条 `client.query()` 会排队到游标关闭为止——所以驱动在游标未关时直接拒绝新 SQL（`protocol` / `DC_CURSOR_ACTIVE`），而不是死锁（`session.ts`）。
- **execute**（`session.ts`）：先关掉上一个 portal（一个连接一个游标）；params 经 `encodeCell` 后作为 `values` 绑定；SQL 原样发送，不改写。
  - 首关键字（跳过注释与前导括号）是 `SELECT` / `VALUES` / `TABLE` → portal 路径；`WITH` 故意不走，因为带 DML 的 CTE 不是读（`dialect.ts`）。
  - portal 路径：首次 `read(maxRows + 1)`，多出的 1 行是 `hasMore` 的前瞻；`rows` 取前 `maxRows`。`!hasMore || !continuable` → 立即关 portal，回 `continuation: false`；否则记 `{ sql, limit: maxRows, columns, cursor, pending: 前瞻行 }`，回 `hasMore: true, continuation: true`。列元数据来自 portal 的 RowDescription（`cursor.fields`，`cursor.ts`）。
  - 普通路径：`columns` 来自 `fields`；无列 → `affectedRows: rowCount ?? 0`；命令标签是 `INSERT` / `UPDATE` / `DELETE` / `MERGE` 且 `rowCount` 非空 → `affectedRows`；`hasMore` / `continuation` 恒 `false`。
  - `fetchSize` 不参与，批次只由 `maxRows` 决定；`offset` 忽略（不包 `LIMIT/OFFSET`）。
- **续取**（`#fetchContinuation`）：没有游标 → `{ rows: [], hasMore: false }`；并发 fetch → `DC_CONTINUATION_BUSY`。`limit = maxRows > 0 ? maxRows : 上次的 limit`；从 portal 再读 `limit` 行，与 `pending` 拼成一页，`hasMore = 拼接后 > limit`，多出的 1 行成为新 `pending`；取完自动关 portal。读失败（含取消）→ 丢弃游标并关闭。
- **portal 机制**（`cursor.ts`）：pg-cursor 的 Submittable 经 `client.query(cursor)` 提交，Parse / Bind / Describe 打开一个命名 portal，之后每次 `read(n)` 是一次 Execute 批次；PortalSuspended 不发 Sync，portal 跨批次保持，直到 CommandComplete 或 `close()` 发 Close + Sync。语句只执行一次，服务器保留快照与游标位置，后续批次既不重跑也不因数据变化跳行 / 重行，所以**不依赖 `ORDER BY`**（`session.ts` 注释）。
- **取消**（`session.ts` `#doCancel`、`client.ts` `CANCEL_TIMEOUT_MS = 3000`、`async-util.ts`）：
  - 主连接正忙于那条语句，不能用它发取消，所以取消走**第二条连接**（`createCancelClient`：`application_name: 'dsh-data-center-cancel'`，拨号超时 `min(connectMs, cancelTimeoutMs)`，默认 3000）。
  - `pg_cancel_backend(pid)` 不认语句：目标语句可能已经跑完、后端正在跑下一条。所以 killer 先 `SELECT query FROM pg_stat_activity WHERE pid = $1 AND state = 'active'`，用 `sameStatement` 与 `#active[0]`（最早在途的语句；portal 读取时登记的是 portal 的原 SQL）比对，只有匹配才取消；不匹配 = 已结束，什么都不做，会话保持可用。
  - 整个取消（拨号 + 两条查询）用 `raceAbort(timeoutMs: cancelTimeoutMs)` 限 3 s，超时销毁 killer socket。
  - 空闲后端（`#active` 为空）不拨号；并发取消合并为一个 `#cancelInFlight`；killer 用完 `closeClientQuietly(killer, 250)`。
  - 取消**未能确认**（超时、`pg_cancel_backend` 返回 false 或抛错）→ `#invalidated = true`，之后所有调用抛 `protocol` / `DC_SESSION_INVALIDATED`；成功取消或确认已结束则会话继续可用。
- **超时**：`timeouts.statementMs` 在建连时变成 `SET statement_timeout`（见连接一节）。实测服务器的计时器在 portal 挂起期间仍在走，所以会保持打开的续取 portal 在打开前先 `SET statement_timeout = 0`、关闭（取尽、新 `execute`、事务控制、`continuation.close()`）后恢复（`session.ts` `#liftStatementTimeout` / `#restoreStatementTimeout`，各多一次往返）；非游标语句（DML、DDL、`EXPLAIN`、目录）始终带着界限。Host 仍按同一个值计时：`signal` 中止时 `raceAbort` 的 `onAbort → cancel('user')`，promise 立即以 `cancelled` 拒绝，取消在后台进行（`#rawQuery` / `#readCursor`）。
- **probe**（`session.ts`）：一条 `PROBE_SQL` 读 `server_version`、`server_version_num`、`version()`、`standard_conforming_strings`、`transaction_read_only`、`default_transaction_read_only`、`current_database()`、`current_schema()`、`pg_is_in_recovery()`。
  - 版本门禁：`server_version_num ≥ 120000`（缺失时退回 `server_version` 的主版本 ≥ 12）；不满足 → 每个已声明能力 `unavailable` / `reason: 'version'`，message「PostgreSQL X 低于最低支持版本 12。」。
  - `access === 'read-only'` → `data.edit` 回 `unavailable` / `configuration`「只读连接不提供表数据编辑。」。
  - facts：`readOnlyEnforcement` = `transaction_read_only == 'on'` ? `server` : `policy-only`——读的是服务器真实状态，不是连接请求的 access（只读连接在 connect 已 `SET … READ ONLY`；服务器默认只读时读写连接也报 `server`）；`stringEscapes` = `standard_conforming_strings` on → `standard`、off → `backslash`、其它 → `unknown`；另带 `serverVersion`（`server_version` 首段，如 `17.2`）、`serverVersionNum`、`serverMajorVersion`、`minimumServerVersion`、`versionSupported`、`version`、`standardConformingStrings`、`transactionReadOnly`、`defaultTransactionReadOnly`、`currentDatabase`、`currentSchema`、`inRecovery`，以及 `statementTimeout`（`server` = `SET statement_timeout` 生效，`host` = 只靠 Host 计时）。
- **事务**（`session.ts`）：`begin` → 关 portal 后 `BEGIN`；`commit` / `rollback` → 关 portal 后 `COMMIT` / `ROLLBACK`，失败时刷新状态再抛。`inTransaction` 读 `client.getTransactionStatus()`：`I` → false，`T` / `E`（出错的事务块仍开着）→ true；客户端没有这个方法时退回文本判断的 `#inTransaction` 标志（`transactionEffect`，`implicitCommit` 恒 false，因为 PostgreSQL 没有隐式提交的 DDL）。直接用 SQL 发的 `BEGIN` / `COMMIT` / `ROLLBACK` / `START TRANSACTION` 同样更新标志；失败的语句不改它，`ROLLBACK TO SAVEPOINT` 保持。

## 值与类型（`codec.ts`）

结果列的类型来自 RowDescription 的 OID（`pgTypeInfo`），表列的类型来自 `typname` / `udt_name`（域类型取 `typbasetype`；别名如 `bigint → int8`、`timestamp with time zone → timestamptz`，`catalog.ts`、`codec.ts`）。

| 原生类型 | LogicalType | CellValue | 要点 |
|---|---|---|---|
| `int8` | `integer` | `int64`（字符串） | 不丢精度；`int2` / `int4` / `oid` / `xid` / `cid` 解成 `number` |
| `numeric` | `decimal` | `decimal` + `scale` | 字符串原样并算出 scale；`NaN` 不合规则 → `opaque` |
| `float4` / `float8` | `number` | `number` | |
| `bool` | `bool` | `bool` | 接受 `t/f`、`true/false`、`1/0`、`yes/no`、`on/off` |
| `bytea` | `bytes` | `bytes` | `Uint8Array` 或 `\x…` 十六进制文本 |
| `date` / `time` / `timetz` / `timestamp` / `timestamptz` / `interval` | 各自 | `temporal` | 服务器文本原样：查询级类型解析器（`postgresQueryTypes`）把 `RAW_TEXT_OIDS` 里的 OID 保持为原始文本，不经 pg 的默认解析 |
| `json` / `jsonb` | `json` | `json` | 同样保持原始文本再 `JSON.parse` |
| `text` / `varchar` / `bpchar` / `char` / `name` / `xml` / `uuid` / `inet` / `cidr` / `macaddr` / `bit` / `varbit` / `pg_lsn` | `text` | `text` | `xml` 因此被当作 text，编辑比对时另行排除 |
| 数组（`_int4`、`_text`、`_numeric`、`_jsonb` 等登记过的元素类型） | `array` | `array` + `elementType` | `parsePgArrayLiteral` 解析 PG 数组字面量（嵌套、NULL、引号与反斜杠转义），元素按元素类型解码 |
| 其它 OID（`money`、枚举、几何类型…） | `unknown` | `opaque`，名称 `oid:<n>` | 「Unknown OIDs stay unknown/opaque; there is no text guess」——只读、不可编辑、不可绑定 |

- `encodeCell`：`int64` / `decimal` 以字符串绑定（正则校验）；`bytes` → `Buffer`；`json` → JSON 文本；`array` → PG 数组字面量文本（`pgArrayLiteralFromCells`）；`opaque` 抛错。
- `literal`（`dialect.ts`，仅用于预览 / INSERT 导出）：文本用 `''` 转义（标准字符串，与 manifest 的 `stringEscape: 'standard'` 一致）；`bytes` → `decode('<hex>', 'hex')`；数组 → 引号包裹的 `{"1","a b"}`，元素逐个转义；`opaque` 抛错。manifest 里 `literals.bytesLiteral` 是 `backslash-hex` + `cast: 'bytea'`，那是 Client 自己生成 INSERT 时的拼法，与驱动的 `literal()` 无关。

## 目录（catalog）（`catalog.ts`）

所有目录 SQL 都参数化绑定 schema / 名称 / 限制值（测试逐一断言 SQL 文本里不出现传入值）。

| 方法 | 查什么 | 备注 |
|---|---|---|
| `namespaces` | `pg_namespace`，排除 `pg_catalog` / `information_schema` / `pg_toast%` / `pg_temp%` / `pg_toast_temp%` | `isDefault` = `nspname = current_schema()`，默认 schema 排最前 |
| `objects` | `information_schema.tables`（`VIEW` → view，其余 table）UNION ALL `pg_matviews`（materialized-view），按 `COALESCE($1, current_schema())` 过滤 | LEFT JOIN `pg_class` 取 `reltuples`（≥ 0 才给 `rowsEstimate`，是估算不是精确计数）和 `obj_description(c.oid, 'pg_class')`（comment）；按 kind、name 排序 |
| `describe` | `pg_class` JOIN `pg_namespace` 定位关系（`relkind ∈ r, p, v, m, f`）；列来自 `pg_attribute` JOIN `pg_type`（`attnum` 作 ordinal、`format_type` 作 nativeType、`attnotnull` / `attgenerated` / `attidentity`） | 找不到 → `not-found` / `DC_OBJECT_NOT_FOUND`（「not found, or the account cannot see it」，数据错误而非会话故障）；`editable = !generated && logicalType !== 'unknown'` |
| 索引 | `pg_index` JOIN `pg_class` / `pg_am`，`unnest(indkey) WITH ORDINALITY` 展开，只取前 `indnkeyatts` 个键列 | 表达式列用 `pg_get_indexdef(…, ord, true)` 的定义文本（如 `lower(name)`）；`partial` = `indpred` 非空；`method` = 访问方法名。**只有 `indisvalid` 且非表达式的索引参与行身份**，其余只在列表里可见 |
| 外键 | `pg_constraint`（`contype = 'f'`），`unnest(con.conkey, con.confkey)` 展开成对列，`groupRows` 按约束名折叠 | |
| `ddl` | 视图 / 物化视图：`pg_get_viewdef(oid, true)`，包成 `CREATE OR REPLACE VIEW` / `CREATE MATERIALIZED VIEW … AS …;` | 表：PostgreSQL 不保存原始 DDL，由 `describe` 的列 + `pg_attrdef` 拼出 `CREATE TABLE`（`DEFAULT`、`GENERATED ALWAYS AS (expr) STORED` 或 `VIRTUAL`、identity 列按 `attidentity` 写 `GENERATED ALWAYS` 或 `GENERATED BY DEFAULT AS IDENTITY`、`NOT NULL`、`PRIMARY KEY`） |
| `routines` | `pg_proc`（`prokind ∈ f, p`，`p` → procedure），签名取 `pg_get_function_identity_arguments` | |
| `routineSource` | `pg_get_functiondef(p.oid)`；可按 `ref.kind` 过滤，函数优先，`LIMIT 1` | 找不到 → `not-found` / `DC_OBJECT_NOT_FOUND` |
| `search` | 关系（`pg_class`）+ 例程（`pg_proc`）UNION，排除系统 schema，可按 schema 过滤，`ILIKE $1` | 模式 `%…%`，转义用户输入里的 `\ % _`；limit 上限 1000，≤ 0 直接返回空 |

- **rowIdentity**：`deriveRowIdentity(locators, columns)`，没有 rowid 别名（PostgreSQL 的 `ctid` 不用）。主键 → 第一个「完整且全列 NOT NULL」的唯一索引（`unique-key`，同时进 `rowIdentityCandidates`）→ `none`。测试钉住：可空列上的唯一索引、部分唯一索引都不算。
- **json / xml 不参与乐观比对**（`dialect.ts` `postgresComparable`）：PostgreSQL 的 `json` 和 `xml` 没有 `=` 运算符，这些列不进 UPDATE / DELETE 的 `expected` WHERE；`xml` 被目录记为 text，所以按原生类型名判断；`jsonb` 有 `=`，保留。

## 执行计划（planner）（`planner.ts`）

- 估计：`EXPLAIN (FORMAT JSON) <sql>`；实际：`EXPLAIN (ANALYZE, FORMAT JSON) <sql>`（没有 `BUFFERS`）。SQL 原样接在前缀后，不带参数；signal 已取消 → `cancelled`；没有计划行 → `protocol` / `DC_EXPLAIN_EMPTY`。
- 取每行第一列逐个 `JSON.parse`（字符串或对象都行）；任一解析失败 → 退回 `format: 'text'` 原文拼接。否则 `raw` = 解析结果（单根为对象，多根为数组），`text` = 两格缩进的 JSON。
- `summary` 取第一个根的 `Plan`：`Total Cost` → `totalCost`、`Plan Rows` → `estimatedRows`、`Actual Rows` → `actualRows`、`Actual Total Time` → `actualTimeMs`（毫秒），`text` 形如「Total Cost: 42.5 · Plan Rows: 10 · Actual Rows: 4 · Actual Total Time: 0.25 ms」。
- `tree`（`normalizePostgresPlan`）：从每个根的 `Plan` 深度优先递归 `Plans`；节点 `operation = Node Type`、`table = Relation Name`、`index = Index Name`、`estimatedRows = Plan Rows`、`actualRows = Actual Rows`、`cost = Total Cost`（保留 2 位）、`actualTimeMs = Actual Total Time`（3 位）；`tables` 按表名去重并带索引名。算子名保留 PostgreSQL 自己的写法（`Seq Scan`、`Index Scan`…），不翻译。上限由 SDK `planNormalizer()` 的默认值决定：60 个节点、30 张表；一个节点都没识别到就不给 `tree`。

## 服务器会话（sessions）（`admin.ts`）

- `list`：`pg_stat_activity`，只列 `backend_type = 'client backend'`，按 pid 排序。映射：`id` = pid、`user` = `usename`、`host` = `COALESCE(host(client_addr), 'local')`、`namespace` = `datname`、`command` 与 `state` 都是 `state`、`elapsedSeconds` = 距 `COALESCE(query_start, state_change, backend_start)` 的秒数（≥ 0）、`statement` = `query`、`self` = `pid === 连接时拿到的 pg_backend_pid()`。
- `kill`：id 必须是正整数 pid（否则 `unsupported` / `DC_INVALID_SESSION_ID`）；自己的 pid → `permission` / `DC_SELF_KILL`，不发到服务器（「Terminating our own backend would destroy the session the workbench is running in」）；`SELECT pg_terminate_backend($1)` 返回 false → `permission` / `DC_SESSION_NOT_TERMINATED`。

## 数据编辑（edit）（`edit.ts`）

- 就是 SDK `buildSimpleEdit` 挂上方言 hooks：`quoteIdentifier`（`"` 加倍）、`qualify`（`"schema"."table"`）、`placeholder`（`$n`，1 起始，`< 1` 抛 RangeError）、`literal`、`comparable = postgresComparable`；没有 `keyComparison`。
- 生成的形状（测试钉住）：`INSERT INTO "public"."people" ("id", "name") VALUES ($1, $2)`；乐观并发只把可比的 `expected` 列加进 WHERE：`UPDATE … SET "name" = $1 WHERE "id" = $2 AND "name" = $3 AND "meta" = $4`（json / xml / bytea / unknown 列被跳过）。
- 摘要文案：「插入 "public"."people"（2 列）」「更新 "public"."people"（1 列）」「删除 "public"."people"（键 1 列）」。

## 错误分类（`errors.ts` `classifyError`）

已是 `DriverFault` 的原样放行；否则取 `code` 查表，`driverCode = code`，形如 SQLSTATE（5 位数字 / 大写）时同时填 `sqlState`。

| 条件 | kind | retryable |
|---|---|---|
| `57014`（query_canceled） | `cancelled`；消息含「statement timeout」/「lock timeout」（服务端 `statement_timeout` 到期）→ `timeout` | `timeout` 可重试 |
| `28*` | `auth` | 否 |
| `42501`、`25006`（read_only_transaction） | `permission` | 否 |
| `42P01` `42703` `42883` `42704` `3D000` | `not-found` | 否 |
| `42601`，其余 `42*` | `syntax` | 否 |
| `23*` | `constraint` | 否 |
| `40001` `40P01` `40003`（序列化失败 / 死锁） | `transient` | 是 |
| `08P01` | `protocol` | 否 |
| 其余 `08*`、`57P01`–`57P05`（管理员关停 / 崩溃恢复） | `disconnect` | 否 |
| `0A*`（feature_not_supported） | `unsupported` | 否 |
| `55P03` `55006`（锁不可用 / 对象在使用）、`53*`（资源不足） | `transient` | 是 |
| `ETIMEDOUT` | `timeout` | 是 |
| Node socket 码（`ECONNRESET` `ECONNREFUSED` `EPIPE` `ENOTFOUND` `ERR_SOCKET_CLOSED` `ERR_STREAM_DESTROYED` …） | `disconnect` | 否 |
| TLS 码 / 前缀（`ERR_TLS` `ERR_SSL` `CERT_` `DEPTH_ZERO` `SELF_SIGNED` `UNABLE_TO_VERIFY`） | `disconnect` | 否 |

查表不中：`name === 'AbortError'` / `code === 'ABORT_ERR'` → `cancelled`；`TimeoutError` 或 message 含 timeout → `timeout`（可重试）；message 像「connection terminated / not queryable / server closed the connection / socket」或「SSL / TLS / certificate / self-signed」→ `disconnect`；其余 `unknown`（不可重试）。

## 测试与验证

`pg.d.ts` 自带 `pg` / `pg-cursor` 的最小类型声明，不装 `@types/pg`，这样假客户端测试只会用到驱动被允许调用的那几个方法。

| 文件 | 覆盖 | 打桩方式 |
|---|---|---|
| `test/drivers/postgres-driver.test.ts` | manifest（13 个能力、`minServerVersion`）、codec、dialect、错误分类、编辑、planner、会话、目录 | 脚本化 `QueryRunner`，按 SQL 片段返回固定行（`CATALOG_COLUMN_ROWS` / `CATALOG_INDEX_ROWS` 夹具） |
| `test/drivers/postgres-session.test.ts` | execute / portal / 续取 / 事务 / 取消 / probe / connect；`statement_timeout` 随 `timeouts.statementMs` 设置、0 不设、被拒绝仍建连、续取 portal 打开前置 0 关闭后恢复、57014 按消息分 `timeout` / `cancelled` | `FakeClient` 实现 `PostgresClientLike`（记录 `queries`，可设 `connectGate` / `connectError`）；`fakeCursorFactory` 是内存 portal（首次 read 执行一次，之后切片）；`scriptedKiller` 伪造 killer 对 `pg_stat_activity` / `pg_cancel_backend` 的应答；另有一条按协议消息（parse / bind / describe / execute / close / sync）喂给真实 pg-cursor 的测试 |
| 同文件的合约套件 | `runContractSuite(contribution, { samples: { execute: 'SELECT 1', namespace: ['public'], explain: 'SELECT * FROM t', edit } })`：13 个能力全部 `present` + `supported`，execute / 事务 / 目录 / 例程 / 搜索 / 估计计划 / 会话列表 / 编辑都被实际调用 | 同一个 `FakeClient`，probe 行模拟 17.2 |
| `test/integration/driver-matrix.integration.test.ts` | 真库：连接、probe、`SELECT 1 AS n`、`generate_series(1,5)` 按 2+2+1 续取后同会话复用、目录 namespaces / objects / describe、估计计划、实际计划的树要带 `actualRows`、例程、搜索、会话列表、事务 begin / commit / rollback | 环境变量 `DC_PG14_URL` / `DC_PG17_URL`（`postgres://user:pass@host:port/db`，`ssl: 'disabled'`，目标 PostgreSQL 14 / 17）；未设置时显式 skip 并写明变量名 |
| `test/plan-normalization.test.ts` | PG JSON 树：Nested Loop → Seq Scan / Index Scan，cost 保留 2 位，tables 带索引名 | 直接调 `normalizePostgresPlan` |

`test/edit.test.ts` 只测 SDK 构造器，没有 PostgreSQL 专属用例。

## 已知限制

- **`WITH … SELECT`、`SHOW`、`EXPLAIN`、`INSERT … RETURNING` 不走 portal**：SQL 原样发送，驱动不用 `maxRows` 截断，`hasMore` / `continuation` 恒 false（测试里 `maxRows: 1` 仍返回 3 行）。很大的只读 CTE 结果会整份传回，再由 Host 的结果仓裁剪。
- **一个连接一个游标**：portal 未关时发新 SQL 会被 `DC_CURSOR_ACTIVE` 拒绝（kind `protocol`）；执行新语句、事务控制、probe 都会先关它。
- **取消未确认即作废会话**：killer 拨号 + 取消共 3 s（`CANCEL_TIMEOUT_MS`，不随 Host 配置变）；超时或 `pg_cancel_backend` 返回 false 都会让会话失效。
- **服务端语句超时对挂起的 portal 不适用**：续取 portal 打开期间 `statement_timeout` 必须置 0，这段时间的界限只有 Host 的计时与 `pg_cancel_backend`；`fetchSize` 不使用。
- **表 DDL 是重建的**：只有列、默认值、生成列、identity、NOT NULL、主键；没有 CHECK / UNIQUE / 外键、注释、分区或表级选项。
- **行身份**没有 `ctid` 回退：无主键且没有「完整 + 全列 NOT NULL」唯一索引的表不能编辑。
- **乐观并发有盲区**：`json` / `xml` 列不进比对 WHERE，它们被别人改了不会触发冲突。
- **只认识登记的 OID**：枚举、`money`、几何、范围类型等都是 `unknown` / `opaque`——只读、不可编辑、不可绑定。
- **TLS 只有三档**：`require` 映射为 `ssl: true`（manifest 的说明是「严格校验证书」），没有自定义 CA / 客户端证书字段。
