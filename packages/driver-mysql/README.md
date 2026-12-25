# @dsh-data-center/driver-mysql 实现说明

> 两个产品：`mysql`（MySQL 5.7 / 8.x / Aurora）与 `oceanbase-mysql`（OceanBase MySQL 兼容模式），都用 `mysql2`（`^3.27.0`）经 MySQL 协议连接；每个会话是一条独立的 `mysql.createConnection`，没有连接池。驱动 id `mysql2`，apiVersion 3，版本 `1.0.0`（`manifest.ts`）。通用骨架见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)，本文只讲这个包自己怎么实现。

## 产品与能力

| 产品 id | label | icon | 差异（`profiles.ts`） |
|---|---|---|---|
| `mysql` | MySQL 数据库 | `MY` `#00758F` | `analyzeGate: version [8, 0, 18]`（探测到 Aurora 版本时改为实跑探测）；`SET SESSION max_execution_time` 封顶 SELECT |
| `oceanbase-mysql` | OceanBase（MySQL 模式） | `OB` `#0A6EBD` | `analyzeGate: probe`；`SET SESSION ob_query_timeout`（微秒，按文档实现，**待真机验证**） |

13 个能力全部声明可用（`manifest.ts` `declaredFeatures()`），带 limits 的几项：

| 能力 id | limits | 实现 |
|---|---|---|
| `query.execute` | `{ paramModes: ['in', 'out', 'inout'] }` | 预处理协议 `conn.execute`；`SHOW …` 与 `CALL …` 走文本协议 `conn.query`；`paramModes` 的 `out / inout` 只对 `CALL` 有效（`DC_OUT_REQUIRES_CALL`） |
| `query.cancel` | `{ mode: 'protocol' }` | 另开一条连接，核对 `PROCESSLIST.INFO` 后 `KILL QUERY <threadId>`（`session.ts` `#killQuery`） |
| `result.continue` | `{ mode: 'offset', nextResultSet: true }` | 重跑原语句 `LIMIT n+1 OFFSET k`；`CALL` 的后续结果集经 `continuation.next()` 从内存缓冲给出 |
| `transaction.managed` | `{ isolations: [read-uncommitted, read-committed, repeatable-read, serializable], savepoints: true, readOnlyBegin: true }` | `status()` 读协议状态位；`SAVEPOINT` / `ROLLBACK TO SAVEPOINT` |
| `session.kill` | `{ modes: ['cancel', 'terminate'] }` | `KILL QUERY <id>` / `KILL <id>`，经临时第二条连接 |

## 连接

| 字段 | 必填 | 默认 | 说明（`manifest.ts` / `config.ts`） |
|---|---|---|---|
| `host` | 是 | `localhost` | 给了就必须是非空字符串 |
| `port` | 否 | `3306` | 1–65535 的整数 |
| `user` | 是 | | |
| `database` | 否 | | 可留空；留空时 SQL 标签要先在工具栏选库（`namespaces[0].required: true`，否则服务器报 `ER_NO_DB_ERROR`） |
| `tls` | 否 | `prefer` | `disabled` 明文；`prefer` 请求 TLS 不校验证书，**握手失败回退明文一次**；`require` 只加密不校验；`verify-ca` 校验证书链不校验主机名；`verify-full` 校验证书链与主机名 |
| `sslCa` / `sslCert` / `sslKey` | 否 | | PEM 文件路径（`kind: path`）。`sslCa` 作 `verify-*` 的信任锚（不填用系统根证书），`sslCert` + `sslKey` 是客户端证书。始终可见：`visibleWhen` 只能比较单值，而这些材料对除 `disabled` 外的每种模式都生效 |
| `password` | 秘密槽，可选 | | 来自 `secrets.password` |

- **mysql2 选项**（`config.ts` `connectionOptionsFor`）：`multipleStatements: false`、`namedPlaceholders: false`、`jsonStrings: true`（JSON 原文与 SQL NULL 可区分）、`supportBigNumbers + bigNumberStrings`（BIGINT 以字符串回来）、`dateStrings`（不做时区换算）、`rowsAsArray`，`flags: ['FOUND_ROWS', '-LOCAL_FILES']`——`CLIENT_FOUND_ROWS` 让 `affectedRows` 报「匹配行」而非「改动行」（命中乐观 WHERE 但写入相同值的 UPDATE 不会被误判为冲突）；`-LOCAL_FILES` 从 mysql2 默认能力里去掉 `CLIENT_LOCAL_FILES`，服务器永远无法要求本客户端上传本地文件（`LOAD DATA LOCAL INFILE` 在能力协商层就被禁掉）。`ssl` 由 `sslForTls` 给出：`verify-ca` → `{ rejectUnauthorized: true, verifyIdentity: false }`，`verify-full` → `{ rejectUnauthorized: true, verifyIdentity: true }`（mysql2 只在 `verifyIdentity` 时核对主机名），`require / prefer` → `{ rejectUnauthorized: false }`；PEM 材料经 `tlsMaterialFor` 读入 `ca / cert / key`，文件读不到报 `protocol DC_TLS_FILE`（配置错误，不是断连）。
- **`prefer` 回退**（`runtime.ts` `connectWithSignal`）：带 `ssl` 拨号失败且错误是 TLS 握手类（`HANDSHAKE_NO_SSL_SUPPORT`、`HANDSHAKE_SSL_ERROR`、`ERR_TLS_*`、`EPROTO` 等，`errors.ts` `isTlsHandshakeFailure`）时，去掉 `ssl` 再拨一次；其它失败（`ECONNREFUSED`、认证失败）不重试。回退发生时输出一条 `db.mysql.tls-fallback: …` 警告（`onWarning` 钩子，默认 `console.warn`），会话 `probe().facts.tls` 报 `plaintext-fallback`（正常 TLS 为 `tls`，`disabled` 为 `disabled`）。
- **超时与信号**：`connectTimeout` 取 `timeouts.connectMs`（非法则 10 000）；拨号用 `raceAbort(...)`，调用方不再等待后迟到的连接被 `destroy`。`timeouts.statementMs`（> 0 才生效）在 `initialize()` 里变成服务端界限：`mysql` 产品 `SET SESSION max_execution_time = <ms>`（顶层 SELECT 超时服务器自己以 3024 `ER_QUERY_TIMEOUT` 结束，归 `timeout`；DML / DDL / CALL 不在它的覆盖内，仍靠 Host 计时后取消），`oceanbase-mysql` 产品 `SET SESSION ob_query_timeout = <ms × 1000>`（OB 的变量以微秒计；没有该变量或没权限时静默放弃，`facts.statementTimeout` 报 `host`）。
- **只读**：`access === 'read-only'` 时 `SET SESSION TRANSACTION READ ONLY` 并回读 `@@session.transaction_read_only`，为 1 才算验证通过；`facts.readOnlyEnforcement` = 只读且已验证 ? `server` : `policy-only`。
- **初始化读取**（`session.ts` `initialize`）：`SELECT @@sql_mode` 决定字面量转义，读取失败会让会话不可用；`SELECT @@transaction_isolation`（5.7.20 之前退回 `@@tx_isolation`）作为 `status().isolation` 的会话默认值，隔离级别探测仍是 best-effort。
- namespace：`namespace[0]` 非空时覆盖 `options.database` 作为连接的库，不发 `USE`；多于一层报 `protocol`。

## 会话与执行

- **物理会话模型**：一个 `MysqlSession` 持有一条 mysql2 连接，语句串行发出；`#active` 队列记录在途语句，队首就是服务器正在执行的。`KILL QUERY` / `KILL <id>` 走临时第二条连接，用完 `closeWithGrace(end, destroy, 250)`。连接 `error` 事件、或任一调用被归类为 `disconnect / protocol`，会话标为 `#broken`，之后所有调用抛 `disconnect`。
- **协议路径**：普通语句走预处理协议（二进制，类型精确）；`SHOW …` 不可预处理（服务器报 1295 "not supported in the prepared statement protocol yet"），直接走文本协议；`CALL …` 也走文本协议（多结果集与用户变量 OUT 参数）。预处理被拒（`ER_UNSUPPORTED_PS` 1295）的其它语句自动改走文本协议。
- **结果模型（apiVersion 3）**：`execute()` 回 `StatementOutcome { results: [...] }`。有结果列 → `rows`（`columns`、`rows`、`hasMore`、`commandTag`、`warnings`）；OK 包 → `status`（`commandTag` 取首个关键字、`affectedRows` = 匹配行、`changedRows` 服务器报了多少就给多少、INSERT 另带 `insertId`，`0` 表示无）。`hasMore` 是服务端数据事实，**唯一**的续取开关：只有 `continuable: true` 的请求才在会话上留游标。
- **翻页（offset 模式）**：无参数且首关键字（跳过注释）为 `SELECT / VALUES / TABLE`，或为 `WITH` 且主语句是 `SELECT`（CTE 体只在深度 0 找主 DML，`FOR UPDATE` 里的 UPDATE 不算）时，语句被包成 `SELECT * FROM (<sql>) AS \`dc_page\` LIMIT maxRows+1 OFFSET offset`；尾注释先补换行，避免 `LIMIT` 被注释吞掉。多出的 1 行决定 `hasMore`；`continuation = hasMore && request.continuable`，为真时记下 offset 游标。包装无法安全限制时抛 `unsupported / DC_PAGE_UNSUPPORTED`，绝不退回无界执行。非分页候选也按 `maxRows` 与 `maxBytes` 截首批并如实报 `hasMore`。
- **续取（offset）**：`fetch` 用 `paginateRead(cursor.sql, maxRows, cursor.offset)` 重跑；重跑结果的列 `name / nativeType / logicalType` 与首屏不一致 → `protocol DC_CURSOR_COLUMNS_CHANGED`；取到 `!hasMore` 清游标；任何错误都清游标；没有游标时 `unsupported DC_NO_CURSOR`。每页都重跑整条语句，没有 `ORDER BY` 时顺序不保证——提示由 Client 按 `limits.mode = offset` 显示。
- **为什么没有用行事件做首批截断**：mysql2 只有文本协议的 `query()` 能以 `stream()` / `'result'` 事件逐行给出结果，要「取 maxRows+1 行即停」只能 `destroy` 连接（协议失去同步，会话作废），预处理协议根本没有行事件；而 `LIMIT n+1` 包装在服务端就把行数封顶，效果相同且会话完好。所以保持 OFFSET 并写明限制：每页一次完整重跑。
- **`CALL`：多结果集与 OUT 参数**（`session.ts` `#executeCall`）：mysql2 的文本协议一次带回存储过程的全部结果集（每个 `SELECT` 一个行集，最后是调用自身的 OK 包）。每个结果集的**首批**（≤ `maxRows`）随 `results[]` 一起返回（末尾的 OK 包作为 `status`，`commandTag: 'CALL'`，`affectedRows` 是服务器的数）；超出首批的行留在会话内存里（mysql2 本来就一次收齐，不多占内存），`fetch()` 按页从内存给出，**存储过程绝不重跑**；当前集合取尽后 `continuation.next()` 跳到下一个还有剩余行的集合并给出它的下一页（首批已随 `results[]` 发出，所以 `next()` 给的是该集合第二批起），没有则 `undefined`；`next()` 时当前集合若还有剩余行会被放弃（符合 SDK「结束当前结果集」的语义）。只有 `continuable` 请求才保留缓冲；非 continuable 的集合 `hasMore: true` 但无游标，与 SELECT 一致。
- **OUT / INOUT 参数**：`paramModes` 与 `params` 等长（否则 `protocol DC_PARAM_MODES`）。第 i 个 `?` 对应 `out / inout` 时，SQL 里该占位符被替换成会话用户变量 `@dc_out_<i>`（`sql.ts` `placeholderPositions` 跳过字符串、反引号标识符与注释找 `?`）：`inout` 先 `SET @dc_out_i = ?` 绑定输入值，`out` 先 `SET @dc_out_i = NULL`；`CALL p(?, @dc_out_1, …)` 只绑定 `in` 参数；调用后 `SELECT @dc_out_1 AS \`p1\`, … AS \`p2\`` 读回，`outParams` 按 out / inout 参数的序号命名 `p1, p2…`。用户变量的字符串值经线路到达时是 BLOB / 二进制排序规则的 VAR_STRING，OUT 读取把字符串族一律按 `text` 解（`codec.ts` `outParamColumns`），数值类型保持。无 `paramModes` 的 `?` 行为不变。
- **`SHOW WARNINGS`**（`#warnings`）：`status` 结果的 OK 包带 `warningStatus`，> 0 才紧跟 `SHOW WARNINGS`；行结果的 EOF 计数 mysql2 不暴露，所以**每个行结果后都问一次** `SHOW WARNINGS`（它本身不清空消息列表；用表的语言句会清空，但 `SELECT 1`、`SELECT @v` 这类不读表的语句不会），因此每次拿到非空告警后补一条无副作用的 `DO 0` 清空诊断区，下一条语句不会继承上一条的告警。映射：`Note → info`、`Warning → warning`、`Error → warning`（SDK 没有 error 级别），`code` 是 MySQL 错误号文本。`SHOW WARNINGS` / `DO 0` 自身失败不致命（省略 warnings）。续取的每一页也带自己那次的 warnings。
- **取消**：`cancel()` 无在途语句 → `idle`；当前这条已确认取消过 → 直接返回；已有取消在进行 → 等它；否则 `#killQuery`：取 `conn.threadId`，另开连接先 `SELECT INFO FROM information_schema.PROCESSLIST WHERE ID = ?`，用 SDK `sameStatement` 与队首语句快照比对，**只有一致才 `KILL QUERY <threadId>`**——开连接需要时间，期间目标语句可能已结束、连接已在跑下一条，盲目 KILL 会杀错。比对不上 → `already-finished`，不杀；任何失败 → `failed` 并 `destroy` 主连接作废会话。被杀语句报 `ER_QUERY_INTERRUPTED`（1317）→ `cancelled`；确认取消后会话继续可用（`SELECT SLEEP()` 例外：MySQL 对它被 KILL 时正常返回 1）。`lastCancelOutcome` 暴露给测试。
- **probe**（`session.ts`）：`SELECT VERSION()`；`@@sql_mode` → `facts.stringEscapes` 并重建会话方言；`SELECT @@aurora_version` 成功 → `facts.auroraVersion`（Aurora 的版本串不是能力陈述，`EXPLAIN ANALYZE` 改为实跑探测）；三项实跑探测覆盖 manifest 声明（`deriveFeatureStates`），其余沿用声明：

  | 能力 | 探测 | 降级 |
  |---|---|---|
  | `planner.estimated` | `EXPLAIN FORMAT=JSON SELECT 1`，失败再试 `EXPLAIN SELECT 1` | 两次都失败才降级：权限 / 认证错 → `privilege`；不支持 / 语法错 → `unsupported`；其它 → `probe-failed` |
  | `planner.analyze` | `mysql`：版本 < 8.0.18 直接 `version`（非 Aurora）；否则实跑 `EXPLAIN ANALYZE SELECT 1` | 同上 |
  | `catalog.routines` | `SELECT ROUTINE_NAME FROM information_schema.ROUTINES LIMIT 1` | 权限错 → `privilege`；introspection 缺失类错误码 → `unsupported`；同时记 `#routinesAvailable = false`，`search` 退回只搜表 |

  `facts`：`readOnlyEnforcement`、`stringEscapes`、`statementTimeout`（`server` / `host`）、`tls`（`tls` / `plaintext-fallback` / `disabled`）、`auroraVersion`（仅 Aurora）。

## 事务

- `begin(signal, { isolation, readOnly })`：`isolation` → `SET TRANSACTION ISOLATION LEVEL x`（只作用于下一个事务，正好是随后的 `BEGIN`；manifest 之外的级别 → `unsupported` + `featureId`）；`readOnly` → `START TRANSACTION READ ONLY`；`immediate` 不是 MySQL 概念，忽略。
- `commit()` / `rollback()` 发文本命令，回 `{ commandTag: 'COMMIT' }`；`savepoint(name)` / `rollbackTo(name)` → `SAVEPOINT \`name\`` / `ROLLBACK TO SAVEPOINT \`name\``（名字只允许 ASCII 字母、数字、`_`、`$`，以字母 / `_` / `$` 开头，≤ 64 字符，否则 `protocol DC_SAVEPOINT_NAME`；不存在的保存点服务器报 1305 → `not-found`）。
- **`status()` 用协议状态 + 明确 disposition**：mysql2 在 OK / EOF 后更新 `serverStatus`，`SERVER_STATUS_IN_TRANS` 决定是否仍 `state:'open'`；库不暴露该字段时退回 `SELECT @@session.in_transaction` 或本地事务镜像。成功 DDL / COMMIT / ROLLBACK 分别记 `implicit-commit / committed / rolled-back`；ERR 包不会更新状态位，因此失败后先用 `SELECT 1` 刷新，errno 1213 的整事务死锁报 `ended(error-rollback)`，无法证明则报 `ended(unknown)` 并由 Host 销毁会话。`isolation` 继续由 begin 选项、手写 `SET TRANSACTION` 和会话默认值跟踪。
- DDL 后 Host 每条语句都调用 `status()`；临时表 DDL 不提交，普通 DDL 的隐式提交由服务器状态证明，不再由 Host 根据关键字猜。

## 值与类型

- **线路类型**（`codec.ts` `TYPE_INFO`，mysql2 `Types` 码）：`DECIMAL`→`decimal`；`TINYINT / SMALLINT / MEDIUMINT / INT / BIGINT / YEAR / BOOL`→`integer`；`FLOAT / DOUBLE`→`number`；`DATE / TIME / DATETIME / TIMESTAMP`→对应 temporal；`VARCHAR / CHAR / ENUM / SET`→`text`；`BIT`、`BLOB` 家族、`GEOMETRY`→`bytes`；`JSON`→`json`；charset 63（binary）或 charset 未知时带 `BINARY` flag 的 `VARCHAR / CHAR` 改判 `BINARY / VARBINARY`→`bytes`（`ENUM / SET` 除外）。系统变量与用户变量经线路常以二进制排序规则的 VAR_STRING / BLOB 出现，`execute` 里会读成 `bytes`（例如 `SELECT @@sql_mode`）——需要文本请 `CAST(... AS CHAR)`。
- **声明范围**（`columnFromField`）：mysql2 的 `columnLength` / `decimals` → `DECIMAL(p,s)`：`scale = s`，`precision ≈ columnLength − 2`（s > 0，含符号位与小数点）或 `columnLength − 1`（有符号）/ `columnLength`（无符号）——这是从线路宽度反推的近似，不是服务器声明的 precision；`FLOAT(p,s) / DOUBLE(p,s)`：`precision = columnLength`、`scale = decimals`（`decimals = 31` 表示未声明）；`DATETIME(3) / TIME(6) / TIMESTAMP` 的小数位作 `precision`；文本类型 `length = columnLength ÷ 每字符字节数`（utf8mb4 = 4、utf8 = 3、latin1/ascii = 1 …，未知字符集不给 length）；`BIT` 的 `length` 是位数；`UNSIGNED` flag → `unsigned: true`。`source` 只认 `orgTable`（真实表）：派生表别名出现在 `table` 里，分页包装后 `source` 仍指向真实表；表达式列 `orgTable` 为空，没有 `source`。
- **目录类型**（`logicalTypeForDataType`，按 `DATA_TYPE`）：`json`；整数族含 `year`→`integer`；`decimal / numeric / dec / fixed`→`decimal`；`float / double / real`→`number`；二进制族含 `bit` 与几何类型→`bytes`；日期时间→temporal；其余→`text`。`EXTRA` 含 `VIRTUAL GENERATED / STORED GENERATED`（或 `VIRTUAL / PERSISTENT`）才是生成列；`DEFAULT_GENERATED` 是表达式默认值，不算（`isGeneratedExtra`）。`describe` 的列另给 `defaultValue`（`COLUMN_DEFAULT` 原文，8.0 字符串默认值带引号、8.4 不带）、`comment`（`COLUMN_COMMENT`）、`precision / scale`（`NUMERIC_PRECISION / NUMERIC_SCALE`）、`length`（`CHARACTER_MAXIMUM_LENGTH`）、时间小数位（`DATETIME_PRECISION` → `precision`）、`unsigned`（`COLUMN_TYPE`）。
- **decode**：整数一律 `int64` 字符串（bigint、number 截断、数字字符串）；DECIMAL 文本原样保留（`'123.4500'`）；`json` 列保留服务器原文（`jsonStrings`，大整数不经过 JS number）；二进制列接受 `Buffer / Uint8Array / ArrayBuffer / string(utf8)`；`Date` 转 ISO 字符串；无法归类→`opaque`。MySQL 不存储 NaN / ±Infinity，没有 `float-special` 来源（codec 仍能把非有限 number 读成 `float-special`，以备代理层）。
- **encode**：`bool`→`1 / 0`；`int64`、`decimal` 以字符串绑定；`bytes`→`Buffer`；`json / array`→JSON 字符串；`float-special` → `unsupported`（MySQL 没有可绑定的 NaN / Infinity，不悄悄绑成 NULL）；`opaque`→其 `display` 文本。
- **字面量与 sql_mode**：方言在会话上（`session.dialect`，getter）。`initialize()` 与 `probe()` 读 `@@sql_mode`，`execute()` 跑过 `SET … sql_mode = …` 后重读一次；含 `NO_BACKSLASH_ESCAPES` 时 `literal()` 用 `createDialectRuntime('standard')`：只把 `'` 加倍，反斜杠、换行等控制字符原样写进字面量；否则 `backslash`：转义 `\0 \n \r \x1a`（`\Z`）与反斜杠再加倍 `'`（`dialect.ts` `quoteString`）。编辑预览（`buildEditWith(escapes)`）走同一套。`bytes`→`X'HEX'`（大写）；`bool`→`TRUE / FALSE`；`opaque` 与 IEEE 特殊值不渲染。占位符固定 `?`，标识符用 `` ` ``。

## 目录（catalog）

- `namespaces`：`SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME`，默认库标 `isDefault`。
- `objects({ kinds })`：`TABLES`（`BASE TABLE / TABLE`→`table`、含 `VIEW`→`view`、其它如系统视图→`other`，`comment`、`rowsEstimate` 来自 `TABLE_ROWS`）；触发器 `TRIGGERS`（`kind: 'trigger'`，`details: { event, timing, table }`）；序列 `information_schema.SEQUENCES`（MariaDB 10.3+ 才有；MySQL 8 / OceanBase 报 `ER_NO_SUCH_TABLE` → 静默为空，`details: { start, increment, minValue, maxValue, cycle }`）。`kinds` 过滤决定查哪些表，不过滤的对象不花往返。`optionalRows` 把 introspection 缺失类错误（`ER_NO_SUCH_TABLE / ER_BAD_FIELD_ERROR …`）吞成空列表，连接级错误照常抛。
- `describe(ref)`：表头查 `TABLES`（缺失→`not-found DC_OBJECT_NOT_FOUND`，数据错误而非会话故障）；列查 `COLUMNS`（见上）；索引查 `STATISTICS`，先带 `EXPRESSION` + `COLLATION`，老服务器 / OceanBase 没有这些列时逐级退回，`foldIndexes`：`PRIMARY`→`primary`、`FULLTEXT`、`SPATIAL / RTREE`、`NON_UNIQUE = 0`→`unique`、其余 `nonUnique`，列名取 `EXPRESSION ?? COLUMN_NAME`，`COLLATION` `A`→`asc`、`D`→`desc`（HASH / 无序不给 direction），有 `SUB_PART` 标 `partial`，主键排最前；外键查 `KEY_COLUMN_USAGE`，再从 `REFERENTIAL_CONSTRAINTS` 取 `DELETE_RULE / UPDATE_RULE`（`NO ACTION` 省略，其它原样大写：`CASCADE`、`SET NULL`、`RESTRICT`、`SET DEFAULT`）；CHECK 约束 `TABLE_CONSTRAINTS ⋈ CHECK_CONSTRAINTS`（8.0.16+；老版本 / OceanBase 没有该视图时静默为空），`expression = 'CHECK ' + CHECK_CLAUSE`；触发器 `TRIGGERS WHERE EVENT_OBJECT_TABLE = ?`（`{ name, timing, event }`）。`rowIdentity` 用 SDK `deriveRowIdentity`：主键→第一个完整非空唯一索引→`none`，其余候选进 `rowIdentityCandidates`。触发器不是表：`describe(trigger)` → `not-found`。
- `ddl`：按 `TABLES.TABLE_TYPE` 决定 `SHOW CREATE TABLE` 还是 `SHOW CREATE VIEW`，取以 `Create ` 开头的那一列（`pickCreateSql`）。
- `routines`：`information_schema.ROUTINES`（`ROUTINE_TYPE`→`procedure / function`）+ `PARAMETERS` 拼出 `signature`（`name(int, varchar(10))`，按 `ORDINAL_POSITION`，函数的返回值（序号 0）不算参数；`PARAMETERS` 不可读时没有 signature）。MySQL 没有重载，签名只用于 `name(signature)` 寻址。
- `routineSource(ref)`：`ref.name` 可以是 `name` 或 `name(signature)`（`parseRoutineRef`）。名字按 `LOWER(ROUTINE_NAME)` 不区分大小写查；找不到 → `not-found DC_ROUTINE_NOT_FOUND`（之前是 `unknown`）；给了签名时把 `PARAMETERS` 拼出的签名与调用方的做归一化比较（`normalizeSignature`：小写、去空白与反引号、忽略外层括号），不一致 → `not-found` 并在消息里给出真实签名；`ref.kind` 给了就只找该种类。源码来自 `SHOW CREATE PROCEDURE|FUNCTION`（源码列名随种类变化，所以先找 `Create ` 列、再找以 `CREATE` 开头的值，`pickRoutineSource`）；拿不到源码→`permission DC_ROUTINE_SOURCE_UNAVAILABLE`，提示需要 `SHOW_ROUTINE` 或 `mysql.proc` 的 SELECT。返回的 `ref.name` 带上匹配到的签名（`dc_add(int, int)`）。
- `search`：`%text%`，`!`、`%`、`_` 都用 `!` 转义并 `ESCAPE '!'`；无 namespace 时排除 `information_schema / mysql / performance_schema / sys`；表、例程、触发器按 `kinds` 决定是否 `UNION ALL`，`ORDER BY name, schemaName LIMIT ?`；`limit` 为 0 直接返回空；例程部分失败（introspection 缺失）时记 `#routinesAvailable = false` 并只搜其余。

## 执行计划（planner）

- **estimated**：`EXPLAIN FORMAT=JSON <sql>`，各行第一列拼成文本。`planner.ts` `planOutcomeFromText`：能 `JSON.parse` 就给 `format: json` + `raw` + `summary`（根 `query_block.cost_info.query_cost`→`totalCost`）+ `tree`（`normalizeMysqlPlan`：MySQL 按块嵌套，表叶子 `operation = access_type`、`table = table_name`、`index = key`（空则 `access_type`）、`estimatedRows = rows_examined_per_scan`；OceanBase 若回扁平算符数组则每个算子深度 0）。服务器不支持 JSON 格式（`ER_NOT_SUPPORTED_YET / ER_PARSE_ERROR / ER_SYNTAX_ERROR / ER_WRONG_USAGE / ER_UNKNOWN_ERROR`）退回 `EXPLAIN <sql>` 的传统表格：按列对齐渲染成文本（`formatPlanTable`：表头、等宽横线、逐行），并读成树（`planOutcomeFromLegacyTable`：每行一个节点，`operation = type`、`table`（`<derivedN>` / `<union…>` 不算表）、`index = key`、`estimatedRows = rows`，`id` 不同于首行的子查询 / 派生表节点深度 1）。
- **analyze**：`EXPLAIN ANALYZE <sql>`（`analyzeOutcome`）：MySQL 树形文本（每行一个迭代器、每层缩进 4 空格）按 MySQL 8.0.18+ 的形态解析（`normalizeMysqlAnalyzePlan`：运行时统计组 `(actual time=T1..T2 rows=N loops=L)` / `(never executed)`，优化器估计组 `(cost=A[..B] rows=N)`，`A..B` 取 B，表与索引只从访问路径取，`<temporary>` 不算表；时间可能是 `717e-6` 这类科学计数法，`rows` 可能是 `0.945` 均值）；OceanBase 的虚线表格 `|ID|OPERATOR|NAME|EST. ROWS|COST|TIME|`（算子每层缩进两格，`TIME` 带 ms / µs 单位，`ACTUAL ROWS` 列存在时读实际行）由 `normalizeObPlanTable` 解析成树（**样本只进了单元测试，未在真机验证**）。认不出的文本只保留 `text`，不报错。`mysql` 的 8.0.18 版本门禁、Aurora / `oceanbase-mysql` 的实跑探测见 probe 一节。`params / verbose / buffers / costs / timeoutMs` 不生效：MySQL 没有带绑定的 EXPLAIN，语句按原样解释。

## 服务器会话（sessions）

- `list`：`information_schema.PROCESSLIST`（`ID / USER / HOST / DB / COMMAND / TIME / STATE / INFO`）按 `TIME DESC`；`id` 是安全整数就用数字否则字符串；`id === conn.threadId` 标 `self: true`；`DB` 为 `NULL` 时 `namespace: null`；`waitEvent` = `STATE`（空串 / NULL → `null`，即空闲连接没有等待事件）。有非 Sleep 会话时再查 `performance_schema.data_lock_waits ⋈ threads`（`REQUESTING_THREAD_ID / BLOCKING_THREAD_ID` → `PROCESSLIST_ID`），给每个等待者 `blockedBy: [持有锁的会话 id…]`（去重、按服务器顺序）；没权限或老服务器没有 `data_lock_waits` 时省略，不报错。
- `kill(id, { mode })`：`cancel` → `KILL QUERY <id>`（语句以 1317 结束，会话保留），`terminate` → `KILL <id>`（= `KILL CONNECTION`，受害会话的语句以 `PROTOCOL_CONNECTION_LOST` 结束、之后不可用）；id 必须是正整数（否则 `protocol DC_INVALID_SESSION_ID`）；自己的线程→`permission DC_SELF_KILL`；不存在的线程→服务器 1094 → `not-found`；模式不是两者之一→`unsupported` + `featureId`。

## 数据编辑（edit）

`buildEditWith(escapes)(request)` = SDK `buildSimpleEdit(request, hooks)`，hooks = `quoteIdentifier`（`` ` ``）、`qualify`、`placeholder`（`?`）、按会话 sql_mode 转义的 `literal`，外加 `keyComparison`：JSON 列的键 / 乐观比对包成 `CAST(? AS JSON)`，因为 MySQL 不会把字符串参数隐式转成 JSON。不覆写 `comparable`（SDK 默认）与 `summarize`（SDK 默认英文摘要）。

## 错误分类

`errors.ts` `classifyMysqlError` 顺序：已是 `DriverError` 的原样放行 → mysql2 的字符串 `code` 查表 → 数字 `errno` 查表（2xxx 客户端段 mysql2 没有名字；16 位补码还原成 OceanBase 负数码）→ 表里没有的服务端码按 **SDK `classifyBySqlState` 基线**（覆盖 `42S02 / 42S22 / 3D000 → not-found`、`42000 → syntax`；HY000 无类别）→ 再按消息文本 → 仍无从判断的带码错误归 `data`（客户端 2xxx 段归 `disconnect`）。**`unknown` 只留给不带任何码的 mysql2 / Node 自身错误**（消息里带 "closed state / Connection lost" 的归 `disconnect`）。`retryable` 用 SDK 默认（只有 `transient / timeout`）。`driverCode` 取 `code`，没有则 `String(errno)`（OB 负数码给 `OB_TIMEOUT` 等名字）；`sqlState` 透传。

| kind | 错误码（节选） | errno |
|---|---|---|
| `auth` | `ER_ACCESS_DENIED_ERROR` `ER_ACCESS_DENIED_NO_PASSWORD_ERROR` `ER_HOST_NOT_PRIVILEGED` `ER_NOT_ALLOWED_COMMAND` `ER_NOT_SUPPORTED_AUTH_MODE` `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`（caching_sha2 明文要公钥）`ER_ACCOUNT_HAS_BEEN_LOCKED` | 1045 1130 1698 1251 3118 … |
| `permission` | `ER_DBACCESS_DENIED_ERROR` `ER_TABLEACCESS_DENIED_ERROR` `ER_COLUMNACCESS_DENIED_ERROR` `ER_SPECIFIC_ACCESS_DENIED_ERROR` `ER_PROCACCESS_DENIED_ERROR` `ER_KILL_DENIED_ERROR` `ER_CANNOT_USER` `ER_CANT_EXECUTE_IN_READ_ONLY_TRANSACTION`（只读事务里写入）`ER_MUST_CHANGE_PASSWORD`；OB 1235 且消息提到 KILL 与 transaction（**待真机验证**） | 1044 1095 1142 1143 1227 1792 1820 … |
| `syntax` | `ER_PARSE_ERROR` `ER_SYNTAX_ERROR` `ER_EMPTY_QUERY` `ER_BAD_SQLSTATE` `ER_DUP_FIELDNAME`（列重名）`ER_UNKNOWN_SYSTEM_VARIABLE` `ER_WRONG_GROUP_FIELD` 等 | 1064 1149 1060 1193 1055–1057 … |
| `constraint` | `ER_DUP_ENTRY(_WITH_KEY_NAME)` `ER_DUP_UNIQUE` `ER_NO_REFERENCED_ROW(_2)` `ER_ROW_IS_REFERENCED(_2)` `ER_BAD_NULL_ERROR` `ER_CHECK_CONSTRAINT_VIOLATED` `ER_CONSTRAINT_FAILED` `ER_NO_DEFAULT_FOR_FIELD` `ER_CANNOT_ADD_FOREIGN` | 1062 1586 1169 1452 1451 1048 3819 1364 1215 … |
| `data` | `ER_NO_DB_ERROR` `ER_TABLE_EXISTS_ERROR`（已存在是数据问题，与唯一键违反的 constraint 区分）`ER_DATA_TOO_LONG` `ER_WARN_DATA_OUT_OF_RANGE` `ER_WARN_DATA_TRUNCATED` `ER_TRUNCATED_WRONG_VALUE(_FOR_FIELD)` `ER_DIVISION_BY_ZERO` `ER_INVALID_JSON_TEXT` `ER_WRONG_VALUE_FOR_VAR` `ER_WRONG_ARGUMENTS` `ER_UNKNOWN_ERROR` | 1046 1050 1406 1264 1265 1292 1365 3140 1231 1210 1105 |
| `unsupported` | `ER_NOT_SUPPORTED_YET` `ER_UNKNOWN_STORAGE_ENGINE` `ER_FEATURE_DISABLED` `ER_UNSUPPORTED_PS` `ER_CLIENT_LOCAL_FILES_DISABLED` `HANDSHAKE_NO_SSL_SUPPORT` | 1235 1286 1289 1295 3948 |
| `cancelled` | `ER_QUERY_INTERRUPTED`；OB `-5065` | 1317 |
| `timeout` | `ER_QUERY_TIMEOUT`（`max_execution_time`）`PROTOCOL_SEQUENCE_TIMEOUT`；OB `-4012` | 3024 |
| `transient` | `ER_LOCK_DEADLOCK` `ER_LOCK_WAIT_TIMEOUT` `ER_TOO_MANY_USER_CONNECTIONS` `ER_CON_COUNT_ERROR` `ER_TOO_MANY_CONNECTIONS` `ER_TEMPORARY_ERROR` `ER_SERVER_OFFLINE_MODE` `ETIMEDOUT`；OB `-4025` `-5024`；拨号失败 `CR_CONNECTION_ERROR` | 1213 1205 1226 1040 1203 3032 2002 |
| `disconnect` | `PROTOCOL_CONNECTION_LOST` `PROTOCOL_ENQUEUE_AFTER_*` `ECONNRESET` `ECONNREFUSED` `EPIPE` `ENOTFOUND` `EHOSTUNREACH` `ENETUNREACH` `EAI_AGAIN` `ECANCELED` `ER_SERVER_SHUTDOWN` `ER_CONNECTION_KILLED` `ER_CLIENT_INTERACTION_TIMEOUT` `ER_NET_READ/WRITE_INTERRUPTED`；OB `-4014` `-5066`；`CR_CONN_HOST_ERROR` 2003、`CR_SERVER_GONE_ERROR` 2006、`CR_SERVER_LOST` 2013（这三个 2xxx 码 mysql2 不给名字，只有 errno） | 1053 4031 2003 2006 2013 … |
| `not-found` | `ER_NO_SUCH_TABLE` `ER_NO_SUCH_THREAD` `ER_BAD_FIELD_ERROR` `ER_BAD_TABLE_ERROR` `ER_BAD_DB_ERROR` `ER_UNKNOWN_TABLE` `ER_SP_DOES_NOT_EXIST`（保存点 / 例程不存在）`ER_TRG_DOES_NOT_EXIST` `ER_EVENT_DOES_NOT_EXIST` `ER_USER_DOES_NOT_EXIST` | 1146 1094 1054 1051 1049 1109 1305 … |
| `protocol` | 其它 `HANDSHAKE_*`、`ERR_TLS_*`、`EPROTO`（证书校验失败等握手错误） | |

OceanBase 的负数码：`-4012` timeout、`-5065` cancelled、`-4014` / `-5066` disconnect、`-4025` / `-5024` transient；线路以 16 位补码到达（如 `-4012` → 61524）时先还原；其余 `-4xxx…-5xxx` 按 SQLSTATE、再按消息、再 `data`，永不 `unknown`。libuv 自己的负 errno（`ECONNREFUSED = -4078`）由 `code` 表先命中，不会当成 OB 码。

`details`：`1062` 从 `Duplicate entry 'x' for key 't.PRIMARY'` 解析 `constraint`（最后一段 `PRIMARY`）与 `table`（`t`；老版本只有索引名）；`1452 / 1451` 从 `` Cannot add or update a child row: … `db`.`t`, CONSTRAINT `fk` FOREIGN KEY (`a`) REFERENCES `p` (`id`) `` 解析 `constraint / table / column`；`1054` `Unknown column 't.x'` → `table / column`；`1146 / 1049 / 1051 / 1109` → `table`；`1048` → `column`；`3819` → `constraint`；`1305` → `constraint`（保存点名）。

## 测试与验证

- `test/drivers/mysql-samples.ts`：合约套件 v3 的两张样本表——`errorSamples`（62 条：认证 / 权限 / 语法 / 约束 / 不存在 / 数据 / 取消 / 超时 / transient / disconnect / 握手、mysql2 无码客户端错误、OceanBase 负数码及其 16 位补码拼写、DriverFault 透传、唯一允许的 unknown；用 `{ code, errno, sqlState, sqlMessage }` 伪造）和 `lexicalSamples`（53 条：`"a;b"`、`'it''s'`、`'a\'b'`、`` `a;b` ``、`5--3`、`-- 注释;` / `# 注释;`、`/*! FOR UPDATE */`、`/*!80000 */`、`CREATE PROCEDURE / FUNCTION / TRIGGER / EVENT … BEGIN … END`、`WHILE … END WHILE`、`IF … ELSEIF … END IF`、`REPEAT … UNTIL … END REPEAT`、`CASE … END CASE`、`IF()` / `REPEAT()` 函数、窗口函数、CTE、`ON DUPLICATE KEY UPDATE x = VALUES(x)`、`JSON_EXTRACT(j, '$.a;b')`、仅注释、尾部无 `;`、连续 `;`、`START TRANSACTION; COMMIT;`、`SET @a`、`PREPARE`、`LOAD DATA LOCAL INFILE` 等）。
- `test/drivers/mysql-driver.test.ts`：manifest（limits、TLS 字段）、codec（声明范围、unsigned、source 与分页包装）、config（五种 TLS 模式 → ssl 对象、PEM 读取、`-LOCAL_FILES`）、dialect（sql_mode 两种转义）、sql（WITH 主语句、行注释补换行、`?` 定位、`SET sql_mode` / 隔离级别识别）、errors（样本表 + details + wrap refusal + 握手识别）、planner（传统表格对齐与树、OB 虚线表、MySQL 树）、runtime（`prefer` 回退一次并告警，其它模式不重试）、合约套件（带两张样本表、`longRead`、`failingStatement`、`multiResult` + `outParams`）。
- `test/drivers/mysql-session.test.ts`：`FakeMysql`（可换 responder、可设 `connection.serverStatus`、记录每次调用）覆盖翻页 / 续取 / WITH 封顶 / 包装回退、warnings 门控与 `DO 0` 复位、CALL 多结果集与内存缓冲、`next()` 语义、OUT / INOUT 参数与模式校验、`initialize`（MySQL / OB 超时语句、模式与隔离级别读取、老服务器退回）、sql_mode 方言切换、事务（协议位 / `@@session.in_transaction` / 本地镜像三级回退、隔离级别跟踪、保存点）、目录（默认值 / 注释 / 范围 / 方向 / FK 动作 / CHECK / 触发器、老服务器降级、触发器与序列、例程签名与 `name(signature)`、not-found）、计划回退、probe 门禁（版本 / Aurora / OB / 权限）、会话管理（waitEvent、blockedBy、两种 kill、自身保护）；取消用 `createSecondary` 测试缝注入 `FakeKiller`。
- `test/integration/mysql-matrix.integration.test.ts`（新建，`DC_MYSQL_URL` 未设置时显式 skip；对象放 `dc_s4` 库，自建自删）：connect / probe 事实；分页（含 `WITH … SELECT`）；值与列元数据；真库错误矩阵；warnings；CALL 多结果集 / 内存续取 / `next()` / OUT / INOUT；事务；sql_mode 方言；目录；会话管理；计划；TLS；以及修复回归（TEXT / maxCellBytes / 无符号 DECIMAL、参数化分页、尾注释、sql_mode 多赋值、参数化 EXPLAIN、search kinds、触发器 describe / ddl、死锁后 status、参数化 CALL 取消）。2026-12-25 本机 Docker MySQL 8.4.13 全部通过（14 项）。

## 限制与待真机验证

- **翻页**：每页重跑整条语句（没有 `ORDER BY` 时顺序不保证）；没用行事件做首批截断，原因见上。
- **行结果的 warnings**：EOF 计数 mysql2 不暴露，所以每个行结果后都多一次 `SHOW WARNINGS`（非空时再一次 `DO 0`）；读表语句会清空诊断区、`SELECT 1` / `SELECT @v` 不会，`DO 0` 复位保证不继承上一条的告警。
- **CALL 的结果集**由 mysql2 一次收齐后再分页，单集合超大时内存占用等于该集合大小（与 mysql2 本身一致）；`next()` 放弃当前集合的剩余行。
- **OUT 参数**按用户变量的实际字段 charset 解码：非 binary 的字符串是 `text`，binary 的 VARBINARY 值仍是 `bytes`（`outParamColumns` 不再强制改 text）。
- **列范围**：`DECIMAL` 的 precision 由线路宽度反推（近似），`VARCHAR` 的 `length` 按字符集每字符字节数换算，未知字符集不给；系统变量 / 用户变量经 `execute` 读成 `bytes`。
- **OceanBase（全部待真机验证）**：`SET SESSION ob_query_timeout` 的单位与可用性；负数码（`-4012` 等）的到达形式（负数还是 16 位补码，两者都认）；`EXPLAIN ANALYZE` 虚线表格解析；`KILL QUERY` 在事务内被 1235 拒绝时的消息分类（`permission`）；`information_schema.EXPRESSION / COLLATION / CHECK_CONSTRAINTS / REFERENTIAL_CONSTRAINTS / PARAMETERS / data_lock_waits` 缺失时的降级路径（单元测试覆盖了「缺失 → 静默为空」）。
- **Aurora**：`@@aurora_version` 探测与「改为实跑探测 EXPLAIN ANALYZE」只有单元测试。
- **MariaDB**：序列查询使用 `SEQUENCES.CYCLE_OPTION`（旧版本回退 `CYCLE`），并从 TABLES 的 `TABLE_TYPE='SEQUENCE'` 去重；`CHECK_CONSTRAINTS` 的 JOIN 形态按文档实现，仍未在 MariaDB 真机验证。
- `statementMs` 的服务端界限只覆盖顶层 SELECT；DML / DDL / CALL 仍只靠 Host 计时与取消。`SHOW ROUTINE` 权限不足时例程源码报 `permission`。
- 触发器与序列支持 `describe()` / `ddl()`：触发器优先 `SHOW CREATE TRIGGER`，老服务器从 `information_schema.TRIGGERS.ACTION_STATEMENT` 重建可执行语句；事件（EVENT）仍不列入目录。
- `tls: require` 的语义由旧版的「校验证书链」改为 libpq 的「只加密不校验」；需要校验链请用 `verify-ca`。

## 2026-12-25 修复同步

- **词法 / sql_mode**：manifest 增加 `lineCommentWhitespaceMarkers: ['--']`，`#note` 无空格也是注释；`paginateRead` 按词法去掉尾随分号（`; -- note`、`; /* note */` 均可分页）。`SET` 多赋值、`CALL` / `EXECUTE` / `DO` / `RESET` 后重读 `@@sql_mode`，并更新会话 `dialect` 字面量转义。
- **值 / 预算**：249–252 按 charset 区分 TEXT 与 BLOB（非 63 为 `text`，`TINYTEXT / TEXT / MEDIUMTEXT / LONGTEXT`）。`maxCellBytes` 在首读、`fetch`、CALL 缓冲页和 OUT 解码时生效（UTF-8 边界安全、`truncated:true`）；`maxBytes` 逐行累计规范 wire 字节，首包、offset fetch 与 CALL 缓冲页都在下一行越界前停止，续取不丢行。无符号带小数 DECIMAL 的 precision 修正。`RowsChunk.warnings` 始终返回，未复制到每个 result 的 warnings 只在首 result 出现一次。
- **分页**：带 `params` 的 SELECT / WITH SELECT 也包 `LIMIT/OFFSET`，并在 cursor 中重放 bind；包装被拒时不再执行无上限原句，wrapper 结构性拒绝抛 `unsupported DC_PAGE_UNSUPPORTED`，其它错误按原分类抛出。
- **事务**：任一条语句失败（ERR 包不带 server status）后置 dirty，`status()` 先用一条 `SELECT 1` 刷新 `serverStatus` 再回答；InnoDB 死锁整体回滚返回 `ended(error-rollback)`，不会再被误记为提交。
- **取消 / TLS**：`#active` entry 是取消身份（不再使用 100 字符前缀，也不按在途数量去重）；CALL 文本协议保存实际客户端格式化后的 SQL，PROCESSLIST.INFO 在过程中显示内层语句时凭当前 entry 识别；二次连接因 `prefer` 回退改用实际明文选项；未确认的 KILL 现在抛 `disconnect DC_CANCEL_FAILED` 并销毁会话。`validateConnection` 校验 PEM 文件可读 / 非空 / 基本格式及 sslCert/sslKey 配对；IP 字面量的 `verify-full` 在连接后自行用 `tls.checkServerIdentity` 校验 IP SAN。
- **计划 / 目录 / 错误 / 编辑**：参数化 `EXPLAIN`（含 FORMAT=JSON / ANALYZE）真正绑定 `params`；`catalog.search` 的 kinds 在 SQL 中先过滤再 LIMIT；3940 归 not-found，errno 1226/1290 表一致；MariaDB 序列用 `CYCLE_OPTION` 并去重；trigger/sequence 可 describe/ddl；`data.edit.limits.batchInsert` 与 `edit.buildBatch` 通过 `buildBatchInsert` 接线（多行 VALUES、params = 列 × 行）。
- **已知边界**：Host 已消费 `session.authoring` 并重切整段脚本；MySQL EXPLAIN 没有 `VERBOSE / BUFFERS / COSTS FALSE` 语法，传入这些选项会明确 `unsupported / DC_EXPLAIN_OPTION_UNSUPPORTED`，请求级 `timeoutMs` 则真实生效。`mysql2` 在驱动返回前仍可能收齐单次服务器响应，驱动能保证交给 Host 的分页在规范字节预算和单格预算内，不声称网络库内部零缓冲。OceanBase / Aurora / MariaDB 的每个产品差异仍以各自真机租户为准。
