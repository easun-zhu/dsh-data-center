# @dsh-data-center/driver-oracle 实现说明

> 两个产品 `oracle` / `oceanbase-oracle`，node-oracledb 6.10 Thin 模式（`lib` 已构建，不改 SDK），Easy Connect `host:port/service`，Oracle 最低 12c。Oracle 路径已在 **Oracle 23ai Free（23.26.3.0.0，`gvenzl/oracle-free:23-slim`）** 真库验证（`test/integration/oracle-matrix.integration.test.ts`，`DC_ORACLE_URL`）；**OceanBase Oracle 模式没有真机**，与 Oracle 共用实现、按 profile 启用，OB 相关分支只由单元测试覆盖（伪造 NJS / ORA 错误），见「待真机验证」。接口概念见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)。

驱动 id `oracledb`、版本 `1.0.0`、Cordis 插件名 `dc-driver-oracle`；`oracledb` 打进 bundle，预算 hard 8 MiB / warn 7 MiB。

## 文件

| 文件 | 职责 |
|---|---|
| `manifest.ts` / `profile.ts` | 能力声明、SQL 词法 profile、两产品差异表 |
| `runtime.ts` / `config.ts` / `schema.ts` | 连接：校验、拨号、NLS、`CURRENT_SCHEMA`（小写名大写重试） |
| `session.ts` | 执行、游标续取、取消、事务镜像、编译诊断、`setNamespace` |
| `oracledb.ts` / `oracledb-types.ts` | node-oracledb 的窄接口与模块级 fetch 设置 |
| `values.ts` | 值编解码（CellValue ⇄ 原生值） |
| `dialect.ts` | 字面量、占位符、编辑 hooks |
| `errors.ts` / `compile.ts` | 错误分类；PL/SQL 编译诊断与发往服务器的语句文本 |
| `catalog.ts` | 目录、同义词链、例程、会话管理 |
| `planner.ts` | EXPLAIN PLAN / 实际计划与 `DC-PLAN-AMBIGUOUS` |

## 结果模型（apiVersion 3）

- 一次 `execute` 直接发 `conn.execute(sql, binds, { outFormat: ARRAY, extendedMetaData: true, maxRows: maxRows + 1, fetchArraySize: fetchSize, autoCommit: !managed, resultSet, fetchTypeHandler })`。无列 → `status{commandTag, affectedRows}`；有列 → `rows`，`hasMore` 是唯一续取开关；`continuable` 且是行语句（首关键字 ∈ SELECT/WITH/TABLE/VALUES/EXPLAIN/SHOW/DESCRIBE/DESC 且非锁读）才开 `resultSet` 游标，`getRows(maxRows + 1)` 多出的一行留作 `#pendingRawRow`。
- 占位符 `:1 … :n`，`params` 经 `oracleValueCodec.encode` 按位置绑定。`outParams` / 多结果集不支持（未声明 `paramModes` / `nextResultSet`）。
- `warnings[]`：DDL 的 `result.warning`（`NJS-700`）与 PL/SQL 编译器警告（下文「编译诊断」）。
- 发往服务器的文本（`compile.ts` `wireSqlOf`）：用户文本原样，两处例外——`CREATE` 的 PL/SQL 单元以 `END` 结尾时补上终止符 `;`（共用切分器会去掉尾随 `;`，Oracle 的 PL/SQL DDL 语法要求它）；带 `maxCellBytes` 的请求在末尾加标记注释 `\n/* dc:cell-limit */`（node-oracledb 按 SQL 文本缓存语句及其 LOB 取回类型，受限读与不受限读不能共用一条缓存）。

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
- `INTERVAL DAY TO SECOND` / `YEAR TO MONTH`：node-oracledb 给对象 `{days,hours,minutes,seconds,fseconds}` / `{years,months}`，转成 PostgreSQL 文本 `1 day 02:03:04.5` / `1 year 6 mons`（负值 `-03:00:00`、`-1 year 6 mons`）；绑定回 `INTERVAL '…'` 文本（`1 02:03:04`、`1-6`）。manifest `literals.intervalLiteral` 改为 **`unit-text`**（Oracle 没有 ISO 8601 持续时间字面量），`dialect.literal()` 渲染 `INTERVAL '1 02:03:04' DAY TO SECOND` / `INTERVAL '1-6' YEAR TO MONTH`。

## 值映射（`values.ts`）

模块级 fetch：`fetchAsString = [NUMBER, DB_TYPE_JSON]`、`fetchAsBuffer = []`。CLOB/NCLOB/BLOB 由每次 execute 的 `fetchTypeHandler` 决定：无 `maxCellBytes` → 字符串 / Buffer；有上限 → 保留 `Lob` 定位符，`getData(1, maxCellBytes)` 只读前多少字节（CLOB 按 UCS-2 码元），超长标 `truncated: true`；游标页同理，待定行只读一次。

| 原生 | LogicalType / Cell | 备注 |
|---|---|---|
| `NUMBER`（含 `FLOAT`、`REAL`） | `decimal`（服务器精确文本，`.5`、`-.5` 原样） | 只有 `NUMBER(p[,s])` 且 p>0 才拼精度：node-oracledb 对无标度 NUMBER 报 `precision 0 / scale -127`，**不拼**成 `NUMBER(0,-127)` |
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

`classifyOracleError`：已是 DriverFault 的原样返回；有 `errorNum` 的永不 `unknown`。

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
| `NJS-040/123/510`、`DPI-1067` | `timeout`；`NJS-045` → `transient`；`NJS-000/5xx` → `disconnect`；其它 `NJS-0xx/9xx`（绑定数不符等）→ `data` |
| 无号无码 | `unknown` |

`details`：`position` = node-oracledb 0 基 `offset` + 1；00001（23ai 消息带表和列）、01400、12899 → `table`/`column`；00001/02290/02291/02292/… → `constraint`，表名不在消息里时从 `describe()` 记住的「约束→表」缓存补（`rememberConstraintTable`）；1438/1453/1456/1086 给 `hint`。

会话层：`disconnect`/`protocol` 把会话标 `#broken`。

## 连接与会话

- `connect`：`callTimeout = statementMs` 在握手前设好（NLS 与 `CURRENT_SCHEMA` 也受限）；NLS 语句、`SYS_CONTEXT` 探测、`ALTER SESSION SET CURRENT_SCHEMA` 都经 `raceAbort`（signal 中止 → `cancelled`，超过 `connectMs` → `timeout`），迟到的连接在 `onLate` 关闭。
- 小写模式名：`"dc_s5"` 报 ORA-01435 时按字典拼写重试 `"DC_S5"`；目录与 `defaultSchema` 用服务器接受的那个拼写（绑定比较大小写敏感）。
- `setNamespace(namespace)`：不重连，直接 `ALTER SESSION SET CURRENT_SCHEMA`（同样大写重试），目录默认模式随之切换。`ping()` = `SELECT 1 FROM dual`；`reset()` 关游标 + 回滚。
- 在途跟踪：`#inFlight` 计数，`cancel()` 只在有语句在途时 `break()`——实测对**空闲**连接 `break()` 会让**下一条**语句报 ORA-01013；若 break 发出后语句却正常结束（未被消费），驱动先发 `SELECT 1 FROM dual` 吸收残留的 break。
- 取消的实测边界：普通 SQL 立刻被打断（ORA-01013 → `cancelled`）；PL/SQL 块（如 `DBMS_SESSION.SLEEP`）要等块返回才看到中断；`callTimeout` 到期 → `NJS-123`（`timeout`，可重试）；之后会话都可用。

## 事务

- `begin([isolation, readOnly])`：`SET TRANSACTION ISOLATION LEVEL READ COMMITTED|SERIALIZABLE`，只读连接或 `readOnly` → `SET TRANSACTION READ ONLY`（`readOnlyBegin: true`）；其它隔离级别 → `unsupported DC-ISOLATION-UNSUPPORTED`；OB 不识别 `SET TRANSACTION` 时回退 `SELECT 1 FROM DUAL`（`beginFallback`）。事务内所有语句 `autoCommit: false`。
- `status()`：`{ open, aborted: false, isolation? }`。Oracle 没有「已中止」状态；`open` 以 `conn.transactionInProgress` 为准（DDL 隐式提交、死锁回滚整笔事务都如实反映），拿不到标志时按 `transactionEffect` + 隐式提交关键字（`CREATE ALTER DROP TRUNCATE GRANT REVOKE COMMENT RENAME PURGE AUDIT NOAUDIT ANALYZE`）本地判断。`isolation` 来自 begin 选项或手写 `SET TRANSACTION`。
- `savepoint(name)` / `rollbackTo(name)`：`SAVEPOINT "x"` / `ROLLBACK TO SAVEPOINT "x"`（`limits.savepoints: true`；名字规则同 Host，`^[A-Za-z_][A-Za-z0-9_]{0,63}$`，否则 `unsupported DC_SAVEPOINT_NAME`）。
- `commit()` 返回 `{ commandTag: 'COMMIT' }`：事务已不存在时 Oracle 的 COMMIT 也是成功的空操作，`open` 置 false。隐式提交后 managed 模式仍保持（后续 DML 又开新事务，须先 commit/rollback 才能 begin）。
- 实测事实：语句级失败（除零、ORA-01086）不关闭事务；ORA-00060 只回滚语句，事务仍在；autocommit 下手写 `SET TRANSACTION` 立即被提交（`open: false`）；`v$ses_optimizer_env` 把 READ COMMITTED 拼成 `read_commited`。

## 编译诊断（`compile.ts`）

Oracle 对编译失败的 `CREATE OR REPLACE PROCEDURE/FUNCTION/PACKAGE [BODY]/TRIGGER/TYPE BODY`、`CREATE FORCE VIEW`、`ALTER … COMPILE` 回「成功」并带 `result.warning{code:'NJS-700'}`。驱动解析语句头的单元名/类型（支持 `OR REPLACE`、`EDITIONABLE`、`FORCE`、带引号名、`schema.name`），执行后读 `ALL_ERRORS`（`sequence > 0`，`type IN (...)`）：

- `ATTRIBUTE = 'ERROR'` → 抛 `data`（driverCode `NJS-700`）：`DC.S5_BAD [procedure] was created with compilation errors (ORA-24344): PLS-00201: identifier 'NOPE' must be declared (line 1, col 31)`，`details.hint` 提示对象 INVALID；`PL/SQL: …` 附属行不重复。
- `ATTRIBUTE = 'WARNING'`（`PLW-*`，需会话 `PLSQL_WARNINGS` 打开）→ `warnings[]`（level `warning`，`code` 为 `PLW-xxxxx`）。

匿名块的 `dbms_output.put_line` 不取回（23ai 没有 `DBMS_OUTPUT.ISENABLED`，不启用/关闭用户会话的输出缓冲）。

## 目录（`catalog.ts`）

| 方法 | 做法 |
|---|---|
| `namespaces` | `all_users WHERE oracle_maintained='N'`（OB 静态列表回退），默认模式 `isDefault` |
| `objects({kinds})` | `all_objects` 中 TABLE / VIEW / MATERIALIZED VIEW / SEQUENCE / TRIGGER / TYPE / SYNONYM（例程由 `routines()`）。物化视图在 `all_objects` 同时有 TABLE 行，用 `all_mviews` 关联只列一次；嵌套表与 `generated='Y'` 的分区对象排除。`details`：序列 `{minValue,maxValue,incrementBy,cycle,order,cacheSize,lastNumber}`、触发器 `{table,timing,event,status}`、同义词 `{target:{schema,name[,dbLink]}}`（链尾）、类型 `{hasBody}` |
| `describe` | 同义词先沿 `all_synonyms` 解析到基表（≤ 5 层，DB 链接 → `unsupported DC-SYNONYM-DBLINK`），`ref` 指向基表。列：`all_tab_cols`（ALL_TAB_COLUMNS 没有 `VIRTUAL_COLUMN`，而且 23ai 会多出 JSON 隐藏列 `SYS_IME_OSON_*`，用它过滤 `HIDDEN_COLUMN`）+ `all_col_comments` + `DATA_DEFAULT`（identity 列不给默认值）；主键/索引（`ALL_CONSTRAINTS.INDEX_NAME` 识别 P/U 约束索引，`DESCEND` 方向，函数索引 `partial`）；FK + `DELETE_RULE`；CHECK（`SEARCH_CONDITION_VC`，缺则 LONG `SEARCH_CONDITION`，`IS NOT NULL` 不算）；触发器（`BEFORE/AFTER/INSTEAD OF`、`INSERT, UPDATE`）；分区（`all_part_tables` + `all_part_key_columns` → `{strategy:'RANGE'|'RANGE/HASH', key}`）；表/列注释。旧字典缺列时退基本查询 |
| 行身份 | `deriveRowIdentity(…, { uniqueKeyFallback:false, rowidAliases:['ROWID'] })`：有主键用主键；堆表/物化视图无主键 → `{kind:'rowid', columns:['ROWID']}` 并在 `columns` 末尾补伪列 `{name:'ROWID', logicalType:'text', editable:false, generated:true}`；视图不给 ROWID。唯一键候选仍列在 `rowIdentityCandidates`。`edit.build` 的 WHERE 为 `"ROWID" = :1`，绑定字符串即可（无需 `CHARTOROWID`，真库验证 UPDATE/DELETE） |
| `ddl` | `DBMS_METADATA.get_ddl`（序列、触发器、类型同样可用）；同义词取基对象；OB 回退 `SHOW CREATE` |
| `routines({kinds})` | PROCEDURE / FUNCTION / PACKAGE（`hasBody`）/ PACKAGE BODY；独立例程带 `signature`（`all_arguments`，如 `(number, varchar2)`；独立子程序不能重载，重载只在包内） |
| `routineSource` | `name` 或 `name(signature)`，`ref.kind` 可指定 `package` / `package-body`（同名时默认显示规格）；签名不匹配 → `not-found` 并列出候选 |
| `search` | `all_objects` LIKE，含新类型 |
| `sessions.list` | `v$session`：`waitEvent = WAIT_CLASS:EVENT`，`blockedBy` = `BLOCKING_SESSION` + `FINAL_BLOCKING_SESSION`，本会话也列出并标 `self`（按 `AUDSID` 判定）；语句文本可选自 `v$sql`；`EVENT`/`BLOCKING_SESSION` 列不存在退基本查询 |
| `sessions.kill` | 仅 `terminate`（`ALTER SYSTEM KILL SESSION 'sid,serial#' IMMEDIATE`），`cancel` → `unsupported`（`limits.modes:['terminate']`）。开发者账号（`DB_DEVELOPER_ROLE`）没有 ALTER SYSTEM：真库上是 `permission ORA-01031` |

## 执行计划

估计计划 `EXPLAIN PLAN + DBMS_XPLAN.DISPLAY`、实际计划（`GATHER_PLAN_STATISTICS` 包装 + `FETCH FIRST 1000` + `DISPLAY_CURSOR`，`PREV_SQL_ID` 定位）路径不变。新增：读计划前查 `plan_table` / `v$sql_plan` 的 `object_owner, object_name`，同一裸名对应多个 schema 时抛 `data DC-PLAN-AMBIGUOUS`（`DBMS_XPLAN` 只打印 `object_name`，树会指错表；估计计划仍清理 PLAN_TABLE 行；实际计划的 V$SQL_PLAN 不可读时跳过该检查）。`FOR UPDATE` 由 Host 门禁拒绝，驱动不特殊处理。

## 字面量与编辑（`dialect.ts`）

`literal()`：`NULL`、bool → `1/0`、`float-special` → `NaN/Infinity`、`bytes` → `HEXTORAW('hex')`、`date` → `DATE '…'`、`timestamp/timestamptz` → `TIMESTAMP '… [.fff] [+HH:MM]'`（ISO `T` 与 `Z` 改写成 Oracle 语法）、interval → `INTERVAL '…' DAY TO SECOND | YEAR TO MONTH`、json → 字符串；截断值、`array`、`opaque` → `undefined`。`comparable`（乐观并发 WHERE）：文本、bool、NUMBER 系（精确文本）、RAW 可比；DATE/TIMESTAMP（毫秒）、LOB/LONG/JSON/XMLTYPE 不可比。

## 样本表与测试

- `test/drivers/oracle-samples.ts`：`errorSamples` 80 条（ORA / PLS / NJS 伪造错误 → kind、retryable、details）、`lexicalSamples` 97 条（`q'[a;b]'`、`nq'…'`、`'it''s'`、带 `;` 的引号标识符、嵌套注释、`--`、匿名块、嵌套子程序、前向声明、CREATE PROCEDURE/FUNCTION/TRIGGER/PACKAGE [BODY]/TYPE [BODY]、`/` 终止符、MERGE、WITH、GRANT、`COMMENT ON … IS 'a;b'`、仅注释、无尾随 `;`、连续 `;`、CRLF）。`test/drivers/oracle.test.ts` 用 `checkErrorSamples` / `checkLexicalSamples` 与合约套件跑它们。
- `test/drivers/oracle.test.ts`（51 项）：假 `oracledb`（`FakeConnection`/`FakeResultSet`/`FakeLob`），覆盖 manifest、入口、连接校验、fetch 设置、codec、截断、列元数据、字面量、错误样本、编辑（含 ROWID 键）、execute/游标/LOB 续取、取消与残留 break 吸收、事务（保存点、隔离、只读、DDL 隐式提交、服务器标志）、OB 回退、编译诊断、probe 降级、目录（含同义词链、ROWID 身份、折叠函数）、会话（等待事件、阻塞者）、`setNamespace`、连接（小写模式重试、握手可取消）、合约套件、计划（含 `DC-PLAN-AMBIGUOUS`）。
- `test/integration/oracle-matrix.integration.test.ts`（13 项，`DC_ORACLE_URL`）：夹具重建；全类型往返；LOB 截断；事务矩阵；PL/SQL 编译诊断；错误分类矩阵（约束 details、位置、取消、callTimeout 超时、死锁 ORA-00060）；会话管理（等待事件、阻塞者、kill 的权限拒绝）；目录（新类型、describe 全项、同义词链、例程、搜索）；ROWID 编辑；计划（估计/实际/锁读/歧义）；`setNamespace` + ping/reset；续取；清理。
- `test/integration/driver-matrix.integration.test.ts` 的 Oracle 两项（`DC_ORACLE_URL`、`DC_OB_ORACLE_URL`）保持不变。

## 限制与待真机验证

- **微秒 / DB 侧时区**：Thin 模式 `Date` 路径只有毫秒，`timestamptz` 用本地偏移渲染；需要微秒请 `TO_CHAR`。
- **OceanBase Oracle 模式**：无真机。NJS/ORA 分类、`SET TRANSACTION` 回退、`SHOW CREATE` 回退、静态维护 schema 列表、`EVENT/BLOCKING_SESSION` 缺列的基本查询回退只由单元测试覆盖；OB 的 `EXPLAIN`/`V$` 可用性、`DBMS_METADATA` 是否存在待真机复核。
- `DC-PLAN-AMBIGUOUS` 的真库用例需要两个 schema 下的同名表：`dc`（DB_DEVELOPER_ROLE）不能 `CREATE USER`，矩阵里该用例在权限不足时跳过，由单元测试覆盖。
- `ALTER SYSTEM KILL SESSION` 需 ALTER SYSTEM 权限；开发者账号得到 `permission`。
- CHAR 保留 Oracle 的空格填充；JSON 列拿到的是服务器重新序列化后的文本（非用户原文）。
- 独立子程序不能重载；`routines()` 的 `signature` 只对独立例程，包内重载不单列。
- 匿名块的 `dbms_output` 不取回；多结果集 / OUT 参数不支持；`namespace` 只有一层。
- `WITH FUNCTION …` 内联 PL/SQL 函数的切分是共用切分器的已知限制（SDK），样本表未收录。
