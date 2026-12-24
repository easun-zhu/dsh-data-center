# @dsh-data-center/driver-mysql 实现说明

> 两个产品：`mysql`（MySQL 5.7 / 8.x）与 `oceanbase-mysql`（OceanBase MySQL 兼容模式），都用 `mysql2`（`^3.27.0`）经 MySQL 协议连接；每个会话是一条独立的 `mysql.createConnection`，没有连接池。驱动 id `mysql2`，apiVersion 2，版本 `1.0.0`（`manifest.ts`）。包骨架与 SDK 契约见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)。

## 产品与能力

| 产品 id | label | icon | 与另一产品的差异（`profiles.ts`） |
|---|---|---|---|
| `mysql` | MySQL 数据库 | `MY` `#00758F` | `analyzeGate: version [8, 0, 18]`：`EXPLAIN ANALYZE` 先按版本号门禁 |
| `oceanbase-mysql` | OceanBase（MySQL 模式） | `OB` `#0A6EBD` | `analyzeGate: probe`：版本前缀不能当能力，只靠实跑探测 |

两者共用 `authoring`、`features`、连接字段与全部运行时代码；`defaultOptions` 都是 `{ port: 3306, tls: 'prefer' }`（`profiles.ts`、`manifest.ts`）。13 个能力全部声明可用（`manifest.ts` `declaredFeatures()`）：

| 能力 id | 声明 / limits | 实现 |
|---|---|---|
| `query.execute` | ✅ | `conn.execute(sql, values)`；文本协议 `conn.query` 兜底（见下） |
| `query.cancel` | ✅ `mode: protocol` | 另开一条连接，核对 `PROCESSLIST.INFO` 后 `KILL QUERY <threadId>`（`session.ts` `#killQuery`） |
| `result.continue` | ✅ `mode: offset` | 重跑原语句 `LIMIT n+1 OFFSET k`，没有服务器游标（`session.ts` `#fetch`） |
| `transaction.managed` | ✅ | 文本 `BEGIN / COMMIT / ROLLBACK`；`inTransaction` 读 `@@session.in_transaction` |
| `catalog.browse` | ✅ | `information_schema.SCHEMATA / TABLES / COLUMNS / STATISTICS / KEY_COLUMN_USAGE` |
| `catalog.ddl` | ✅ | `SHOW CREATE TABLE / VIEW` |
| `catalog.routines` | ✅ | `information_schema.ROUTINES` + `SHOW CREATE PROCEDURE / FUNCTION`；probe 用 `SELECT ROUTINE_NAME … LIMIT 1` 探权限 |
| `catalog.search` | ✅ | `TABLES UNION ALL ROUTINES` 做 `LIKE ? ESCAPE '!'` |
| `planner.estimated` | ✅ | `EXPLAIN FORMAT=JSON` 解析成树；服务器不支持该格式时退回 `EXPLAIN` 文本 |
| `planner.analyze` | ✅ | `EXPLAIN ANALYZE <sql>` 的树形文本解析成树（估计行 / 实际行 / 实际耗时 / 成本） |
| `session.list` | ✅ | `information_schema.PROCESSLIST` |
| `session.kill` | ✅ | 另开连接 `KILL <id>`；拒绝结束自己 |
| `data.edit` | ✅ | SDK `buildSimpleEdit` + MySQL 方言 hooks |

## 连接

| 字段 | 必填 | 默认 | 说明（`manifest.ts` / `config.ts`） |
|---|---|---|---|
| `host` | 是 | `localhost` | 给了就必须是非空字符串 |
| `port` | 否 | `3306` | 1–65535 的整数 |
| `user` | 是 | | |
| `database` | 否 | | 可留空；留空时 SQL 标签要先在工具栏选库才能执行（`namespaces[0].required: true`，否则服务器报 `ER_NO_DB_ERROR`） |
| `tls` | 否 | `prefer` | `disabled` 不设 `ssl`；`prefer` → `{ rejectUnauthorized: false }`（请求 TLS，不校验证书）；`require` → `{ rejectUnauthorized: true }`（`config.ts` `sslForTls`） |
| `password` | 秘密槽，可选 | | 来自 `secrets.password` |

- `validateConnection`（`config.ts` `validateConnectionInput`）：`productId` 必须与本运行时一致；`options` 是对象；`host` 若给须非空字符串；`port` 整数 1–65535；`user` 必填；`database` 若给须是字符串；`tls` 三选一；`password` 若给须是字符串。纯静态检查，不做网络探测。
- `connect`（`runtime.ts` `connectWithSignal`）：`resolveConnectConfig` 把 `options + secrets + timeouts + access + namespace` 拼成 `MysqlConnectConfig`，`connectionOptionsFor` 再生成 mysql2 选项：`multipleStatements: false`、`namedPlaceholders: false`、`jsonStrings: true`（JSON 文本与 SQL NULL 可区分）、`supportBigNumbers + bigNumberStrings`（BIGINT 以字符串回来）、`dateStrings`（不做时区换算）、`rowsAsArray`，以及 `flags: ['FOUND_ROWS']`——`CLIENT_FOUND_ROWS` 让 `affectedRows` 报「匹配行」而非「改动行」，否则命中乐观 WHERE 但写入相同值的 UPDATE 会被误判为冲突（`config.ts` 注释）。
- 超时与信号：`connectTimeout` 取 `timeouts.connectMs`（非法则 10 000）；拨号用 `raceAbort(mysql.createConnection(...), signal, { onLate })`，调用方不再等待后迟到的连接被 `destroy`（`runtime.ts`）。`timeouts.statementMs`（`config.ts` `statementMs`，> 0 才生效）在 `initialize()` 里变成服务端界限：`mysql` 产品 `SET SESSION max_execution_time = <ms>`（`session.ts` `#applyStatementTimeout`，`profiles.ts` `statementTimeout: 'max_execution_time'`），顶层 SELECT 超时时服务器自己以 3024 `ER_QUERY_TIMEOUT` 结束（归 `timeout`），不依赖 KILL QUERY 的二次连接；DML / DDL / CALL 不在它的覆盖内，仍靠 Host 计时后取消。MariaDB / 5.7.8 之前没有该变量（`ER_UNKNOWN_SYSTEM_VARIABLE`）或没权限时静默放弃，不使建连失败；`oceanbase-mysql` 不设置（OB 的超时变量未实测）。probe 的 `facts.statementTimeout` 报 `server` / `host`。
- 只读：`access === 'read-only'` 时 `initialize()` 执行 `SET SESSION TRANSACTION READ ONLY` 并回读 `@@session.transaction_read_only`，为 1 才算验证通过（`session.ts` `#establishReadOnly`）；probe 再确认一遍，`facts.readOnlyEnforcement` = 只读且已验证 ? `server` : `policy-only`。
- namespace：目标的命名空间就是物理连接打开的库——`namespace[0]` 非空时覆盖 `options.database` 作为 mysql2 的 `database`，不发 `USE`；多于一层报 `protocol`（`config.ts` `resolveConnectConfig`）。

## 会话与执行

- **物理会话模型**：一个 `MysqlSession` 持有一条 mysql2 连接，语句在它上面串行发出；`#active` 队列记录在途语句，队首就是服务器正在执行的那条。`KILL QUERY` 与 `KILL <id>` 走临时的第二条连接，用完 `closeWithGrace(end, destroy, 250)` 关闭。连接 `error` 事件、或任一调用被归类为 `disconnect / protocol`，会话标为 `#broken`，之后所有调用抛 `disconnect`（`session.ts` `#track`、`#assertOpen`）。
- **execute**：先清掉上一条续取游标。无参数且首关键字（跳过注释）是 `SELECT / VALUES / TABLE` 的语句（`sql.ts` `isPaginateCandidate`）被包成 `SELECT * FROM (<sql>) AS \`dc_page\` LIMIT maxRows+1 OFFSET offset`（`sql.ts` `paginateRead`，去掉尾部 `;`），多出的 1 行决定 `hasMore`，`rows` 切到 `maxRows`；`continuation = hasMore && request.continuable`，为真时记下游标 `{ sql, columns, offset: offset + rows.length }`。包装被拒（`ER_PARSE_ERROR / ER_SYNTAX_ERROR / ER_WRONG_USAGE`，`errors.ts` `isWrapRefusal`）就原样执行、不截断。非分页候选（`SHOW`、DML、`EXPLAIN`、`WITH`、以 `(` 开头、带参数）直接 `conn.execute(sql, values)`，不设上限、`hasMore: false`。返回非结果集（OK 包）时 `affectedRows ?? 0`、`insertId: String(insertId ?? '0')`。`params` 经 `valueCodec.encode` 后作为 `values` 绑定（`?` 占位）；无参数却遇 `ER_UNSUPPORTED_PS`（1295，`errors.ts` `isUnsupportedPreparedError`）改走文本协议 `conn.query`。每次调用都包在 `raceAbort(signal)` 里，signal 先触发时调 `cancel('target-invalidated')`（`#track`）。
- **续取（offset）**：`fetch` 用 `paginateRead(cursor.sql, maxRows, cursor.offset)` 重跑，`LIMIT maxRows+1`；重跑结果的列 `name / nativeType / logicalType` 与首屏不一致 → `protocol DC_CURSOR_COLUMNS_CHANGED`；取到 `!hasMore` 清游标；任何错误都清游标；没有游标时 `unsupported DC_NO_CURSOR`。每页都重跑整条语句，没有 `ORDER BY` 时顺序不保证——驱动不做补救，提示由 Client 按 `limits.mode = offset` 显示（`ResultGrid.tsx`）。
- **取消**：`cancel()` 无在途语句 → `idle`；当前这条已确认取消过 → 直接返回；已有取消在进行 → 等它；否则 `#killQuery`：取 `conn.threadId`，另开连接先 `SELECT INFO FROM information_schema.PROCESSLIST WHERE ID = ?`，用 SDK `sameStatement`（空白归一、比前 100 字符）与队首语句快照比对，**只有一致才 `KILL QUERY <threadId>`**——开连接需要时间，期间目标语句可能已结束、连接已在跑下一条，盲目 KILL 会杀错（`session.ts` 注释）。比对不上 → `already-finished`，不杀；任何失败 → `failed` 并 `destroy` 主连接作废会话。服务器对被杀语句报 `ER_QUERY_INTERRUPTED`（1317），`errors.ts` 归为 `cancelled`；确认取消后会话继续可用。`lastCancelOutcome` 暴露给测试。
- **probe**（`session.ts`）：`SELECT VERSION()`；`@@sql_mode` 含 `NO_BACKSLASH_ESCAPES` → `facts.stringEscapes = standard`，否则 `backslash`（读取失败且非致命 → `unknown`）；只读回读见上。三项实跑探测，结果覆盖 manifest 声明（`deriveFeatureStates(declaredFeatures(), overrides)`），其余能力沿用声明：

  | 能力 | 探测 | 门禁与 reason |
  |---|---|---|
  | `planner.estimated` | `EXPLAIN FORMAT=JSON SELECT 1`，失败再试 `EXPLAIN SELECT 1` | 两次都失败才降级：权限 / 认证错 → `privilege`；不支持 / 语法错 → `unsupported`；其它 → `probe-failed` |
  | `planner.analyze` | `mysql`：版本 < 8.0.18 直接 `version`；否则（含 `oceanbase-mysql`）实跑 `EXPLAIN ANALYZE SELECT 1` | 同上映射；probe 被取消 → `probe-failed` |
  | `catalog.routines` | `SELECT ROUTINE_NAME FROM information_schema.ROUTINES LIMIT 1` | 权限错 → `privilege`；introspection 缺失类错误码（`errors.ts` `isIntrospectionUnavailable`）→ `unsupported`；同时记 `#routinesAvailable = false`，`search` 退回只搜表 |

- **事务**：`begin / commit / rollback` 就是发文本 `BEGIN / COMMIT / ROLLBACK`，同时维护本地镜像 `#manualInTransaction`。`inTransaction()` 优先 `SELECT @@session.in_transaction`（MySQL 5.7+、MariaDB、OceanBase 有；代理或老服务器报 `ER_UNKNOWN_SYSTEM_VARIABLE` 等，`session.ts` `isInTransactionUnavailable`），一旦判定不可用就**永久**改用本地镜像，两者不混合。镜像由 `execute` 后的 `mysqlTransactionEffect(sql)`（`sql.ts`）更新：SDK 共用规则（`BEGIN / START TRANSACTION` 开、`COMMIT / ROLLBACK` 结、`AND CHAIN` 再开、`ROLLBACK TO SAVEPOINT` 不变、`SET autocommit = 1` 结）+ MySQL 特例：`XA / USE / SAVEPOINT / RELEASE` 不变；`START` 不带 `TRANSACTION`（`START SLAVE / REPLICA`、`GROUP_REPLICATION`）视为结束；隐式提交关键字 `ALTER CREATE DROP RENAME TRUNCATE GRANT REVOKE ANALYZE OPTIMIZE REPAIR CHECK FLUSH LOCK UNLOCK`，但 `CREATE / DROP TEMPORARY TABLE` 不算。

## 值与类型

- **线路类型**（`codec.ts` `TYPE_INFO`，mysql2 `Types` 码）：`DECIMAL`→`decimal`；`TINYINT / SMALLINT / MEDIUMINT / INT / BIGINT / YEAR / BOOL`→`integer`；`FLOAT / DOUBLE`→`number`；`DATE / TIME / DATETIME / TIMESTAMP`→对应 temporal；`VARCHAR / CHAR / ENUM / SET`→`text`；`BIT`、`BLOB` 家族、`GEOMETRY`→`bytes`；`JSON`→`json`；`NULL / TYPED_ARRAY / INVALID`→`unknown`。charset 63（binary）、或 charset 未知时带 `BINARY` flag 的 `VARCHAR / CHAR` 改判 `BINARY / VARBINARY`→`bytes`，带 `ENUM / SET` flag 的除外。`nullable` 取反 `NOT_NULL` flag，`identity` 取 `AUTO_INCREMENT` flag；线路字段推不出 `generated`（恒 `false`）；`ordinal` 从 0 起。
- **目录类型**（`logicalTypeForDataType`，按 `DATA_TYPE`）：`json`；整数族含 `year`→`integer`；`decimal / numeric / dec / fixed`→`decimal`；`float / double / real`→`number`；二进制族含 `bit` 与几何类型→`bytes`；日期时间→temporal；其余→`text`。`COLUMN_TYPE` 不参与判断，所以 `bigint(20) unsigned`、`tinyint(1)` 都是 `integer`。`EXTRA` 含 `VIRTUAL GENERATED / STORED GENERATED`（或 `VIRTUAL / PERSISTENT`）才是生成列；`DEFAULT_GENERATED` 是表达式默认值，不算（`isGeneratedExtra`）。`describe` 里 `editable = !generated && logicalType !== unknown`，`identity` 看 `EXTRA` 含 `auto_increment`。
- **decode**：整数一律 `int64` 字符串（bigint、number 截断、数字字符串）；DECIMAL 文本原样保留（`'123.4500'`）；`json` 列把文本 `JSON.parse`，失败则当字符串；二进制列接受 `Buffer / Uint8Array / ArrayBuffer / string(utf8)`；`Date` 转 ISO 字符串；无法归类→`opaque`，不从 `hex:` 之类前缀猜类型。
- **encode**：`bool`→`1 / 0`；`int64`、`decimal` 以字符串绑定（不丢精度）；`bytes`→`Buffer`；`json / array`→JSON 字符串；`opaque`→其 `display` 文本（这里不抛错）。
- **literal**（`dialect.ts`）：字符串按 MySQL 规则转义 `\0 \n \r \x1a`（`\Z`）与反斜杠，再用 `''`；`bytes`→`X'HEX'`（大写）；`bool`→`TRUE / FALSE`；`json / array`→转义后的 JSON 文本；`opaque` 抛错。占位符固定 `?`，标识符用 `` ` ``。

## 目录（catalog）

- `namespaces`：`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME`，默认库标 `isDefault`。
- `objects`：`information_schema.TABLES`（`TABLE_TYPE`、`TABLE_ROWS`、`TABLE_COMMENT`）；`BASE TABLE / TABLE`→`table`、含 `VIEW`→`view`、其它→`other`；`comment` 来自 `TABLE_COMMENT`，`rowsEstimate` 来自统计列 `TABLE_ROWS`（估算，不 count）。
- `describe`：表头查 `TABLES`（缺失→`not-found DC_OBJECT_NOT_FOUND`，数据错误而非会话故障）；列查 `COLUMNS`（`IS_NULLABLE / COLUMN_TYPE / DATA_TYPE / EXTRA`，按 `ORDINAL_POSITION`）；索引查 `STATISTICS`，先带 `EXPRESSION` 列（函数索引），老服务器 / OceanBase 没有该列时（`ER_BAD_FIELD_ERROR / ER_BAD_TABLE_ERROR / ER_NO_SUCH_TABLE`）退回不带它的查询；`foldIndexes`：`PRIMARY`→`primary`、`FULLTEXT`、`SPATIAL / RTREE`、`NON_UNIQUE = 0`→`unique`、其余 `nonUnique`，列名取 `EXPRESSION ?? COLUMN_NAME`，有 `SUB_PART` 标 `partial`，主键排最前；外键查 `KEY_COLUMN_USAGE`（`REFERENCED_TABLE_NAME IS NOT NULL`）。`rowIdentity` 用 SDK `deriveRowIdentity`：MySQL 没有 rowid 别名，所以是主键→第一个完整非空唯一索引→`none`，其余候选进 `rowIdentityCandidates`；`comment` 只给表。
- `ddl`：按 `TABLES.TABLE_TYPE` 决定 `SHOW CREATE TABLE` 还是 `SHOW CREATE VIEW`，取以 `Create ` 开头的那一列（`pickCreateSql`）。
- `routines`：`information_schema.ROUTINES`（`ROUTINE_TYPE`→`procedure / function`）。`routineSource`：`SHOW CREATE PROCEDURE|FUNCTION`，源码列名随种类变化，所以先找 `Create ` 列、再找以 `CREATE` 开头的值（`pickRoutineSource`）；拿不到源码→`permission DC_ROUTINE_SOURCE_UNAVAILABLE`，提示需要 `SHOW_ROUTINE` 或 `mysql.proc` 的 SELECT。
- `search`：`%text%`，`!`、`%`、`_` 都用 `!` 转义并 `ESCAPE '!'`；无 namespace 时排除 `information_schema / mysql / performance_schema / sys`；表与例程 `UNION ALL` 后 `ORDER BY name, schemaName LIMIT ?`；`limit` 为 0 直接返回空。

## 执行计划（planner）

- **estimated**：`EXPLAIN FORMAT=JSON <sql>`，各行第一列拼成文本（`#planText`）。`planner.ts` `planOutcomeFromText`：能 `JSON.parse` 就给 `format: json` + `raw` + `summary`（根 `query_block.cost_info.query_cost`→`totalCost`，文案 `Estimated query cost: …`）+ `tree`（`normalizeMysqlPlan`）：OceanBase 返回扁平算符数组（`OPERATOR / NAME / EST.ROWS`，深度 0）；MySQL 按块嵌套（`query_block / ordering_operation / grouping_operation / nested_loop …`），块节点带 `cost_info.query_cost`，表叶子 `operation = access_type`、`table = table_name`、`index = key`（空则 `access_type`）、`estimatedRows = rows_examined_per_scan`，`nested_loop` 自身不占节点。上限由 SDK `planNormalizer` 决定（默认 60 节点 / 30 表，表去重）。服务器不支持 JSON 格式（`ER_NOT_SUPPORTED_YET / ER_PARSE_ERROR / ER_SYNTAX_ERROR / ER_WRONG_USAGE / ER_UNKNOWN_ERROR`）退回 `EXPLAIN <sql>` 的纯文本。
- **analyze**：`EXPLAIN ANALYZE <sql>`（树形格式，每行一个迭代器、每层缩进 4 个空格）。`planner.ts` `planOutcomeFromAnalyzeText`：先摘掉行尾的运行时统计组 `(actual time=T1..T2 rows=N loops=L)`（或 `(never executed)` → `actualRows = 0`），再摘优化器估计组 `(cost=A[..B] rows=N)`（`A..B` 取 B，即取到全部行的总成本），统计组之间单空格、与操作名之间双空格分隔，其它未知的尾随统计组直接丢弃；剩下的就是 `operation`，`depth` = 缩进 / 4。表与索引只从访问路径取（`Table scan on t`、`Index range scan on t using b over (…)`、`Covering index scan on … using …`、`Single-row covering index lookup on … using …`；`<temporary>` 不算表），连接 / 排序 / 聚合 / `Select #2 (subquery …)` 行不带表。时间可能是科学计数法（`717e-6`），`rows` 可能是每次循环的均值（`0.945`），都按数字解析。`summary` 取根迭代器：成本、估计行、实际行、实际耗时 + 一句「语句真的执行了」的说明。认不出的文本只保留 `text`，不报错。`mysql` 的 8.0.18 版本门禁与 `oceanbase-mysql` 的实跑探测见 probe 一节。

## 服务器会话（sessions）

- `list`：`information_schema.PROCESSLIST`（`ID / USER / HOST / DB / COMMAND / TIME / STATE / INFO`）按 `TIME DESC`；`id` 是安全整数就用数字否则字符串；`id === conn.threadId` 标 `self: true`；`DB` 为 `NULL` 时 `namespace: null`。
- `kill`：id 必须是正整数（否则 `protocol DC_INVALID_SESSION_ID`）；自己的线程→`permission DC_SELF_KILL`；通过临时连接发 `KILL <id>`。

## 数据编辑（edit）

- `buildEdit = buildSimpleEdit(request, hooks)`（`dialect.ts`）：hooks = `quoteIdentifier`（`` ` ``）、`qualify`、`placeholder`（`?`）、`literal`，外加 `keyComparison`：JSON 列的键 / 乐观比对包成 `CAST(? AS JSON)`，因为 MySQL 不会把字符串参数隐式转成 JSON，`json_col = 'text'` 直接报错。不覆写 `comparable`（SDK 默认：除 `bytes / unknown` 外都参与比对）与 `summarize`（SDK 默认英文摘要）。

## 错误分类

`errors.ts` `classifyMysqlError`：自己的 `DriverFault` 原样放行；否则先查 `code`，再查 `errno`（一张表两条路径），都没有→`unknown`；`retryable` 用 SDK 默认（只有 `transient / timeout`）。`driverCode` 取 `code`，没有则 `String(errno)`；`sqlState` 透传。

| kind | 错误码 | errno |
|---|---|---|
| `auth` | `ER_ACCESS_DENIED_ERROR` `ER_ACCESS_DENIED_NO_PASSWORD_ERROR` `ER_HOST_NOT_PRIVILEGED` `ER_NOT_ALLOWED_COMMAND` | 1045 1130 1698 |
| `permission` | `ER_DBACCESS_DENIED_ERROR` `ER_TABLEACCESS_DENIED_ERROR` `ER_COLUMNACCESS_DENIED_ERROR` `ER_SPECIFIC_ACCESS_DENIED_ERROR` `ER_PROCACCESS_DENIED_ERROR` `ER_KILL_DENIED_ERROR` `ER_CANNOT_USER` `ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION` `ER_OPTION_PREVENTS_STATEMENT` | 1044 1095 1142 1143 1227 1370 1792 |
| `syntax` | `ER_PARSE_ERROR` `ER_SYNTAX_ERROR` `ER_EMPTY_QUERY` `ER_BAD_SQLSTATE` | 1064 1149 |
| `constraint` | `ER_DUP_ENTRY` `ER_DUP_ENTRY_WITH_KEY_NAME` `ER_DUP_UNIQUE` `ER_NO_REFERENCED_ROW(_2)` `ER_ROW_IS_REFERENCED(_2)` `ER_BAD_NULL_ERROR` `ER_DATA_TOO_LONG` `ER_WARN_DATA_OUT_OF_RANGE` `ER_CHECK_CONSTRAINT_VIOLATED(_2)` `ER_CONSTRAINT_FAILED` `ER_TRUNCATED_WRONG_VALUE(_FOR_FIELD)` `ER_DIVISION_BY_ZERO` `ER_NO_DEFAULT_FOR_FIELD` `ER_INVALID_JSON_TEXT` | 1048 1062 1216 1217 1264 1406 1451 1452 1586 3819 4025 |
| `unsupported` | `ER_NOT_SUPPORTED_YET` `ER_UNKNOWN_STORAGE_ENGINE` `ER_FEATURE_DISABLED` | 1235 1286 1289 1295 |
| `cancelled` | `ER_QUERY_INTERRUPTED` | 1317 |
| `disconnect` | `PROTOCOL_CONNECTION_LOST` `PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR / QUIT / DESTROY` `ECONNRESET` `ECONNREFUSED` `EPIPE` `ENOTFOUND` `EHOSTUNREACH` `ENETUNREACH` `EAI_AGAIN` `ECANCELED` `ER_SERVER_SHUTDOWN` `ER_CONNECTION_KILLED` | — |
| `timeout` | `PROTOCOL_SEQUENCE_TIMEOUT` `ER_QUERY_TIMEOUT` `ER_LOCK_WAIT_TIMEOUT` `ER_NET_READ_INTERRUPTED` `ER_NET_WRITE_INTERRUPTED` | 1205 3024 |
| `transient` | `ETIMEDOUT` `ER_LOCK_DEADLOCK` `ER_TOO_MANY_USER_CONNECTIONS` `ER_CON_COUNT_ERROR` `ER_TOO_MANY_CONNECTIONS` `ER_TEMPORARY_ERROR` `ER_SERVER_OFFLINE_MODE` | 1040 1203 1213 |
| `not-found` | `ER_NO_SUCH_TABLE` `ER_NO_SUCH_THREAD` `ER_BAD_FIELD_ERROR` `ER_BAD_TABLE_ERROR` `ER_BAD_DB_ERROR` `ER_UNKNOWN_TABLE` `ER_SP_DOES_NOT_EXIST` | 1049 1054 1146 |
| `unknown` | （无 code） | 1094 1105 1193 |

未知 `code` 但匹配 `/SSL|TLS|CERT|HANDSHAKE/`→`protocol`。

## 测试与验证

- `test/drivers/mysql-driver.test.ts`：manifest、codec、config、dialect、sql、errors 的纯函数直测；合约套件用假连接对象（`threadId: 77`，`execute / query` 共用一个按 SQL 前缀应答的 responder）跑两个产品，版本分别伪造 `8.0.36` 与 `5.7.25-OceanBase_CE-v4.2.1.0`，样本 `namespace ['shop']`、`SELECT * FROM t`（`maxRows: 1`）、`describe / ddl items`、一条 `insert` 编辑；再用 `5.7.44-log` 验证 `planner.analyze` 报 `unavailable` 而非 `unknown`。
- `test/drivers/mysql-session.test.ts`：`FakeMysql`（可换 responder、记录每次调用）覆盖分页 / 续取 / 包装回退 / 参数绑定 / 事务回退 / 目录 / 会话；取消用 `createSecondary` 测试缝注入 `FakeKiller`，验证「只杀仍在跑的那条、不杀下一条、空闲时不杀」三种情形；`initialize()` 对 `max_execution_time` 的设置、OB 不设置、0 与超范围不设置、`ER_UNKNOWN_SYSTEM_VARIABLE` 被忽略；目录缺失对象报 `not-found`。
- `test/plan-normalization.test.ts`：MySQL JSON 嵌套块与 OceanBase 扁平数组的归一化；`EXPLAIN ANALYZE` 文本按 MySQL 8.4.13 的原始输出做夹具（连接 + 单行索引查找、子查询行、无估计节点、成本区间、`(never executed)`、未知统计组）。
- 真库矩阵 `test/integration/driver-matrix.integration.test.ts`：`DC_MYSQL_URL`（产品 `mysql`）与 `DC_OB_URL`（产品 `oceanbase-mysql`），形如 `mysql://user:pass@host:port/db`，`tls: disabled`；未设置时显式 skip。覆盖 connect→probe→`SELECT 1`→5 行分 3 批续取并在同会话复用→namespaces / objects / describe→probe 可用的 estimated plan、actual plan（断言树上有 `actualRows`）、routines、search、sessions→事务 begin / commit / rollback。支持矩阵记录 2026-12-23 本机 Docker 实测通过：MySQL 8.4.13、OceanBase CE 4.4.2.1 MySQL 模式；2026-12-24 在 MySQL 8.4.13 上复核 actual plan 分支通过，并用一次性脚本对范围扫描、连接、分组排序、标量子查询、派生表、`UNION ALL`、常量表零行七种语句验证了树解析。

## 已知限制

- `EXPLAIN ANALYZE` 只有树形一种格式；解析只认 MySQL 8.0.18+ 的已知形态，认不出的行保留原文、不进树。OceanBase-MySQL 的 `EXPLAIN ANALYZE` 文本形态没有用新解析器实测过（2026-12-24 本机 OB 容器无法启动）：能不能用仍由 probe 决定，认不出的文本只保留原文，不会报错。
- `actualRows` / `actualTimeMs` 来自 `(actual time=… rows=…)`：`loops > 1` 的节点 `rows` 是每次循环的均值，不是总数。
- offset 续取每页重跑整条语句，没有 `ORDER BY` 时顺序不保证。
- 续取期间原语句的结果列变化即报 `protocol` 并清游标。
- 线路字段推不出 `generated`，结果集列的 `editable` 只看类型是否已知；可编辑性以 `describe` 为准。
- `statementMs` 的服务端界限只覆盖顶层 SELECT；DML / DDL / CALL、OceanBase-MySQL 仍只靠 Host 计时与取消。
- `information_schema.EXPRESSION` 不可得的服务器看不到函数索引列；`SHOW ROUTINE` 权限不足时例程源码报 `permission`。
