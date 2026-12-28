# @dsh-data-center/driver-postgres 实现说明

> 产品 `postgres`（PostgreSQL ≥ 12），`pg` + `pg-cursor`，每个会话一条 `pg.Client`。apiVersion 3 深度改造版（方案 §2「PostgreSQL」表）：错误分类、事务三态与保存点、游标续取、notice 缓冲、类型解析、目录深度、会话管理、TLS。接入概念见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)；本文只讲这个包怎么实现。入口 `index.ts` 的 `load` 只认产品 `postgres`，动态 import `runtime.ts`。

## 产品与能力（`manifest.ts`）

| 项 | 值 |
|---|---|
| 驱动 / 产品 | id `postgres`，版本 `1.1.0`；label `{ zh: 'PostgreSQL', en: 'PostgreSQL' }`，`icon: productBadgeIcon('PG', '#336791')`；命名空间一层 `schema` |
| 连接字段 | `host` · `port` · `user` · `database` · `schema`（默认命名空间，`role: 'database'`，默认 `public`）· `ssl`（`disabled` / `prefer` / `require` / `verify-full`，默认 `disabled`）· `sslCa` / `sslCert` / `sslKey`（`kind: 'path'`，非敏感，仅 TLS 未禁用时显示）；秘密槽 `password`（可选） |

| 能力 | limits | 实现方式 |
|---|---|---|
| `query.execute` | — | 扩展协议 `client.query({ rowMode: 'array', queryMode: 'extended', types })`；SQL 原样发送、不改写 |
| `query.cancel` | `{ mode: 'protocol' }` | 第二条连接：先比对 `pg_stat_activity` 的 `md5(query)`，再 `pg_cancel_backend(pid)`（`session.ts` `#doCancel`） |
| `result.continue` | `{ mode: 'cursor' }` | pg-cursor 命名 portal 分批 `read`；没有 `nextResultSet`（见「多结果集」） |
| `transaction.managed` | `{ isolations: ['read-committed', 'repeatable-read', 'serializable'], savepoints: true, readOnlyBegin: true }` | `BEGIN [ISOLATION LEVEL …] [READ ONLY]` / `COMMIT` / `ROLLBACK` / `SAVEPOINT` / `ROLLBACK TO SAVEPOINT`；`status()` 读 ReadyForQuery（`session.ts`） |
| `catalog.browse` / `ddl` / `routines` / `search` | — | `pg_class` / `pg_trigger` / `pg_type` / `pg_sequence` / `pg_partitioned_table` / `pg_constraint` / `pg_index` / `pg_proc`（`catalog.ts`） |
| `planner.estimated` / `analyze` | — | `EXPLAIN (FORMAT JSON)` / `EXPLAIN (ANALYZE, FORMAT JSON)`（`planner.ts`，本次未改） |
| `session.list` / `kill` | `{ modes: ['cancel', 'terminate'] }` | `pg_stat_activity`（含 `wait_event`、`pg_blocking_pids`）；`pg_cancel_backend` / `pg_terminate_backend`（`admin.ts`） |
| `data.edit` | `{ batchInsert: true }` | SDK `buildSimpleEdit` / `buildBatchInsert` + `postgresComparable`（`edit.ts`）；`buildBatch` 是单条多行 `INSERT … VALUES (…), (…)` |

除 `query.execute` / `query.cancel` / `result.continue` / `transaction.managed` 外都带 `minServerVersion: '12'`；真正的版本门禁在 `probe()`（`server_version_num < 120000` → 全部 `unavailable` / `version`）。

## 连接与 TLS（`runtime.ts`）

- `validateConnection`：产品 id、host 非空、port 1–65535、user / database 非空、`schema`（若给出）是字符串、`ssl` 在四档内、三个 PEM 字段是字符串；文件已给出但读不到 → `{ code: 'not-found' }`。未传 `ssl` 时默认 `disabled`（明文）；生产或不可信网络应显式选择 `require` / `verify-full`。
- `connect`：`new pg.Client({ host, port, user, database, password?, ssl, application_name: 'dsh-data-center', connectionTimeoutMillis })` → `SELECT pg_backend_pid()` → `SET statement_timeout`（`timeouts.statementMs`，服务器拒绝则静默放弃）→ `SET standard_conforming_strings = on` → `SET DateStyle = 'ISO, MDY'` → `SET IntervalStyle = 'postgres'` → 只读连接 `SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY` → `SET search_path TO "<schema>"`。命名空间取 `request.namespace[0]`，缺省回退到连接选项 `schema`（Host 的 `defaultNamespace` 也从 `options.schema` 读取）。任一步失败销毁 socket 后抛出分类过的错误。
- TLS 四档按 libpq 语义（`sslOption`）：`disabled → false`；`prefer → { rejectUnauthorized: false }`，握手失败（服务器不支持 SSL、握手被重置、TLS 码）**回退明文重连一次**（`isTlsFailure`；认证失败、拒绝连接不回退）；`require → { rejectUnauthorized: false }`（强制加密，不校验证书）；`verify-full → { rejectUnauthorized: true }`，`sslCa` 给出则用它校验证书链，否则系统信任库，主机名由 Node 校验。`sslCert` / `sslKey` 在任何非 `disabled` 模式下都会随连接发送（客户端证书）。PEM 文件在 `connect` 时读取为文本（`readTlsFile`），读不到 → `unsupported` / `DC_TLS_FILE`。`prefer` 回退后最后的传输（明文）会被记住：后续 killer / 元数据辅助连接沿用同一传输，不会再次对纯明文服务器尝试 TLS。

## 会话与执行（`session.ts`）

- **一条连接一个游标**：pg 客户端同一时刻只有一条活动查询；portal 未关时新 SQL 直接拒绝（`protocol` / `DC_CURSOR_ACTIVE`），不死锁。新 `execute`、事务控制、`probe`、`continuation.close()` 都先关旧 portal；非 portal 的行结果若被截断也持有同一份会话级缓冲 continuation，同样会被下一条语句释放。
- **结果模型（apiVersion 3）**：`execute()` 回 `{ results: [一个结果] }`。有结果列 → `rows`（`columns` / `rows` / `hasMore` / `commandTag` / `warnings`）；没有 → `status`（`commandTag` + `affectedRows` + `warnings`）。
  - **命令标签是服务器原文**：pg 只保留标签首词（`INSERT`），驱动在 `client.connection.on('commandComplete')` 上读 `CommandComplete.text`，所以 `INSERT 0 3`、`SELECT 3`、`TRUNCATE TABLE`、`ROLLBACK` 原样给出；没有监听时退回 pg 的首词，再退回首关键字。`affectedRows` 用 pg 解析出的 rowCount，没有时从标签里取（`COPY 7` → 7）。
  - **游标路径**（`dialect.ts` `cursorStatement`）：`SELECT` / `VALUES` / `TABLE` / `(SELECT …) UNION …`、`WITH … SELECT`，以及 `INSERT|UPDATE|DELETE|MERGE … RETURNING`（含 `WITH … INSERT … RETURNING`）都走命名 portal。切分器（SDK `tokenizeSql`）读不出的文本、没有 `RETURNING` 的 DML、`EXPLAIN` / `SHOW` / DDL 走普通路径。首次 `read(maxRows + 1)`，多出的 1 行是 `hasMore` 的前瞻；`hasMore` 是数据事实，只有 `continuable: true` 才保留 portal。**PostgreSQL 对 `RETURNING` 语句在给出第一行前就已完整执行**（portal strategy ONE_RETURNING），所以截断 / 提前关闭 portal 不会留下半截写入；`RETURNING` 的结果只能是 `rows`，行数在标签里（`INSERT 0 3`），不另给 `affectedRows`。portal 挂起期间服务器还没回 CommandComplete，此时标签取主语句关键字（`WITH … SELECT` → `SELECT`，`INSERT … RETURNING` → `INSERT`）。
  - **续取**（`#fetchContinuation`）：上一页的前瞻行与本批拼接成一页，多出的 1 行成为新前瞻；取尽自动关 portal；**没有活动游标 → `unsupported` / `DC_NO_ACTIVE_CURSOR`（不返回假空结果）**；并发 fetch → `DC_CONTINUATION_BUSY`；`limit <= 0` → `protocol` / `DC_CONTINUATION_EMPTY`。`RowsChunk.warnings` 永远存在（无消息时 `[]`）。`fetchSize` 不参与，`offset` 忽略（不包 `LIMIT/OFFSET`）。
  - **maxRows / maxBytes / maxCellBytes**：portal 路径读取前瞻行，**非 portal 的行结果**也按 `maxRows` 切首批并保留内存尾部供续取。`maxBytes` 按规范 CellValue 的 JSON wire 字节逐行预算，首包与每次 fetch 在下一行越界前停止；未返回的已读行保存在有序 pending 队列，续取不丢行。`maxCellBytes` 在首读与每次 fetch 生效：`text`（含 enum/domain/money 文本）按 UTF-8 字节边界截断并标 `truncated: true`，`bytes` 按字节截断并标 `truncated: true`；`json / jsonb` 保持完整 `raw`。fetch 可收紧本页字节与单格限额；未传时继承游标，不继承上一个已结束游标。
  - **关 portal 有自己的短超时**（`CURSOR_CLOSE_TIMEOUT_MS = 2000`，`closeTimeoutMs` 可调）：挂起的 portal 期间 `statement_timeout` 已置 0，没有服务端界限，所以 `#closePortal` 用 `raceAbort(timeoutMs)` 兜底；超时或关闭失败 → 销毁 socket、会话作废（之后抛 `protocol` / `DC_SESSION_INVALIDATED`，本次抛 `disconnect` / `DC_CURSOR_CLOSE_TIMEOUT`）。`#closeCursor()` 先 `#assertUsable()`，已关闭 / 已作废的会话不会去等一个死 socket；没有游标时直接返回（`continuation.close()` 幂等）。
- **notice 缓冲**：`client.on('notice')` 把服务器 NOTICE / WARNING / INFO / LOG / DEBUG 记进会话缓冲（`noticeDiagnostic`：NOTICE → `notice`，WARNING → `warning`，INFO / LOG / DEBUG → `info`，`code` 进 `code` + `sqlState`）。**语句执行期间到达的归该语句**（`results[].warnings`）；语句之间到达的留给下一条用户语句；函数 / DO 块 / 触发器里的 `RAISE NOTICE` 同样生效；分页读取期间到达的归正在读的那一页（`RowsChunk.warnings`）。失败语句的 notice 丢弃；目录、probe 的内部查询不取走缓冲。**事务控制（`BEGIN` / `COMMIT` / `ROLLBACK` / `SAVEPOINT`）只丢弃该控制语句自身新产生的诊断，之前已缓冲的 notice 保留给下一条用户语句**（事务 facet 没有 warnings 返回通道）。
- **取消**（`#doCancel`）：主连接正忙，取消走第二条连接（`createCancelClient`，拨号超时 `min(connectMs, cancelTimeoutMs)`，沿用最终主连接传输）。`pg_cancel_backend(pid)` 不认语句，所以 killer 先 `SELECT query, md5(regexp_replace(query, E'\\s+', ' ', 'g')), octet_length(query), pg_size_bytes(current_setting('track_activity_query_size')) FROM pg_stat_activity WHERE pid = $1 AND state = 'active'`，与在途语句（`#active[0]`；portal 读取时登记的是 portal 的原 SQL）**按服务器同样的空白归一化全文 md5 比对**（`statementMd5` 不 trim；纯空白拼写差异另有归一化相等分支）。**只有 `octet_length(query) >= track_activity_query_size`（列表确实被截断）时才允许归一化前缀匹配**；较短的不同完整语句即使恰好是目标的前缀也不匹配。不匹配 = 目标已结束，什么都不取消。整个取消限 `cancelTimeoutMs`（默认 3000）；**未确认（超时 / 返回 false / 抛错）→ 会话作废并抛 `disconnect`（`DC_CANCEL_TIMEOUT` / `DC_CANCEL_UNCONFIRMED`），之后调用抛 `disconnect` / `DC_SESSION_INVALIDATED`**。空闲后端不拨号；并发取消合并。
- **超时**：`timeouts.statementMs` → `SET statement_timeout`（服务端界限）；会保持打开的续取 portal 打开前先置 0、关闭后恢复（`#liftStatementTimeout` / `#restoreStatementTimeout`）；cursor 工厂同步抛错也会恢复（不会永久留下 0）。Host 的 `signal` 中止时 promise 立即以 `cancelled` 拒绝，取消在后台进行；取消未确认时按上一条作废会话并抛 disconnect。
- **probe**：版本、`standard_conforming_strings`、`transaction_read_only`、`pg_is_in_recovery()`、`current_schema()` 等；`features = deriveFeatureStates(manifest)`。

## 事务（`session.ts`，`transaction` facet）

- `status()` 是 **ReadyForQuery 驱动的判别联合**：`T` → `{ state:'open', aborted:false }`，`E` → `{ state:'open', aborted:true }`，事务结束则 `{ state:'ended', disposition }`；正常 COMMIT 为 `committed`，服务器对失败事务的 COMMIT 返回 `ROLLBACK` 时为 `rolled-back`，显式 ROLLBACK / ABORT 也为 `rolled-back`，无法解释的结束为 `unknown`，从未进入事务为 `none`。客户端没有 `getTransactionStatus()` 时退回 `transactionEffect` 本地跟踪；手写的 `BEGIN / COMMIT / ROLLBACK TO SAVEPOINT` 同样反映。
- `begin(signal, { isolation, readOnly })`：`BEGIN ISOLATION LEVEL READ COMMITTED | REPEATABLE READ | SERIALIZABLE`、`BEGIN READ ONLY`；`read-uncommitted` / `snapshot` → `unsupported` / `DC_ISOLATION_UNSUPPORTED`（带 `featureId`），不发 SQL。`status().isolation` 回本地记录的开启级别；ReadyForQuery 回到 `I`，或事务经由 SQL `BEGIN` / 上一条 SQL 结束后新开时清空，不会把上个事务的级别带到新事务；手写 `BEGIN ISOLATION LEVEL …` 不会被误报成本地记录的级别。
- `commit()` 回 `{ commandTag }`：**aborted 事务的 COMMIT 服务器回 `ROLLBACK` 标签**（不是错误），驱动如实回 `{ commandTag: 'ROLLBACK' }`；标签既不是 `COMMIT` 也不是 `ROLLBACK` → `disconnect` / `DC_COMMIT_UNKNOWN`。提交时约束违例（延迟检查）等服务端错误原样抛出。
- `savepoint(name)` / `rollbackTo(name)`：名字须匹配 `^[A-Za-z_][A-Za-z0-9_]{0,63}$`（与 Host 一致），否则 `unsupported` / `DC_SAVEPOINT_NAME`、不发 SQL；合法名字引号包裹后发 `SAVEPOINT "sp"` / `ROLLBACK TO SAVEPOINT "sp"`。`ROLLBACK TO` 会清掉 aborted 状态（E → T）。两者都先关 portal。
- 不提供 `RELEASE`（契约里没有）。

## 值与类型（`codec.ts`）

- **查询级类型解析器**（`postgresQueryTypes`）：所有文本格式的值都以**服务器原文**到达——不经 pg 自己的解析（`point` → `{x,y}`、`int8` → number、json → 对象），由 codec 解码；json / jsonb 因此不会 `JSON.parse` 再 `JSON.stringify`，大整数与原文保真。
- 结果列按 OID 定型；内置类型来自 `codec.ts` 的表，**用户类型按需从 `pg_type` 解析**（`session.ts` `#loadTypes`，会话级缓存，元素 / 基类型依赖再查一次）：枚举 → `text`；域 → 基类型的 logicalType（typmod 取 `typtypmod`，解码委托基类型，域数组元素也按基类型解）；复合 / 范围 / 多范围 / 伪类型 → `unknown`，值回 `opaque { reason: 'unsupported-type' }`；其它基类型（`money`、`point`、`tsvector`、`regclass`…）→ `text`。**portal 挂起期间（主客户端忙）通过惰性辅助连接 `createLookupClient` 查 pg_type / pg_attribute**，首块就给出正确类型与 `source`，不会固化 `oid:<n>` / opaque；辅助连接拨号失败时才退回内置类型并在 portal 完成后重试解析。辅助连接与会话一起关闭。

| 原生类型 | LogicalType | CellValue | 要点 |
|---|---|---|---|
| `int8` | `integer` | `int64`（字符串） | 不丢精度；`int2` / `int4` / `oid` / `xid` / `cid` 解成 `number` |
| `numeric` | `decimal` | `decimal` + `scale` | 字符串原样；`NaN` → `opaque` |
| `float4` / `float8` | `number` | `number`；`NaN` / `Infinity` / `-Infinity` → `float-special` | 绑定时也按 PostgreSQL 的 float8 拼写发文本 |
| `bool` / `bytea` / `text` / `varchar` / `bpchar` / `name` / `xml` / `uuid` / `inet` / `cidr` / `macaddr` / `macaddr8` / `bit` / `varbit` / `pg_lsn` | 各自 | `bool` / `bytes` / `text` | |
| `date` / `time` / `timetz` / `timestamp` / `timestamptz` / `interval` | 各自 | `temporal` | 微秒精度保留；连接时固定 `DateStyle='ISO, MDY'` / `IntervalStyle='postgres'`，`timestamptz` 的偏移规范为 `±HH:MM`（按会话 TimeZone）；`timetz` 仍映射 `time` |
| `json` / `jsonb` | `json` | `json { raw }` | 服务器原文；绑定时 `raw` 原样作为文本参数 |
| 数组（`_int4`、`_text`、`_jsonb`、`_mood`…） | `array` | `array` + `elementType` | `parsePgArrayLiteral` 解析 PG 数组字面量，元素按元素类型解码 |
| 枚举 / 域 / `money` / `point` / 其它基类型 | `text` | `text` | `money` 保留服务器文本（含货币符号 / 千分位，受 `lc_monetary` 影响） |
| 复合 / 范围 / 多范围 / 伪类型 | `unknown` | `opaque { reason: 'unsupported-type' }` | 只读、不可编辑、不可绑定 |

- **列元数据**：RowDescription 的 typmod → `numeric(p,s)` 的 `precision` / `scale`（含 PG15+ 的有符号 11 位 `scale`，如 `numeric(5,-2)`）、`varchar(n)` / `bpchar(n)` / `bit(n)` 的 `length`、`timestamp(p)` / `time(p)` 的 `precision`（`typmodBounds`）；`tableID` / `columnID` → `source { namespace, table, column }`，名字由 `pg_attribute` + `pg_class` 按表缓存（`#loadSources`，查询失败不固化空表，下次重试；拿不到省略）。表达式列没有 `source`。
- `encodeCell`：`int64` / `decimal` 以字符串绑定；`bytes` → `Buffer`；`json` → 原文；`array` → PG 数组字面量；`float-special` → `'NaN'` / `'Infinity'` 文本。**不可绑定值抛 `DriverFault`**：opaque（含数组里的 opaque）→ `unsupported` / `DC_OPAQUE_PARAMETER`；非有限 number、非法 int64 / decimal 文本 → `data` / `DC_BAD_PARAM`；不再静默绑成 NULL。
- `literal`（预览 / INSERT 导出）：标准字符串用 `''` 转义；会话 `standard_conforming_strings=off` 时用 `E'…'` 并自行双写反斜杠。`session.dialect` 与 `session.authoring` 都是会话级视图；连接强制 on，`SET / RESET / DISCARD / CALL / DO / EXECUTE / set_config()` 等可能改动 GUC 的语句返回前会回读真实值。回读失败抛 `protocol / DC_LEXICAL_CONTEXT_UNKNOWN` 并作废会话，不保留陈旧 profile。`bytes` → `decode('<hex>', 'hex')`；数组 → 引号包裹的 `{"1","a b"}`；`opaque`、含 opaque 元素的数组、非有限 `number` → `undefined`（不抛异常，导出写 NULL 并计数）。`json` 完整 `raw` 不截断。

## 目录（`catalog.ts`）

所有 SQL 参数化绑定 schema / 名称 / 模式 / 限制值，只有固定文本拼接。

| 方法 | 查什么 |
|---|---|
| `namespaces` | `pg_namespace`（排除 `pg_catalog` / `information_schema` / `pg_toast%` / `pg_temp%`），`isDefault` = `nspname = current_schema()` |
| `objects({ kinds })` / `search(text, …, { kinds })` | 一条语句列全部对象：关系（`r` / `p` → table，`v` → view，`m` → materialized-view，`f` → foreign-table，`S` → sequence）、触发器（`pg_trigger` 非 internal，`details: { table, timing, event, enabled, function }`，时机 / 事件由 `tgtype` 位算出）、用户类型（`pg_type` 的 `e` / `d` / `c` / `r` / `m`，排除关系的行类型，`details: { type: enum|domain|composite|range|multirange, base?, labels? }`）。分区表 `details.partition = { strategy: RANGE|LIST|HASH, key }`，子分区 / 继承表 `details: { isInherited: true, parent }`，序列 `details: { dataType, start, increment, min, max, cache, cycle, ownedBy }`，外部表 `details: { server, options }`；表 / 视图带 `comment`（`obj_description`）与 `rowsEstimate`（`reltuples`，序列不给）。`search` 的 `kinds` 条件与 `name ILIKE $2` 同在 SQL 层，**先按 kinds 过滤再 `LIMIT`**（封顶 1000），所以不会被其它 kind 的命中挤掉；`objects` 的 kinds 同样进入 SQL |
| `describe` | 头：`pg_class`（`relkind ∈ r, p, v, m, f`；找不到 → `not-found` / `DC_OBJECT_NOT_FOUND`）。列：`format_type` 作 nativeType，`typtype` 决定 logicalType（枚举 → text，域取基类型），`attnotnull` / `attgenerated` / `attidentity`，typmod → `precision` / `scale` / `length`，`col_description` → `comment`，`pg_get_expr(adbin)` → `defaultValue`（identity / 生成列不给）。索引：`indkey` + `indoption` 展开，方向由 `indoption` 位 0 决定（`pg_get_indexdef` 的单列形式不含 DESC），表达式列用其定义文本。外键：`confdeltype` / `confupdtype` → `onDelete` / `onUpdate`（`CASCADE` / `SET NULL` / `SET DEFAULT` / `RESTRICT`，默认的 `NO ACTION` 省略）。`checkConstraints`：`pg_constraint contype = 'c'` + `pg_get_constraintdef`。`triggers`：`tgtype` 位 → `BEFORE` / `AFTER` / `INSTEAD OF` + `INSERT OR UPDATE …`。`partition`：分区表的 `partstrat` + `pg_get_partkeydef`（子分区不给）。`rowIdentity`：主键 → 完整且全列 NOT NULL 的唯一索引 → `none` |
| `ddl` | 视图 / 物化视图 `pg_get_viewdef`；表由列 + `pg_attrdef` 拼出（`DEFAULT` / 生成列 / identity / `NOT NULL` / 主键），**并补 `pg_get_constraintdef` 的 UNIQUE / CHECK / FK / EXCLUDE 与非约束索引 `pg_get_indexdef`**；外部表补 `SERVER … OPTIONS (…)`；分区父表补 `PARTITION BY …`；分区子表输出 `CREATE TABLE … PARTITION OF … FOR VALUES …`；**触发器 `pg_get_triggerdef`**；**序列**由 `pg_sequence` 拼 `CREATE SEQUENCE … AS … INCREMENT BY … START WITH … MINVALUE … MAXVALUE … CACHE … [NO] CYCLE`；**类型**：枚举 `CREATE TYPE … AS ENUM (…)`、复合 `CREATE TYPE … AS (…)`、域 `CREATE DOMAIN … AS base [DEFAULT] [NOT NULL] [CONSTRAINT … CHECK …]`、范围 `CREATE TYPE … AS RANGE (subtype = …)`、多范围返回其所属范围的 DDL（自身由范围自动创建）。非关系对象按 `ref.kind`（或依次 trigger → sequence → type）按名查找；**显式 `ref.kind` 必须先匹配**，同名表不会遮住 trigger / type 等 |
| `routines` | `pg_proc`（`prokind ∈ f, p`；聚合 / 窗口函数不列），`signature` = `pg_get_function_identity_arguments`（含参数名） |
| `routineSource` | `ref.name` 可写 `name(signature)`：签名按 **identity arguments 归一化**比较（`normalizeSignature`：小写、去空白、去参数名与 `OUT` / `INOUT` / `VARIADIC`；`add(INTEGER, integer)` = `add(a integer, b integer)`）。唯一匹配才返回 `pg_get_functiondef` 源码，返回的 `ref.name` 是实际匹配的 `name(signature)`；无签名且只有一个同名例程时直接匹配；**多个匹配或零匹配 → `not-found`**，message 列出候选 `Candidates: add(a integer, b integer), add(a text, b text).`。`kind: 'package'` 对 PostgreSQL 不适用（不列） |

## 服务器会话（`admin.ts`）

- `list`：`pg_stat_activity`（`backend_type = 'client backend'`）。`id` = pid、`user`、`host`、`namespace` = datname、`command` / `state`、`elapsedSeconds`、`statement`、`self`；**`waitEvent`** = `wait_event_type:wait_event`（如 `Lock:transactionid`、`Timeout:PgSleep`，活动且未等待时省略）；**`blockedBy`** 只对 `wait_event_type = 'Lock'` 的会话再查一次 `pg_blocking_pids(pid)`（int[] 文本 → string[]），没有权限时省略。
- `kill(id, { mode })`：`cancel` → `SELECT pg_cancel_backend($1)`（停掉正在跑的语句，会话仍可用）；`terminate` → `pg_terminate_backend($1)`（结束会话，对方收到 57P01）。两者都拒绝自己的 pid（`permission` / `DC_SELF_KILL`，不发 SQL）；id 不是正整数 → `unsupported` / `DC_INVALID_SESSION_ID`；服务器回 false（pid 已不存在 / 无语句可取消）→ `not-found` / `DC_SESSION_NOT_FOUND`。

## 错误分类（`errors.ts`）

`classifyFault` 把原生错误变成 `DriverFault`（`cause` 保留原错误，驱动内部抛它）；`classifyError`（`ProductRuntime`）回**纯对象** `DriverError`；已是 `DriverError` 的值原样放行。服务端错误的 `hint` / `column` / `constraint` / `table` / `position`（正整数）进 `details`。

| SQLSTATE / 条件 | kind | retryable |
|---|---|---|
| `28*`（`28P01` 密码错误等） | `auth` | 否 |
| `42501`、`25006`（只读事务）、`25001` | `permission` | 否 |
| `42P01` / `42P02` / `42703` / `42704` / `42883` / `3D000` / `3F000` / `P0002` | `not-found` | 否 |
| 其余 `42*`（`42601` 语法错、`42P07` 重名…）、`08P01`（协议违例） | `syntax` | 否 |
| `23*`（`23505` / `23503` / `23502` / `23514`）、`P0004` | `constraint` | 否 |
| `22*`（`22P02` / `22012` / `22001` / `22003` / `22007`…）、`25*`（其余，含 **`25P02` aborted 事务**、`25P01`）、`2B*`、`0B*`、`3B*`（保存点）、`P0001` / `P0003`、`HV*` / `HW*`、`42804` | `data` | 否 |
| `25P03` / `25P04`（idle_in_transaction / transaction_timeout，FATAL 断开会话） | `disconnect` | 否 |
| `57014` 消息含 `statement timeout` / `lock timeout` | `timeout` | 是 |
| `57014`（用户取消） | `cancelled` | 否 |
| `40*`（`40001` 序列化失败、`40P01` 死锁）、`53*`（资源不足、`53300` 连接数）、`54*`、`55*`（`55P03` 锁、`55006`）、`57P03`（服务器启动中）、`58*`、`XX*`、`F0*` | `transient` | 是 |
| `08*`（`08006` / `08000`…）、`57P01` / `57P02` / `57P04` / `57P05`（关停 / 崩溃 / 库被删 / 空闲超时） | `disconnect` | 否 |
| `0A000` | `unsupported` | 否 |
| 其它形如 SQLSTATE 的码 | `data`（带服务端码的错误**永远不是 `unknown`**） | 否 |
| Node socket 码（`ECONNRESET` `ECONNREFUSED` `EPIPE` `ENOTFOUND` …）、TLS 码 / 消息 | `disconnect` | 否 |
| `ETIMEDOUT`、`TimeoutError`、消息含 timeout | `timeout` | 是 |
| `AbortError` / `ABORT_ERR` | `cancelled` | 否 |
| 无任何码的普通 Error | `unknown` | 否 |

规则来自 SDK `classifyBySqlState` 的公共表 + 本包覆盖（`PG_EXACT` / `PG_CLASSES`），与 `test/drivers/postgres-samples.ts` 的样本表锁定。驱动从 `execute` / facet 抛出的已是 `DriverFault`（Host 的 `classifyError` 直接放行）。

## 多结果集（评估结论：不提供）

PostgreSQL 的扩展协议一次 Execute 只有一个结果集；没有 SQL Server 式的 `CALL` 多结果集。`CALL` 返回多个 `refcursor` 时得到的是一行游标名，游标只在事务内存活，需要逐个 `FETCH`——那是独立语句而不是同一语句的下一个结果集；`DO` 块不能返回结果集。因此 `result.continue` 的 limits 不加 `nextResultSet`，`continuation.next` 不提供。

## 测试与验证

- `test/drivers/postgres-samples.ts`：合约套件 v3 的两张样本表——`errorSamples` 53 条（28P01 / 28000 / 42501 / 25006、42601 / 42P01 / 42P02 / 42703 / 42704 / 42883 / 3D000 / 3F000、23505 / 23503 / 23502 / 23514、22P02 / 22001 / 22012 / 22003 / 22007 / 25P02 / 25P01 / 25P03 / 25P04 / 3B001 / P0001 / P0002、57014 三种、40001 / 40P01 / 55P03 / 55006 / 57P03 / 53300 / 53200 / 54000 / XX000、08006 / 57P01 / 57P02 / 53999 / 08P01、0A000，以及 ECONNRESET / ECONNREFUSED / ETIMEDOUT / TLS / AbortError / 无码错误；用 `{ code, message, hint, position, constraint, table, column, severity }` 伪造）和 `lexicalSamples` 66 条（`E'a\'; DELETE …'` / `e'a\'; DELETE …'`、`$$…$$` 与 `$tag$…$tag$`、嵌套块注释、`'a;b'`、`"a;b"`、`--` 与 `5--3`、`DO $$ … $$`、`CREATE FUNCTION … AS $$ … $$`、`$body$` 触发器函数、`BEGIN ATOMIC`、`CREATE TRIGGER … EXECUTE FUNCTION`、`COPY … FROM stdin;`、`WITH … RETURNING`、`CASE WHEN … END`、`ARRAY[…]`、`'{a;b}'::text[]`、`COMMENT ON … IS 'a;b'`、`CREATE INDEX … USING gin ((lower(col)))`、多行、尾部无 `;`、连续 `;`、只有注释 / 空白等）。
- `test/drivers/postgres-driver.test.ts`（21 项）：manifest（schema 默认命名空间字段、四档 ssl、PEM 字段、`data.edit.limits.batchInsert`）、authoring + 词法样本表、注册、codec（标量 / 数组 / 用户类型 / typmod / 负 scale / 域数组 / maxCellBytes / 编码拒绝）、dialect（`cursorStatement` / `cursorPlan`、opaque 数组 / 非有限 number 的 `literal`、`standard_conforming_strings=off` 的 E-string）、错误样本表 + details + TLS 判定、编辑（含 `buildBatch`）、planner（参数绑定与选项）、会话管理（cancel / terminate / waitEvent / blockedBy）、目录（describe 全字段、分区 / 外部表、DDL 的 SERVER/PARTITION/约束/索引、kind 先过滤后 LIMIT、multirange、`ref.kind`、绑定、例程签名）。
- `test/drivers/postgres-session.test.ts`（33 项）：portal 续取、`WITH … SELECT` / `RETURNING` 走 portal、关 portal 超时作废、notice 缓冲（事务控制保留先前缓冲）、pg-cursor 适配器、wire 标签不被目录查询覆盖、typmod / source 缓存（失败不固化空表）、挂起 portal 经辅助连接解析用户类型 / source、事务三态 / ROLLBACK 标签 / 保存点 / 隔离级别（SQL COMMIT/BEGIN 后不陈旧）、取消 md5 与真截断前缀匹配、未确认 cancel 抛 disconnect、probe、连接与四档 TLS、`prefer` 回退（killer 也用明文）、PEM 文件、statement_timeout、maxCellBytes 首读/fetch、非 portal 行结果的有界续取、cursor 同步失败恢复 timeout、合约套件（带两张样本表）。全部用 `FakeClient`（`emit('notice' | 'commandComplete')` 可模拟协议消息）与内存 portal，不需要环境变量。
- `test/integration/driver-matrix.integration.test.ts`（`DC_PG17_URL`）：9 条 PostgreSQL 17 深层真库用例（另有通用的 connect/probe 一条）——aborted 事务 commit → ROLLBACK 与保存点 / 隔离 / 只读 / SQL 切换后 isolation 不陈旧；NOTICE 缓冲；`WITH … SELECT` / `RETURNING` 续取与原文标签；时间精度 / IEEE 特殊值 / JSON 原文 / 用户类型 / typmod / source / 域数组；错误分类矩阵（22P02 / 23505 / 42P01 / 42501 / 40001 / 57014 / 25P02 / 0A000 / 28P01，另 22012 / 42703 / 42601 / 23514 / 23503）；kill 两模式（cancel 一个 `pg_sleep` 后端、terminate 另一个自建连接）+ waitEvent + blockedBy；目录（触发器 / 序列 / 类型 / 多范围 / 分区 / 外部表、describe 全字段、例程签名、DDL 约束/索引/SERVER/PARTITION、search kind 先过滤后 LIMIT）；maxCellBytes 首读/fetch 与挂起 portal 的 enum 解析；`standard_conforming_strings` 会话 dialect 与参数化/带选项 EXPLAIN。对象放在 `dc_s3` schema，每次重建。

## 已知限制

- 一个连接一个游标；portal 未关时其它 SQL 被 `DC_CURSOR_ACTIVE` 拒绝（会先关再执行的情况除外）。
- 取消未确认（`CANCEL_TIMEOUT_MS` 3 s，不随 Host 配置变）抛 `disconnect` 并作废会话；关 portal 超过 2 s 同样作废（之后调用抛 `disconnect` / `DC_SESSION_INVALIDATED`）。
- 续取 portal 打开期间 `statement_timeout` 置 0，这段的界限只有 Host 计时与 `pg_cancel_backend`；`fetchSize` 不使用。
- `money` 保留服务器文本（含货币符号），不是 `decimal` 单元格；复合 / 范围类型只读。
- 挂起 portal 的 `source` / 用户类型经辅助连接解析；若辅助连接不可用，首块退回 `oid:<n>` / opaque，取尽后的下一条语句补上缓存。
- `routineSource` 的签名比较只忽略大小写、空白、参数名与模式，不解析类型别名（`int` ≠ `integer`）。
- 乐观并发有盲区：`json` / `xml` 列不进比对 WHERE（没有 `=` 运算符）。
- 没有多结果集（见上），`COPY … FROM stdin` / `TO STDOUT` 只能作为普通语句发送，不带数据流。
