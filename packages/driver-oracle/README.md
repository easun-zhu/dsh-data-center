# @dsh-data-center/driver-oracle 实现说明

> 原生 Oracle 产品 `oracle`，node-oracledb 6.10 Thin 模式（`lib` 已构建，不改 SDK），Easy Connect `host:port/service`，Oracle 最低 12c。已在 **Oracle 23ai Free（23.26.3.0.0，`gvenzl/oracle-free:23-slim`）** 真库验证。OceanBase Oracle 不再注册为 Oracle Thin 产品：它使用 OceanBase 自己的协议和驱动，归属 `driver-jdbc` 的 `oceanbase-oracle` 预设。SQL 目录、计划、类型、错误和方言内核已经迁到 `database-kit/oracle`，仍由 JDBC 复用。接口概念见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)。

驱动 id `oracledb`、版本 `2.0.1`、Cordis 插件名 `dc-driver-oracle`；`oracledb` 打进 bundle，预算 hard 8 MiB / warn 7 MiB。`catalog.ts` 等旧路径在本包内只保留指向共享内核的薄重导出，实际实现和测试见 [database-kit/oracle](../database-kit/src/oracle)。

## 文件

| 文件 | 职责 |
|---|---|
| `manifest.ts` / `profile.ts` | 能力声明与 SQL 词法 profile；知识内核来自 `database-kit/oracle` |
| `runtime.ts` / `config.ts` / `schema.ts` | 连接：校验、拨号、NLS、`CURRENT_SCHEMA`（小写名大写重试） |
| `session.ts` | 执行、游标续取、取消、事务镜像、编译诊断、`setNamespace` |
| `oracledb.ts` / `oracledb-types.ts` | node-oracledb 的窄接口与模块级 fetch 设置 |
| `values.ts` | 值编解码（CellValue ⇄ 原生值） |
| `dialect.ts` | 字面量、占位符、编辑 hooks |
| `errors.ts` / `compile.ts` | 错误分类；PL/SQL 编译诊断与发往服务器的语句文本 |
| `catalog.ts` | 目录、同义词链、例程、会话管理 |
| `planner.ts` | EXPLAIN PLAN / 实际计划与 `DC-PLAN-AMBIGUOUS` |

## 结果模型（apiVersion 3）

- 一次 `execute` 直接发 `conn.execute(sql, binds, { outFormat: ARRAY, extendedMetaData: true, maxRows: maxRows + 1, fetchArraySize: fetchSize, autoCommit: !managed, resultSet, fetchTypeHandler })`。无列 → `status{commandTag, affectedRows}`；有列 → `rows`，`hasMore` 是续取开关；`continuable` 且是行语句（首关键字 ∈ SELECT/WITH/TABLE/VALUES/EXPLAIN/SHOW/DESCRIBE/DESC 且非锁读）才开 `resultSet` 游标，`getRows(maxRows + 1)` 多出的一行留作 `#pendingRawRow`。续取 chunk 始终带 `warnings: []`。
- `DialectRuntime.placeholder` 统一 **1 起始**：`:1 … :n`；编辑 hooks 直接传位置，不再自行减一。`params` 经 `oracleValueCodec.encode` 按位置绑定。`outParams` / 多结果集不支持（未声明 `paramModes` / `nextResultSet`）。
- 请求级 `timeoutMs` 在执行期间临时覆盖连接的 `callTimeout`，成功/失败均在 `finally` 恢复连接默认（连接建立时的 `timeouts.statementMs`）；未传则沿用连接默认。Host 的外层 deadline 仍负责整条语句（含多轮 RTT）的总时限。
- `warnings[]`：DDL 的 `result.warning`（`NJS-700`）与 PL/SQL 编译器警告（下文「编译诊断」）。
- 发往服务器的文本（`compile.ts` `wireSqlOf`）：用户文本原样，两处例外——`CREATE` 的 PL/SQL 单元以裸 `END` 或具名 `END label` / `END "label"` 结尾时补上终止符 `;`（共用切分器会去掉尾随 `;`，Oracle 的 PL/SQL DDL 语法要求它；`ALTER … COMPILE`、普通 SQL 不补）；带 `maxCellBytes` 的请求在末尾加标记注释 `\n/* dc:cell-limit */`（node-oracledb 按 SQL 文本缓存语句及其 LOB 取回类型，受限读与不受限读不能共用一条缓存）。

## 时间精度路径（实测结论）

真库实测 node-oracledb 6.10 Thin（23ai）：

| 设置 | `TIMESTAMP(6)` = `.789123456` 的返回 |
|---|---|
| 默认（无 `fetchAsString`） | JS `Date`，**毫秒**（`.789`） |
| `fetchAsString: [DB_TYPE_TIMESTAMP]` / `fetchInfo{type:STRING}` / `fetchTypeHandler→STRING` | `Date#toString()`：`Mon Jan 01 2024 12:34:56 GMT+0800 (中国标准时间)` —— 微秒与时区都丢，且不是任何 NLS 格式 |

所以驱动**不再**把 TIMESTAMP 设成 STRING 取回，而是走 `Date`：

- `DATE` / `TIMESTAMP` / `TIMESTAMP WITH LOCAL TIME ZONE`：node-oracledb 用 Node 进程时区的字段填 `Date`，本地 getter 读回的就是库里的墙上时间 → `temporal{subtype:'timestamp', value:'YYYY-MM-DD HH:MM:SS.mmm', precision:3}`。Oracle `DATE` 带时间，映射为 `timestamp`。
- `TIMESTAMP WITH TIME ZONE`：`Date` 是瞬时，用**本地偏移**渲染 `… +08:00`（`subtype:'timestamptz'`）；DB 侧原时区（`TZR`）在 Thin 的 `Date` 路径拿不到。
- 微秒在 JS `Date` 路径**不保真**（23ai `TIMESTAMP(6)` 只剩毫秒）；要微秒需用户 `TO_CHAR(col, '…FF6')`，README 明示这是 Thin 模式的限制。
- 绑定：`temporal` 以文本绑定；连接时 `NLS_DATE_FORMAT='YYYY-MM-DD HH24:MI:SS'`、`NLS_TIMESTAMP_FORMAT='…FF'`、`NLS_TIMESTAMP_TZ_FORMAT='…FF TZH:TZM'`，所以 `YYYY-MM-DD HH:MM:SS[.ffffff] ±HH:MM` 文本隐式转换正确（真库验证 `+08:00`、`Z`、`-05:30`）。
- `INTERVAL DAY TO SECOND` / `YEAR TO MONTH`：node-oracledb 给对象 `{days,hours,minutes,seconds,fseconds}` / `{years,months}`，转成 PostgreSQL 文本 `1 day 02:03:04.5` / `1 year 6 mons`（负值 `-03:00:00`、`-1 year 6 mons`）。`fseconds` 按**整数纳秒**精确保留九位并处理真实进位，不再用 `toFixed(6)` 丢掉或错舍入接近一秒的部分；绑定回 `INTERVAL '…'` 文本（`1 02:03:04`、`1-6`）。manifest `literals.intervalLiteral` 改为 **`unit-text`**（Oracle 没有 ISO 8601 持续时间字面量），`dialect.literal()` 渲染 `INTERVAL '1 02:03:04' DAY TO SECOND` / `INTERVAL '1-6' YEAR TO MONTH`。

## 值映射（`values.ts`）

模块级 fetch：`fetchAsString = [NUMBER, DB_TYPE_JSON]`、`fetchAsBuffer = []`。CLOB/NCLOB/BLOB 由每次 execute 的 `fetchTypeHandler` 决定：无 `maxCellBytes` → 字符串 / Buffer；有上限 → 保留 `Lob` 定位符，`getData(1, maxCellBytes)` 只读前多少字节（CLOB 按 UCS-2 码元），超长标 `truncated: true`；游标页同理，待定行只读一次。LOB 物化与 `getRows()` 在同一个在途 `#tracked` 范围内，abort/cancel 会触发 `break()`；每个 locator 在 `finally` 中 `await close()`（异步 close 的真 API），读取失败时关闭本页剩余 locator。

| 原生 | LogicalType / Cell | 备注 |
|---|---|---|
| `NUMBER`（含 `FLOAT`、`REAL`） | `decimal`（服务器精确文本，`.5`、`-.5` 原样） | 只有 `NUMBER(p[,s])` 且 p>0 才拼精度：node-oracledb 对无标度 NUMBER 报 `precision 0 / scale -127`，**不拼**成 `NUMBER(0,-127)`。合法的 `NUMBER(4,5)`（s>p）与 `NUMBER(10,-2)`（负 scale）完整保留 precision/scale，不能压成 `NUMBER(p)` 后误报 `scale:0`；负 scale 不写入 `CellValue.decimal.scale`（该字段为非负） |
| `BINARY_FLOAT` / `BINARY_DOUBLE` | `number`；`NaN`/`Infinity`/`-Infinity`（JS 数或 STRING 取回的文本）→ `float-special` | 绑定回 `NaN` 等文本 |
| 23ai `BOOLEAN` | `bool`（node-oracledb 返回 JS boolean；1/0、`'true'` 也认） | 绑定 1/0（23ai 验证） |
| `TIMESTAMP[(n)]` / `DATE` | `timestamp`（毫秒） | `precision` 来自元数据 |
| `TIMESTAMP … WITH [LOCAL] TIME ZONE` | `timestamptz`，本地偏移 | |
| `INTERVAL …` | `interval`，PG 文本 | |
| `VARCHAR2/NVARCHAR2/CHAR/NCHAR/CLOB/NCLOB/LONG` | `text`（CHAR 保留 Oracle 的空格填充） | |
| `RAW/LONG RAW/BLOB` | `bytes`（`length` 为解码字节数，截断时等于上限） | |
| `JSON` | `json{raw}`（服务器自己的文本，Oracle 会重新序列化；大整数精确） | |
| 其它（`XMLTYPE`、`SDO_GEOMETRY`…） | `opaque{reason:'unsupported-type'}` | |

列元数据：`VARCHAR2/CHAR/RAW` 的 `length` 来自 `byteSize`；`NUMBER(p,s)` → `precision/scale`；`TIMESTAMP(n)` → `precision`。`encode`：`int64/decimal` 以字符串绑定（不经 JS number）、`bytes` → Buffer、`json` → 原文、`array/opaque` → `unsupported`。

## 错误分类（`errors.ts`）

`classifyOracleError`：已是 DriverFault 的原样返回；有 `errorNum` 的永不 `unknown`。**node-oracledb 已改写的 `NJS-…` / `DPI-…` 客户端码优先于保留的旧 `errorNum`**：例如 ORA-00028/00600 被改写成 `NJS-500` 但仍带 `errorNum=28/600` 时必须按 `disconnect`，否则死会话会被当成语句级 `data/transient` 而不标 broken。

| 条件 | kind |
|---|---|
| 1013 | `cancelled` |
| 1017、28000–28003 | `auth` |
| 1031、1039、1456（READ ONLY 事务内写） | `permission` |
| 904、942、1918、2289、4043、4080、1435（用户/模式不存在） | `not-found`（904/1918 带 `details.column`） |
| 1、955、1400、1408、2266、2267、2290–2294、2300、2436、12899、1438、22905 | `constraint` |
| 3113、3114、3135、12170、1012、1034、1089、12541、12150、12154、12505、12514、12521、12528、12543、12560、12564、12571、12638、12161、28547、**12100–12599** | `disconnect` |
| 54、60（死锁）、2049、4021、8177、1555、30006、4030、4031、006xx、7445 | `transient`（`retryable: true`） |
| 900–999（除 904/942/955） | `syntax` |
| 014xx、017xx、018xx、019xx、040xx、065xx、200xx、01xxx 及其它带号错误 | `data`（精确覆盖：1086、1453、4063、4098） |
| `PLS-00201`（`must be declared`） | `data`（用户单元的编译错误）；`isUnknownIdentifierError` 仍识别它供 OB 回退 |
| `NJS-040/123/510`、`DPI-1067` | `timeout`；`NJS-045`（无法加载 Thick binary）→ `unsupported`（非重试）；`NJS-000/5xx` → `disconnect`；其它 `NJS-0xx/9xx`（绑定数不符等）→ `data` |
| 无号无码 | `unknown` |

`details`：`position` = node-oracledb 0 基 `offset` + 1；00001（23ai 消息带表和列）、01400、12899 → `table`/`column`；00001/02290/02291/02292/… → `constraint`，表名不在消息里时从 `describe()` 记住的「约束→表」缓存补（`rememberConstraintTable`）。缓存键为 **schema+约束名**（从消息的 `SCHEMA.CONSTRAINT` 取 schema），不会把另一个 schema 的同名约束映射到本表；1438/1453/1456/1086 给 `hint`。

会话层：`disconnect`/`protocol` 把会话标 `#broken`。

## 连接与会话

- `connect`：`callTimeout = statementMs` 在握手前设好（NLS 与 `CURRENT_SCHEMA` 也受限）；NLS 语句、`SYS_CONTEXT` 探测、`ALTER SESSION SET CURRENT_SCHEMA` 都经 `raceAbort`（signal 中止 → `cancelled`，超过 `connectMs` → `timeout`），迟到的连接在 `onLate` 关闭。兼容产品的宽容 NLS 仅忽略语句级 syntax/unsupported/data/not-found，**绝不吞 timeout/cancel/disconnect/auth/permission**；超时的旧 execute 不会与后续握手探测并发复用同一连接。
- 小写模式名：`"dc_s5"` 报 ORA-01435 时按字典拼写重试 `"DC_S5"`；目录与 `defaultSchema` 用服务器接受的那个拼写（绑定比较大小写敏感）。
- `setNamespace(namespace)`：不重连，直接 `ALTER SESSION SET CURRENT_SCHEMA`（同样大写重试），目录默认模式随之切换。`ping()` = `SELECT 1 FROM dual`；`reset()` 关游标 + 回滚。
- 在途跟踪：`#inFlight` 覆盖 `execute`、游标 `getRows` 与 LOB 物化，`cancel()` 只在有语句在途时 `break()`——实测对**空闲**连接 `break()` 会让**下一条**语句报 ORA-01013。break 本身异步：语句自然结束但 break Promise 尚未结算时，`#tracked` 先等待该 Promise，再决定是否先发 `SELECT 1 FROM dual` 吸收残留的 break，避免迟到 break 命中下一条无关语句。
- 取消的实测边界：普通 SQL 立刻被打断（ORA-01013 → `cancelled`）；PL/SQL 块（如 `DBMS_SESSION.SLEEP`）要等块返回才看到中断；`callTimeout` 到期 → `NJS-123`（`timeout`，可重试）；之后会话都可用。

## 事务

- `begin([isolation, readOnly])`：`SET TRANSACTION ISOLATION LEVEL READ COMMITTED|SERIALIZABLE`，只读连接或 `readOnly` → `SET TRANSACTION READ ONLY`（`readOnlyBegin: true`）；其它隔离级别 → `unsupported DC-ISOLATION-UNSUPPORTED`；OB 不识别 `SET TRANSACTION` 时回退 `SELECT 1 FROM DUAL`（`beginFallback`）。事务内所有语句 `autoCommit: false`。
- `status()` 返回判别联合：活动事务为 `{ state:'open', aborted:false, isolation?, readOnly? }`；结束后明确报 `ended(committed | implicit-commit | rolled-back | error-rollback | unknown)`，尚无事实时 `none`。`transactionInProgress` 是开闭真值（DDL 隐式提交、`ALTER SESSION` 不提交、手写 COMMIT/ROLLBACK 都按服务器标志），死锁 / 失败的关闭不能证明结果时报 `error-rollback` 或 `unknown`；拿不到协议标志时才用隐式提交规则辅助。`isolation` 来自 begin 选项或手写 `SET TRANSACTION`。
- `savepoint(name)` / `rollbackTo(name)`：`SAVEPOINT "x"` / `ROLLBACK TO SAVEPOINT "x"`（`limits.savepoints: true`；名字规则同 Host，`^[A-Za-z_][A-Za-z0-9_]{0,63}$`，否则 `unsupported DC_SAVEPOINT_NAME`）。
- `commit()` 返回 `{ commandTag: 'COMMIT' }`：事务已不存在时 Oracle 的 COMMIT 也是成功的空操作，`open` 置 false。**服务端确认事务已结束（真实 DDL 隐式提交、手写 COMMIT/ROLLBACK、失败 DDL 的前置提交）时同时清除 `#managed`**，后续同租约语句回到 `autoCommit: true`，与 Host「implicit-commit 后 run 保持租约继续 autocommit」的语义一致，并可立即 begin 新事务。只有真正失败且服务端事务仍 open（如只读事务内写、未知保存点）才保持 managed。
- 实测事实：语句级失败（除零、ORA-01086）通常不关闭事务；ORA-00060 的可见范围随服务器处置，因此 `status()` 只按 `transactionInProgress` 报仍 open 或明确 rollback 结束态；autocommit 下手写 `SET TRANSACTION` 立即被提交并报 `ended`；`v$ses_optimizer_env` 把 READ COMMITTED 拼成 `read_commited`。

## 编译诊断（`compile.ts`）

Oracle 对编译失败的 `CREATE OR REPLACE PROCEDURE/FUNCTION/PACKAGE [BODY]/TRIGGER/TYPE BODY`、`CREATE FORCE VIEW`、`ALTER … COMPILE` 回「成功」并带 `result.warning{code:'NJS-700'}`。驱动解析语句头的单元名/类型（支持 `OR REPLACE`、`EDITIONABLE`、`FORCE`、带引号名、`schema.name`；**quoted schema 保留大小写**，只有 unquoted 名才 upper-case），执行后读 `ALL_ERRORS`（`sequence > 0`，`type IN (...)`）。`ALTER … COMPILE` 不发往服务器时不会乱补 PL/SQL 终止符；具名 `END proc_name` / `END "P"` 从 Host 切分后的文本会正确补 `;`。

- `ATTRIBUTE = 'ERROR'` → 抛 `data`（driverCode `NJS-700`）：`DC.S5_BAD [procedure] was created with compilation errors (ORA-24344): PLS-00201: identifier 'NOPE' must be declared (line 1, col 31)`，`details.hint` 提示对象 INVALID；`PL/SQL: …` 附属行不重复。
- `ATTRIBUTE = 'WARNING'`（`PLW-*`，需会话 `PLSQL_WARNINGS` 打开）→ `warnings[]`（level `warning`，`code` 为 `PLW-xxxxx`）。

匿名块的 `dbms_output.put_line` 不取回（23ai 没有 `DBMS_OUTPUT.ISENABLED`，不启用/关闭用户会话的输出缓冲）。

## 目录（`catalog.ts`）

| 方法 | 做法 |
|---|---|
| `namespaces` | `all_users WHERE oracle_maintained='N'`（OB 静态列表回退），默认模式 `isDefault` |
| `objects({kinds})` | `all_objects` 中 TABLE / VIEW / MATERIALIZED VIEW / SEQUENCE / TRIGGER / TYPE / SYNONYM（例程由 `routines()`）。物化视图在 `all_objects` 同时有 TABLE 行，直接按 `MATERIALIZED VIEW` 行去重，不依赖 OceanBase Oracle V4.3.0 才引入的 `all_mviews`；嵌套表与 `generated='Y'` 的分区对象排除。`details`：序列 `{minValue,maxValue,incrementBy,cycle,order,cacheSize,lastNumber}`、触发器 `{table,timing,event,status}`、同义词 `{target:{schema,name[,dbLink]}}`（链尾）、类型 `{hasBody}` |
| `describe` | 同义词先沿 `all_synonyms` 解析到基表（≤ 5 层，DB 链接 → `unsupported DC-SYNONYM-DBLINK`），`ref` 指向基表。**物化视图的 `objectType` 优先返回 MATERIALIZED VIEW（先于 ALL_OBJECTS 同时存在的 TABLE 行）**，因此 describe/DDL 不再被误认普通表。列：`all_tab_cols`（ALL_TAB_COLUMNS 没有 `VIRTUAL_COLUMN`，而且 23ai 会多出 JSON 隐藏列 `SYS_IME_OSON_*`，用它过滤 `HIDDEN_COLUMN`）+ `all_col_comments` + `DATA_DEFAULT`（identity 列不给默认值）；主键/索引（`ALL_CONSTRAINTS.INDEX_NAME` 识别 P/U 约束索引，`DESCEND` 方向，函数索引 `partial`）；FK + `DELETE_RULE`；CHECK（`SEARCH_CONDITION_VC`，缺则 LONG `SEARCH_CONDITION`；只过滤恰好是单个标识符 `IS NOT NULL` 的自动非空约束，`n > 0 AND name IS NOT NULL` 这类复合 CHECK 保留）；触发器（`BEFORE/AFTER/INSTEAD OF`、`INSERT, UPDATE`）；分区（`all_part_tables` + `all_part_key_columns` → `{strategy:'RANGE'|'RANGE/HASH', key}`）；表/列注释。旧字典缺列时退基本查询 |
| 行身份 | `deriveRowIdentity(…, { uniqueKeyFallback:false, rowidAliases:['ROWID'] })`：有主键用主键；堆表/物化视图无主键 → `{kind:'rowid', columns:['ROWID']}` 并在 `columns` 末尾补伪列 `{name:'ROWID', logicalType:'text', editable:false, generated:true}`；视图不给 ROWID。唯一键候选仍列在 `rowIdentityCandidates`。`edit.build` 的 WHERE 为 `"ROWID" = :1`，绑定字符串即可（无需 `CHARTOROWID`，真库验证 UPDATE/DELETE） |
| `ddl` | `DBMS_METADATA.get_ddl`（序列、触发器、类型同样可用）；同义词取基对象；OB 回退 `SHOW CREATE` |
| `routines({kinds})` | PROCEDURE / FUNCTION / PACKAGE（`hasBody`）/ PACKAGE BODY；独立例程带 `signature`（`all_arguments`，如 `(number, varchar2)`；独立子程序不能重载，重载只在包内） |
| `routineSource` | `name` 或 `name(signature)`，`ref.kind` 可指定 `package` / `package-body`（同名时默认显示规格）；签名不匹配 → `not-found` 并列出候选 |
| `search` | `all_objects` LIKE，含新类型；`options.kinds` **下推到内层 WHERE**，在种类过滤后再 `ROWNUM <= limit`，其它种类的结果不会占满 limit 饿死所请求种类 |
| `sessions.list` | `v$session`：`waitEvent = WAIT_CLASS:EVENT`，`blockedBy` = `BLOCKING_SESSION` + `FINAL_BLOCKING_SESSION`，本会话也列出并标 `self`（按 `AUDSID` 判定）；语句文本可选自 `v$sql`；`EVENT`/`BLOCKING_SESSION` 列不存在退基本查询 |
| `sessions.kill` | 仅 `terminate`（`ALTER SYSTEM KILL SESSION 'sid,serial#' IMMEDIATE`），`cancel` → `unsupported`（`limits.modes:['terminate']`）。开发者账号（`DB_DEVELOPER_ROLE`）没有 ALTER SYSTEM：真库上是 `permission ORA-01031` |

## 执行计划

估计计划 `EXPLAIN PLAN + DBMS_XPLAN.DISPLAY`、实际计划（`GATHER_PLAN_STATISTICS` 包装 + `FETCH FIRST 1000` + `DISPLAY_CURSOR`，`PREV_SQL_ID` 定位）路径不变。OceanBase Oracle 的 profile 改用直接 `EXPLAIN` 作为估计计划，并用 OceanBase 自己的 `SELECT * FROM TABLE(SYS.DBMS_XPLAN.DISPLAY_CURSOR())` 读取最近一次执行计划的 `REAL.ROWS / REAL.TIME(us)` 作为实际计划，不访问 `PLAN_TABLE` / `V$SESSION` / `V$SQL_PLAN`；它的 `V$*` 系统视图统一限定为 `SYS.V$*`，避免业务 `CURRENT_SCHEMA` 把裸名解析成 `GAPS.V$SESSION`。原生 Oracle 读计划前检查 `plan_table` / `v$sql_plan` 的 `object_owner, object_name`，同一裸名对应多个 schema 时抛 `data DC-PLAN-AMBIGUOUS`。Host 的 `ExplainRequest` 已携带 `params / verbose / buffers / costs / timeoutMs` 并完整透传：Oracle 无法绑定 EXPLAIN 参数时抛 `unsupported / DC-PLAN-BINDS`；`verbose / buffers` 明确 `unsupported / DC-PLAN-OPTION-UNSUPPORTED`；`costs:false` 对估计计划移除 DBMS_XPLAN 的 `+COST`；`timeoutMs` 映射到请求截止时间。

## 字面量与编辑（`dialect.ts`）

`literal()`：`NULL`、bool → `1/0`、`float-special` → Oracle 原生常量 `BINARY_DOUBLE_NAN/INFINITY`（带 BINARY_FLOAT 列提示时用 `BINARY_FLOAT_*`，负无穷用一元负号），不再输出非法的裸 `NaN/Infinity`；`bytes` → `HEXTORAW('hex')`、`date` → `DATE '…'`、`timestamp/timestamptz` → `TIMESTAMP '… [.fff] [+HH:MM]'`（ISO `T` 与 `Z` 改写成 Oracle 语法）、interval → `INTERVAL '…' DAY TO SECOND | YEAR TO MONTH`、json → 字符串；截断值、`array`、`opaque` → `undefined`。`comparable`（乐观并发 WHERE）：文本、bool、NUMBER 系（精确文本）、RAW 可比；DATE/TIMESTAMP（毫秒）、LOB/LONG/JSON/XMLTYPE 不可比。`edit.buildBatch` 复用同一 hooks，把同形状多条 insert 合成一条多行 `VALUES`（占位符连续 `:1..:n`，params 按表列顺序 × 行）；`data.edit.limits.batchInsert: true` 与合同套件覆盖。

## 样本表与测试

- `test/drivers/oracle-samples.ts`：`errorSamples` 含真实 node-oracledb 改写后的 `NJS-500 + 旧 errorNum` 样本（→ disconnect）与真实 `NJS-045` 文案（→ unsupported）；另有 ORA / PLS / NJS 错误 → kind、retryable、details，及 97 条 `lexicalSamples`（`q'[a;b]'`、`nq'…'`、`'it''s'`、带 `;` 的引号标识符、嵌套注释、`--`、匿名块、嵌套子程序、前向声明、CREATE PROCEDURE/FUNCTION/TRIGGER/PACKAGE [BODY]/TYPE [BODY]、`/` 终止符、MERGE、WITH、GRANT、`COMMENT ON … IS 'a;b'`、仅注释、无尾随 `;`、连续 `;`、CRLF）。`test/drivers/oracle.test.ts` 用 `checkErrorSamples` / `checkLexicalSamples` 与合约套件跑它们。
- `test/drivers/oracle.test.ts`（63 项）：假 `oracledb`（`FakeConnection`/`FakeResultSet`/`FakeLob`），除原覆盖外新增：`NUMBER(4,5)`/负 scale、纳秒 INTERVAL、Oracle float 常量 literal、具名 END 的 Host 切分→wire、NJS 改写优先级、LOB abort/错误关闭与在途跟踪、请求级 timeout 恢复、迟到 break 吸收、ALTER SESSION 真源与 DDL/手写 COMMIT 后 autocommit、MV describe/ddl、search kinds 下推、复合 CHECK、owner 约束缓存、quoted schema 编译归属、参数化 EXPLAIN 的 unsupported、宽容 NLS 不吞超时、`edit.buildBatch` 多行占位符。
- `test/integration/oracle-matrix.integration.test.ts`（16 项，`DC_ORACLE_URL`）：夹具重建；全类型往返；LOB 截断；事务矩阵（真实 ALTER SESSION 保持 open、DDL 后同租约 autocommit、再 begin）；PL/SQL 编译诊断；错误分类矩阵（约束 details、位置、取消、callTimeout 超时、死锁 ORA-00060）；会话管理（等待事件、阻塞者、kill 的权限拒绝）；目录（新类型、describe 全项、MV describe/ddl、同义词链、例程、search kinds+limit=1）；ROWID 编辑；计划（估计/实际/锁读/歧义）；`setNamespace` + ping/reset；续取；**新增真库回归**：具名 END 的 PROCEDURE/FUNCTION/PACKAGE [BODY]/TRIGGER 实际创建并调用、`NUMBER(4,5)`/负 scale、9 位纳秒 INTERVAL、Oracle NaN/Inf 字面量、真实多行 buildBatch INSERT、请求级 `timeoutMs=300` 打断 SLEEP 且连接恢复；清理。
- `test/integration/driver-matrix.integration.test.ts` 只保留原生 Oracle 目标；OceanBase Oracle 由 JDBC 集成测试覆盖。

## 限制与待真机验证

- **微秒 / DB 侧时区**：Thin 模式 `Date` 路径只有毫秒，`timestamptz` 用本地偏移渲染；需要微秒请 `TO_CHAR`。
- **OceanBase Oracle**：不在本包提供原生连接。Oracle 兼容内核保留 `oceanbase-oracle` profile 供 JDBC 适配器使用；真实企业版租户的协议与类型验证属于 JDBC 线路，不以社区版 MySQL 租户替代。
- `DC-PLAN-AMBIGUOUS` 的真库用例需要两个 schema 下的同名表：`dc`（DB_DEVELOPER_ROLE）不能 `CREATE USER`，矩阵里该用例在权限不足时跳过，由单元测试覆盖。
- `ALTER SYSTEM KILL SESSION` 需 ALTER SYSTEM 权限；开发者账号得到 `permission`。
- CHAR 保留 Oracle 的空格填充；JSON 列拿到的是服务器重新序列化后的文本（非用户原文）。
- 独立子程序不能重载；`routines()` 的 `signature` 只对独立例程，包内重载不单列。
- 匿名块的 `dbms_output` 不取回；多结果集 / OUT 参数不支持；`namespace` 只有一层。
- `WITH FUNCTION …` 内联 PL/SQL 函数的切分是共用切分器的已知限制（SDK），样本表未收录。
- **产品边界**：Oracle EXPLAIN PLAN 不能在文本 DDL 中绑定参数，因此该组合明确不支持；实际执行事务状态仍只以 `transactionInProgress` 为服务器事实，Host 的风险提示不会替代执行后的 Driver 状态复核。
