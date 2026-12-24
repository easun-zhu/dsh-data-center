# @dsh-data-center/driver-oracle 实现说明

> 两个产品 `oracle` / `oceanbase-oracle`，node-oracledb 6.10 Thin 模式，Easy Connect `host:port/service`，Oracle 最低 12c。OB-Oracle 与 Oracle 共用同一实现、按同一套声明启用，但**未真库验证**：公开社区版镜像建不了 Oracle 租户，属商业企业版能力（`docs/数据库管理插件-支持矩阵-v2.md` §9）。接口概念见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)，本文只讲这个包怎么做。

驱动 id `oracledb`、版本 `1.0.0`、Cordis 插件名 `dc-driver-oracle`；`oracledb` 打进 bundle，预算 hard 8 MiB / warn 7 MiB（`manifest.ts`、`index.ts`、`cordis.patch.yml`、`package.json`）。

## 产品与能力

产品差异只在 `profile.ts` 的一张表里，运行时没有 `if (product)`：

| 产品 | icon | `minimumMajor` | NLS 初始化 | 版本探测 | 回退 | 维护 schema 怎么剔除 |
|---|---|---|---|---|---|---|
| `oracle` | `OR` `#C74634` | 12 | 一条合并的 `ALTER SESSION SET NLS_DATE_FORMAT … NLS_TIMESTAMP_TZ_FORMAT`，失败即连接失败 | `product_component_version`（仅 Database 组件）→ 全部组件 → `v$version` | 无 | `all_users.oracle_maintained = 'N'`（server） |
| `oceanbase-oracle` | `OB` `#0A6EBD`，带内圈 | 无 | 三条分开的语句，失败容忍 | `ob_version()` → `product_component_version` → `v$version` | `SET TRANSACTION` 不识别 → `SELECT 1 FROM DUAL`；`DBMS_METADATA` 缺失 → `SHOW CREATE` | 静态列表 `OB_MAINTAINED_SCHEMAS`（`catalog.ts`） |

NLS 格式统一成 `YYYY-MM-DD HH24:MI:SS[.FF][ TZH:TZM]`，让 DATE / TIMESTAMP 以 ISO 风格文本到达。版本串取点分形式，否则按 `versionPatterns`（`Release x.y`、`Nc`），否则原文（`session.ts` `cleanVersion`）。

13 个能力全部声明 `available: true`（`manifest.ts`）：

| 能力 | limits | 实现 | probe 门禁（`session.ts`） |
|---|---|---|---|
| `query.execute` | — | `conn.execute`，`OUT_FORMAT_ARRAY` + `extendedMetaData` | oracle：主版本 < 12 → `unavailable(version)`；OB 无版本门禁 |
| `query.cancel` | `mode: protocol` | `conn.break()`（6.10 没有 `cancel()`） | 无 |
| `result.continue` | `mode: cursor` | `resultSet: true` + `getRows` | 无 |
| `transaction.managed` | — | `SET TRANSACTION READ WRITE / READ ONLY`、`conn.commit / rollback` | 无 |
| `catalog.browse` | — | `all_users`、`all_objects`、`all_tab_columns`、`all_constraints`、`all_indexes`、`all_tab_comments` | 无 |
| `catalog.ddl` | — | `DBMS_METADATA.GET_DDL`；OB 回退 `SHOW CREATE` | 无 |
| `catalog.routines` | — | `all_objects` + `all_source` | 无 |
| `catalog.search` | — | `all_objects` + `LIKE … ESCAPE '\'` | 无 |
| `planner.estimated` | — | `EXPLAIN PLAN` + `DBMS_XPLAN.DISPLAY` | `SELECT 1 AS ok FROM plan_table WHERE ROWNUM = 1` |
| `planner.analyze` | — | `FETCH FIRST 1000 ROWS ONLY` 包装 + `DISPLAY_CURSOR` | 对 `SELECT 1 AS ok FROM dual` 实跑整条路径 |
| `session.list` | — | `v$session`（语句文本可选自 `v$sql`） | `SELECT 1 AS ok FROM v$session WHERE ROWNUM = 1` |
| `session.kill` | — | `ALTER SYSTEM KILL SESSION 'sid,serial#' IMMEDIATE` | 与 `session.list` 共用 `V$SESSION` 门禁 |
| `data.edit` | — | `buildSimpleEdit` + Oracle hooks（`dialect.ts`） | 无 |

门禁的降级规则：`permission` 或 ORA-00942 / 01031 / 01039 → `unavailable(privilege)`，其它失败 → `unavailable(probe-failed)`；`disconnect` / `cancelled` / `protocol` 原样抛出，不当成「没有权限」。

## 连接

| 字段 | 必填 | 默认 | 校验（`config.ts`） |
|---|---|---|---|
| `host` | 是 | `localhost` | 正则 `^[A-Za-z0-9_](?:[A-Za-z0-9._-]*[A-Za-z0-9_])?$`、≤ 253；含协议 / 端口 / 路径 / 空格一律拒绝（防注入连接串） |
| `port` | 否 | `1521` | 1–65535 整数，数字字符串也接受 |
| `user` | 是 | — | 非空、无控制字符；OB 可填 `user@tenant#cluster`，只进 `user` 参数，不进连接串 |
| `service` | 是 | — | `^[A-Za-z0-9][A-Za-z0-9._-]*$`、≤ 255 |
| `tls` | 否 | `prefer` | `disabled` / `prefer` / `require` |
| `password`（秘密槽） | 否 | — | 非字符串时报 issue；issue 文案从不含秘密值 |

`validateConnection` = `readOracleConfig(options, secrets).issues`，纯静态校验，不连库。

`connect`（`runtime.ts`）：

- `namespace` 超过一层 → `protocol DC-NAMESPACE-LEVELS`；options 不合法 → `protocol DC-OPTIONS`（带全部 issue）。
- 连接串由 `connectStringFor` 拼：`[tcps://]host:port/service`，只有通过校验的 host / service 能进去。`tlsProtocols`：`disabled` → `tcp`；`require` → `tcps`；`prefer` → 先 `tcps` 再 `tcp`。回退时若错误码是 1017 / 28000 / 28001 / 28002 / 28003（凭据已到达活服务器），不再换传输，直接报错。
- `connectTimeout` = `connectMs`（无效则 15 000 ms）。dial 用 `raceAbort` 包住：signal 中止 → `cancelled DC-CONNECT-CANCELLED`；超时 → `timeout DC-CONNECT-TIMEOUT`；迟到的连接在 `onLate` 里 `close()`，不泄漏。
- 建连后按 profile 顺序执行 NLS 语句，再 `SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA' / 'SID')` 取默认 schema 与本会话 SID（后者用于 `v$session` 里排除自己）。
- `timeouts.statementMs` > 0 时立刻设 `conn.callTimeout = <ms>`（`runtime.ts`，NLS 语句也受它约束）：node-oracledb Thin 对每次往返计时，到期自己发 break 并抛 `NJS-123`「call timeout of N ms exceeded」（归 `timeout`，可重试），语句不依赖 Host 的 signal 也能结束；连接没有这个属性时放弃，probe 的 `facts.statementTimeout` 报 `server` / `host`。
- `namespace` 非空 → `ALTER SESSION SET CURRENT_SCHEMA = "<schema>"`（标识符引用，测试覆盖 `app "q"`）；默认 schema = 请求值，否则登录 schema，否则 `user.toUpperCase()`。任一步失败都先 `conn.close()` 再抛。
- 只读：`access === 'read-only'` 只记到环境里，仅在手动事务 `begin` 时发 `SET TRANSACTION READ ONLY`；probe 报 `readOnlyEnforcement: 'policy-only'`——代码里没有会话级只读开关。

对 `oracledb` 的隔离（`oracledb.ts`、`oracledb-types.ts`）：包没有类型声明，`// @ts-ignore` 引入一次，`oracledb-types.ts` 手写用到的窄接口（`execute / commit / rollback / close / break / transactionInProgress`）。代码不调用 `initOracleClient`；probe 的 facts 报 `thin: true`，manifest 描述为 Thin 连接。模块加载时设 `fetchAsString = [NUMBER, CLOB, NCLOB, DB_TYPE_TIMESTAMP, DB_TYPE_JSON]`、`fetchAsBuffer = [BLOB]`（NUMBER 必须是精确文本、时间保留亚毫秒）；设置被拒绝就保留默认，decode 对两种表示都能处理。`createOracleRuntime(productId, { getConnection })` 的 `getConnection` 是测试桩。

## 会话与执行

一个 `OracleSession` 包一条 `OraConnection`：`#busy` 互斥（并发调用 → `protocol DC-BUSY`），`#managed` / `#txActive` 跟事务，`#broken` 一旦置位后续调用一律 `DC-SESSION-BROKEN`，`close()` 幂等（`session.ts`）。

- **等待模型** `#awaitWork`：signal 中止时调用 `cancel('user')` 让服务器 `break`，但**不提前 reject**，等驱动自己的 promise 落定；signal 已中止则统一抛 `cancelled DC-CANCELLED`。驱动自身没有计时器：语句超时由 Host 触发 signal，再加上建连时设置的 `callTimeout` 作为连接自己的界限（两者同一个毫秒值，谁先到都结束为 `timeout`）。
- **execute**：一次一条直接发 `conn.execute(sql, binds, { outFormat: OUT_FORMAT_ARRAY, extendedMetaData: true, maxRows: maxRows + 1, fetchArraySize: fetchSize, autoCommit: !managed, resultSet: useCursor })`。`maxRows` 向下取整，`fetchSize` < 1 时取 100；`params` 经 `oracleValueCodec.encode` 后按位置绑定（占位符 `:1 … :n`），没有 LOB 专项绑定选项：`bytes` 是 `Buffer`，`json` 是字符串。
- **行语句与游标**：首关键字 ∈ `SELECT WITH TABLE VALUES EXPLAIN SHOW DESCRIBE DESC` 且不是 `FOR UPDATE / FOR SHARE` 锁读才算行语句；`continuable` 且行语句才开 `resultSet`。非游标路径多取一行判断 `hasMore` 再切掉；游标路径 `getRows(maxRows + 1)`，多于 `maxRows` 才保留游标，第 `maxRows + 1` 行存为 `#pendingRawRow`，返回 `hasMore: true, continuation: true`；取尽则立刻关游标、`continuation: false`。
- **affectedRows / insertId**：`affectedRows` = `rowsAffected`（无列的 DML 至少给 0）；没有 `insertId`。
- **续取（cursor）** `#fetchMore`：`getRows(count)` 后拼上 pending 行，`hasMore = 总数 > count`，多出的一行成为新 pending；取完关 `resultSet` 并清空。关闭时机：取尽、下一次 `execute` 前、`continuation.close()`、`session.close()`。游标已关再取 → `DC-CURSOR-CLOSED`；`maxRows < 1` → `DC-FETCH-COUNT`。
- **取消**：只在 `#busy` 时发一次 `conn.break()`（`#cancelPromise` 去重）。语句随后以 ORA-01013 落定 → 分类为 `cancelled`，连接可继续用；`break()` 自己抛错 → `#broken` 置位，之后 `DC-SESSION-BROKEN`。`close()` 时若还忙，先 `break` 再 `close`。
- **probe**：`#probeVersion` 按 profile 顺序取第一个非空版本；主版本 < `minimumMajor` → `query.execute unavailable(version)`。`planner.estimated` 由 `#optionalProbe` 读一次 `plan_table`；`planner.analyze` 由 `#probeActualPlan` 对 `SELECT 1 AS ok FROM dual` 跑完整的实际计划路径（权限不足时消息写明「Actual plans need readable V$ views for DBMS_XPLAN.DISPLAY_CURSOR」）；`v$session` 不可读 → `session.list` 与 `session.kill` 同时降级。facts 固定为 `{ readOnlyEnforcement: 'policy-only', stringEscapes: 'standard', thin: true, cancelMode: 'protocol', statementTimeout }`，features 由 `deriveFeatureStates(product, overrides)` 生成。
- **事务**：`begin` 置 `#managed`，之后所有语句 `autoCommit: false`；发 `SET TRANSACTION READ WRITE`（只读连接发 `READ ONLY`）；OB 遇到 `isUnknownStatementError`（语法类或 PLS-00201）改发 `SELECT 1 FROM DUAL`，首条 DML 开启事务。`commit / rollback` 直接 `conn.commit / rollback`，之后清标志。`inTransaction()` 回 `#txActive`，每条语句后 `#syncAfterStatement` 更新：`COMMIT / ROLLBACK` 与隐式提交集合（`CREATE ALTER DROP TRUNCATE RENAME GRANT REVOKE ANALYZE AUDIT COMMENT PURGE`）→ false；managed → true；否则读 `conn.transactionInProgress`，拿不到就按 `BEGIN` 或 DML 关键字判断。`BEGIN … END` 块本身算 `unchanged`。

## 值与类型

原生类型 → `LogicalType`（`values.ts` `logicalTypeForNativeType`；`DB_TYPE_X` 形式取 `X`）：

| 原生类型 | LogicalType | 备注 |
|---|---|---|
| `NUMBER` `NUMERIC` `DECIMAL` `DEC` | `decimal` | 一律 decimal；`NUMBER(p)` / `NUMBER(p,s)` 只用来给 cell 附 `scale`（s 缺省 0） |
| `INTEGER` `INT` `SMALLINT` `BIGINT` `PLS_INTEGER` `BINARY_INTEGER` `NATURAL(N)` `POSITIVE(N)` `SIGNTYPE` | `integer` | |
| `FLOAT` `BINARY_FLOAT` `BINARY_DOUBLE` `REAL` | `number` | |
| `TIMESTAMP[(n)]` → `timestamp`；`WITH TIME ZONE` / `LOCAL TIME ZONE` → `timestamptz`；`DATE` → `timestamp` | | Oracle 的 `DATE` 带时间 |
| `INTERVAL …` | `interval` | 原样文本 |
| `VARCHAR2` `NVARCHAR2` `VARCHAR` `CHAR` `NCHAR` `CLOB` `NCLOB` `LONG` `TEXT` `STRING` `ROWID` `UROWID` | `text` | |
| `RAW` `LONG RAW` `BLOB` | `bytes` | |
| `JSON` | `json` | `BOOLEAN` / `BOOL` → `bool`；其它（`SDO_GEOMETRY`、`XMLTYPE`）→ `unknown` |

结果列元数据：`NUMBER` 带 precision 时 `nativeType` 拼成 `NUMBER(p[,s])`；`editable: false`、`nullable` 取 `meta.nullable !== false`、`ordinal` 从 0 起（`columnMetadataFromOracleMeta`）。

- **decode**：NUMBER 文本原样进 `decimal`（精度不丢，测试用 36 位小数钉住），列的 `logicalType` 是 `integer` 时进 `int64`；非法数字文本 → `opaque`。时间字符串按 ISO 风格正则识别并取小数位为 `precision`（≤ 9），`Date` 对象也会格式化，解析不了 → `opaque`（display 截 500 字）。`logicalType` 为 `unknown` 时先按 `nativeType` 再推一次。
- **encode**：`int64` / `decimal` 以字符串绑定（不经 JS number）；`bool` → `1 / 0`；`bytes` → `Buffer`；`json` → JSON 字符串；`temporal` → 文本；`array` → `unsupported DC-BIND-ARRAY`，`opaque` → `unsupported DC-BIND-OPAQUE`。
- **literal**（`dialect.ts`，只用于预览与 INSERT 导出）：`bool` → `1 / 0`；`bytes` → `HEXTORAW('hex')`（manifest 的 `literals.bytesLiteral` 同为 `function HEXTORAW`）；`date` → `DATE '…'`，`time` → `TIMESTAMP '1970-01-01 …'`，`timestamp` / `timestamptz` → `TIMESTAMP '…'`，`interval` 与 `json` → 字符串字面量；`array` / `opaque` → `unsupported DC-LITERAL-UNSUPPORTED`。

## 目录（catalog）

| 方法 | 查什么 | 来源 / 退回 |
|---|---|---|
| `namespaces` | `SELECT username FROM all_users WHERE oracle_maintained = 'N'` | 列不存在（`isUnknownIdentifierError`）→ 去掉过滤，用 `OB_MAINTAINED_SCHEMAS` 剔除；结果必含默认 schema（`isDefault: true`） |
| `objects` | `all_objects` LEFT JOIN `all_tables`（`num_rows`）LEFT JOIN `all_tab_comments`（`comments`），类型 `TABLE / VIEW / MATERIALIZED VIEW`，排除 `BIN$%` 回收站对象 | `generated` 列不存在 → 去掉该条件；`rowsEstimate` ← `NUM_ROWS`，`comment` ← `ALL_TAB_COMMENTS` |
| `describe` | `all_objects` 定类型（`TABLE → VIEW → …` 优先）；列 `all_tab_columns`；主键 `all_constraints` P + `all_cons_columns`；索引 `all_indexes` + `all_ind_columns`；外键 `all_constraints` R 四表连接；注释 `all_tab_comments` | 找不到对象 → `not-found DC-OBJECT-NOT-FOUND`；`virtual_column / identity_column / hidden_column` 缺失 → 退回基本列 |
| `ddl` | `SELECT dbms_metadata.get_ddl(:type, :name, :owner) FROM dual` | 空结果 → `unsupported DC-DDL-EMPTY`；OB 且对象是表 / 视图且 PLS-00201 → `SHOW CREATE TABLE|VIEW "owner"."name"`，取最长的那列 |
| `routines` | `all_objects` 中 `PROCEDURE / FUNCTION / PACKAGE`，排除 `BIN$%` | `generated` 退回同上；`FUNCTION` → `function`，其余 → `procedure` |
| `routineSource` | `all_objects` 定类型（`FUNCTION → PROCEDURE → PACKAGE → PACKAGE BODY`），`all_source … ORDER BY line`，`text` 直接拼接 | 无源码可见 → `permission DC-ROUTINE-SOURCE` |
| `search` | `all_objects`，`UPPER(object_name) LIKE UPPER(:1) ESCAPE '\'`（转义 `\ % _`），`ROWNUM <= cap`（≤ 1000，默认 200） | 指定 namespace → `owner =`；否则 oracle 用 `oracle_maintained = 'N' OR username = 默认`，OB 用静态 `NOT IN`，列不存在再退静态列表 |

`describe` 的列：类型名按字典拼法 `NUMBER(p,s)` / `VARCHAR2(char_length)` / `RAW(length)` / `TIMESTAMP(scale)`（`oracleTypeName`）；`editable = 非虚拟且非 identity`，`generated = 虚拟列`，隐藏列过滤掉。索引按名分组折叠，列与主键完全一致 → `primary`，`SPATIAL` → `spatial`，`TEXT / FULLTEXT` → `fulltext`，函数索引标 `partial`。

**行身份**：`deriveRowIdentity([主键], columns, { uniqueKeyFallback: false })`——没有 rowid 别名，也不拿唯一索引回退，只有约束主键能定位行；无主键的表不能做表数据编辑。

## 执行计划（planner）

**估计计划**（`analyze: false`）：`EXPLAIN PLAN SET STATEMENT_ID = 'DC_<时间36进制>_<序号>' FOR <sql>`（大写、≤ 30 字符），再 `SELECT plan_table_output FROM TABLE(DBMS_XPLAN.DISPLAY(NULL, '<id>', 'BASIC +ROWS +COST +PREDICATE'))`；`finally` 里 `DELETE FROM plan_table WHERE statement_id = :1` 清掉自己那一行（语句被取消时不再碰会话、跳过清理；清理失败不影响结果）。`PLAN_TABLE` 是真实表，所以必须清理。

**实际计划**（`analyze: true`，`explainOracleActualPlan`）——Oracle 没有 `EXPLAIN ANALYZE`，路径是：

1. 包装：`SELECT /*+ GATHER_PLAN_STATISTICS */ * FROM (<sql>\n) FETCH FIRST 1000 ROWS ONLY`（`actualPlanStatement`，`ACTUAL_PLAN_ROW_CAP = 1000`）。结尾补换行，防尾随 `--` 注释吞掉右括号；用户的 SQL 与自带 hint 原样在内层。
2. 真跑：`maxRows = 1001`，比服务端上限多一行，保证看到游标自然结束。
3. 定位：`SELECT prev_sql_id, prev_child_number FROM v$session WHERE audsid = SYS_CONTEXT('USERENV', 'SESSIONID')`。没有游标 → `unknown DC-PLAN-EMPTY`。
4. 读回：`TABLE(DBMS_XPLAN.DISPLAY_CURSOR(:1, :2, 'ALLSTATS LAST +COST'))`；树空 → `DC-PLAN-EMPTY`；表头没有 `A-Rows` 列 → `DC-PLAN-NO-STATS`（hint 没生效，拿到的只是估计计划）。

为什么是这条路（`planner.ts` 注释，真库踩出来的两个坑）：

- **不能用会话级 `STATISTICS_LEVEL = ALL`**：语句只要在实例里任何会话以 TYPICAL 解析过（最典型：先在 SQL 标签跑过再点「执行计划」），Oracle 就复用那个不采集统计的旧子游标，不生成新 child。带 `GATHER_PLAN_STATISTICS` 提示的文本是另一个 SQL_ID，才稳定采集。测试断言整条路径里从不出现 `STATISTICS_LEVEL`。
- **不能靠客户端 `maxRows` 截断**：被取消的游标不发布运行时统计，`PREV_SQL_ID` 也不指向它。所以限行交给服务端 `FETCH FIRST`，游标自然结束。
- **不能按 `V$SQL.SQL_TEXT` 匹配**：它把换行换成空格；`PREV_SQL_ID` 在语句自然结束后才可靠，所以执行与定位之间不能碰会话（取消后也什么都不查）。

解析（`normalizeOraclePlan`）：找含 `| Id |` 与 `Operation` 的表头行，按列名定位 `Id / Operation / Name / Rows|E-Rows / Cost / A-Rows / A-Time`；`Id` 去掉 `*`（Predicate Information 的标记），深度 = `Operation` 前导空格数 − 1；`TABLE ACCESS*` → `table`，`INDEX*` → `index`；`A-Time` 的 `00:00:00.01` → 10 ms，也认 `12us / 1.5ms / 2s`（`planTimeMs`）；上限 60 节点 / 30 表（SDK `planNormalizer` 默认）。`summary` 取根节点（Id 0）的成本 / 估计行 / 实际行 / 实际耗时，并说明 `A-Rows / A-Time` 只描述前 1000 行。估计计划与实际计划共用这一个解析器。

## 服务器会话（sessions）

- `list`：`v$session WHERE type = 'USER'`，知道本会话 SID 时 `AND s.sid <> :1` 排除自己，`ORDER BY last_call_et DESC`。先试带 `sql_id` 的 full 列，列不存在就改 basic 并记住。`self: true` 由 connect 时取到的 SID 判定。语句文本可选：`SELECT sql_id, MIN(sql_text) FROM v$sql WHERE sql_id IN (…) GROUP BY sql_id`，读不到（非断连）就留 `statement: null`。
- `kill`：id 必须是非负整数（`DC-SESSION-ID`）；杀自己 → `DC-SESSION-SELF`；sid 不在最近一次列表里 → `not-found DC-SESSION-NOT-FOUND`；然后 `ALTER SYSTEM KILL SESSION '<sid>,<serial#>' IMMEDIATE`（serial# 来自上一次 `list`）。

## 数据编辑（edit）

`buildSimpleEdit` 的 hooks（`dialect.ts`）：`quoteIdentifier` 用 `"`，`qualify` 成 `"SCHEMA"."TABLE"`，占位符 `:n`（SDK 传 1 起位置，减 1 后交给 `oracleDialect.placeholder`），`literal` 同上，`keyComparison` 未设置，摘要是英文（`INSERT n values into …` / `UPDATE … · n values · key …` / `DELETE FROM … · key …`）。

`comparable` = `oracleComparable`：**只有 character 与 bool 列参与乐观比对的 WHERE**。原因（注释）：node-oracledb 可能把 DATE / TIMESTAMP 作为 JS `Date` 返回（丢亚毫秒）、把 NUMBER / FLOAT 作为 JS number（大整数与小数被舍入），把这些读出来的值再绑定回去不能保证复现存值，所以不能用来加宽 WHERE；LOB、LONG、JSON、XMLTYPE 则是 `=` 不支持或文本形态不忠实。测试钉住：`NUMBER` / `TIMESTAMP` / `RAW` / `CLOB` / `JSON` 全部 false，一次 UPDATE 的 `expected` 只剩 `"NAME" = :3 AND "FLAG" = :4`。

## 错误分类

`classifyOracleError`（`errors.ts`）按 ORA 号查表；`driverCode` 用原始 code，没有就 `ORA-xxxxx`。已是 `DriverFault` 的原样返回。

| 条件 | kind |
|---|---|
| 1013 | `cancelled` |
| 1017、28000–28003 | `auth` |
| 942、1031、1039、4043 | `permission` |
| 904、2289 | `not-found` |
| 1、2290–2294、1400、12899、1438、22905 | `constraint` |
| 3113、3114、3135、12170、1012、12541、12150、12154、12505、12514、12521、12528、12543、12560、12564 | `disconnect` |
| 54、60、4021、8177、1555、30006 | `transient`（唯一 `retryable: true` 的一类） |
| 900–989，除 942 | `syntax` |
| 消息含 `PLS-00201` / `must be declared` | `unsupported` |
| `NJS-5xx`，或消息含 not connected / connection closed·lost·reset / end-of-file on communication channel | `disconnect` |
| `NJS-` 码且消息含 timeout（`callTimeout` 到期的 NJS-123） | `timeout`（唯一可重试的另一类） |
| 其它 | `unknown` |

会话层：`disconnect` 与 `protocol`（`DC-BUSY` 除外）把会话标 `#broken`。`isUnknownIdentifierError`（904 / 905 / 906 / 933 / 934 / 936 或 `syntax`）是目录 / 会话查询「列不存在就退回」的判据。

## 测试与验证

- `test/drivers/oracle.test.ts`：假 `oracledb`——`FakeConnection` 记录每次 `execute` 的 sql / binds / options，`handler` 按 SQL 应答，`break / commit / rollback / close` 计数；`FakeResultSet` 的 `getRows` 切片、close 计数。连接层用 `createOracleRuntime(id, { getConnection })` 注入，会话层直接 `new OracleSession(conn, env)`。覆盖 manifest、入口、连接校验（含注入用例）、codec、dialect、错误分类、edit、execute / 续取 / 取消 / 事务、probe 降级、`describe` 折叠、`CURRENT_SCHEMA`、两条计划路径。
- 合约套件样本：`execute SELECT 1 FROM dual`、namespace `['APP']`、`describe / ddl { namespace: ['APP'], name: 'ITEMS' }`、一条 insert edit；断言两产品 13 个能力全部 present 且非 `unknown`，`planner.analyze` 的 `exercised` 为 false（probe 已经跑过）。
- `test/plan-normalization.test.ts`：Oracle 23ai Free 实测的 `ALLSTATS LAST +COST` 形状（`|*  2 |` 标记谓词步骤）与 `planTimeMs`。
- 真库矩阵 `test/integration/driver-matrix.integration.test.ts`：`DC_ORACLE_URL`（`oracle://user:pass@host:port/service`，tls disabled）与 `DC_OB_ORACLE_URL`，未设置即 skip。流程：connect → probe → `SELECT 1` → 续取 5 行 3 批并在同会话复用 → namespaces / objects / describe → 估计计划与实际计划（树须带 `actualRows`）→ routines / search / sessions → 事务 commit 与 rollback。已验证版本按支持矩阵 §9：Oracle AI Database 26ai Free 23.26.3.0.0（`gvenzl/oracle-free:23-slim`，@1521/FREEPDB1）；OB-Oracle 未验证。

## 已知限制

- OB-Oracle 只是「按 Oracle 模式启用」，拿到企业版租户后用 `DC_OB_ORACLE_URL` 复核。
- PL/SQL 匿名块是共用切分器的已知限制：`BEGIN / DECLARE` 归 `maintain`（可能写），`/` 故意不作批分隔符（`manifest.ts`）。
- 只读只有策略层；无主键的表不能编辑；乐观比对只有字符与 bool 列参与。
- 实际计划的 `A-Rows / A-Time` 只描述前 1000 行，且需要可读的 `V$` 目录；估计计划需要可读的 `PLAN_TABLE`。
- `array` / `opaque` 不能绑定也不能渲染为字面量；`namespace` 只有一层。
- `callTimeout` 到期时 PL/SQL 块（如 `DBMS_SESSION.SLEEP`）要等块自己返回才看到中断（实测 3 s 的 sleep 在 3.0 s 以 NJS-123 结束），普通 SQL 则在 2.0 s 左右被打断；两者之后会话都可用。
- 会话语句文本依赖 `v$sql` 可读；`fetchAsString` 被拒绝时回退默认表示（decode 两种都认）。
