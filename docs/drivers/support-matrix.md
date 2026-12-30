# 支持矩阵

本文是 dsh-data-center 的支持矩阵：产品 × 能力、命名空间与连接字段、语句分类、Client 能力、Config 默认值、存储域、RPC 方法、AI 工具、真库测试矩阵与体积预算。每一格都来自各驱动 `manifest.ts`（`features` / limits、`namespaces`、`fields`、`secretSlots`、`authoring`）、`probe()`、`packages/data-center/src/shared/features.ts`（13 个已注册 `FeatureId`，Host 切片位于 `src/host/features/`）、`shared/api.ts` 与 `host/config.ts`；改动 manifest、`ROUTES` 或 `CONFIG_RANGES` 时必须同步更新本文。校正基线为 SDK **apiVersion 3**：`results[]`、status 结果、`outParams`、`hasMore` 数据事实 + `continuable` 游标开关、判别联合事务 `status()`、稳定 event id 诊断、`maxBytes` 分页预算、limits 与完整 `OBJECT_KINDS`。运行前置：DeepSeek Harness `engines.dsh >=0.4.0-rc.1`，Node ≥ 24（仅构建需要），用 JDBC 时另需 Java 11+。

章节沿用既有编号以便引用：「产品 × 能力矩阵」为 §1（limits 一览 §1.1、说明 §1.2），「命名空间、连接字段与词法事实」为 §2，「语句切分与分类」为 §3，「Client 能力清单」为 §4，「Config 默认值」为 §5，「存储四域」为 §6，「RPC 方法清单」为 §7，「Agent 工具」为 §8，「真库矩阵」为 §9；「体积预算」不在原编号内。

状态图例：✅ 声明可用且无门禁 · 🔍 声明可用，但运行时由 `probe()` 按版本/权限/只读模式门禁（不满足即 `unavailable(reason)`）· ❌ 未声明（`unsupported`）· — 不适用。

## 目录

- [产品 × 能力矩阵](#产品--能力矩阵)
- [命名空间、连接字段与词法事实](#命名空间连接字段与词法事实)
- [语句切分与分类](#语句切分与分类)
- [Client 能力清单](#client-能力清单)
- [Config 默认值](#config-默认值)
- [存储四域](#存储四域)
- [RPC 方法清单](#rpc-方法清单)
- [Agent 工具](#agent-工具)
- [真库矩阵](#真库矩阵)
- [体积预算](#体积预算)

## 产品 × 能力矩阵

核心注册的 13 个 `FeatureId`（`shared/features.ts`，Host 切片在 `host/features/`）：

`query.execute` · `query.cancel` · `result.continue` · `transaction.managed` · `catalog.browse` · `catalog.ddl` · `catalog.routines` · `catalog.search` · `planner.estimated` · `planner.analyze` · `session.list` · `session.kill` · `data.edit`

`query.execute` · `query.cancel` · `transaction.managed` 是必需能力（`REQUIRED_FEATURE_IDS`），每个产品都必须声明。

| 能力 | MySQL（`mysql`） | OceanBase-MySQL（`oceanbase-mysql` 原生） | PostgreSQL（`postgres`） | SQLite（`sqlite`） | Oracle（`oracle`） | OceanBase-Oracle（`oceanbase-oracle`，JDBC） |
|---|---|---|---|---|---|---|
| `query.execute` | ✅ | ✅ | ✅ 🔍 最低 12（低于则 `unavailable(version)`） | ✅ | ✅ 🔍 最低 12c（`minimumMajor: 12`） | ✅ |
| `query.cancel` | ✅ `protocol` | ✅ `protocol` | ✅ `protocol` | ✅ `destroy-session`（杀 runner 子进程后重开） | ✅ `protocol`（`break()`） | ✅ `protocol` |
| `result.continue` | ✅ `offset` + `nextResultSet` | ✅ `offset` + `nextResultSet` | ✅ `cursor` | ✅ `cursor` | ✅ `cursor` | ✅ `cursor` |
| `transaction.managed` | ✅ 4 档隔离 / 保存点 / 只读 | ✅ 同 MySQL | ✅ 3 档隔离 / 保存点 / 只读 | ✅ `serializable`（无保存点 / 无只读 begin） | ✅ 2 档隔离 / 保存点 / 只读 | ✅ 同 Oracle（保存点 / 隔离 / 只读按 Oracle 模式启用，待企业版租户复核） |
| `catalog.browse` | ✅ | ✅ | ✅ 🔍 最低 12 | ✅ | ✅ | ✅ |
| `catalog.ddl` | ✅ | ✅ | ✅ 🔍 最低 12 | ✅ | ✅ | ✅ |
| `catalog.routines` | ✅ 🔍 `information_schema.ROUTINES` 可读 | ✅ 🔍 同左 | ✅ 🔍 最低 12 | ❌ 包内不提供过程/函数 | ✅ `kinds: procedure / function / package / package-body` | ✅ 同 Oracle |
| `catalog.search` | ✅ | ✅ | ✅ 🔍 最低 12 | ✅ | ✅ | ✅ |
| `planner.estimated` | ✅ 🔍 `EXPLAIN FORMAT=JSON`，失败回落文本 | ✅ 🔍 同左 | ✅ 🔍 最低 12 | ❌ 不提供执行计划 | ✅ 🔍 `PLAN_TABLE` 可读 | ✅ 🔍 直接 `EXPLAIN <SQL>` 并读取 `Query Plan`，不依赖 `PLAN_TABLE`，待企业版租户复核 |
| `planner.analyze` | ✅ 🔍 版本门禁 ≥ 8.0.18，实跑 `EXPLAIN ANALYZE` | ✅ 🔍 纯 probe | ✅ 🔍 最低 12 | ❌ | ✅ 🔍 包装 `GATHER_PLAN_STATISTICS` + `V$SESSION.PREV_SQL_ID` + `DBMS_XPLAN.DISPLAY_CURSOR` | ✅ 🔍 实跑 `FETCH FIRST 1000` + `SYS.DBMS_XPLAN.DISPLAY_CURSOR()` 读取 `REAL.ROWS / REAL.TIME`，不依赖 `V$SESSION` / `PLAN_TABLE`，待企业版租户复核 |
| `session.list` | ✅ | ✅ | ✅ 🔍 最低 12 | ❌ 无服务器会话概念 | ✅ 🔍 `V$SESSION` 可读（公共同义词） | ✅ 🔍 `SYS.V$SESSION` 可读（显式限定，不随业务 schema 解析） |
| `session.kill` | ✅ `cancel` + `terminate` | ✅ `cancel` + `terminate` | ✅ `cancel` + `terminate` | ❌ | ✅ `terminate`（`ALTER SYSTEM KILL SESSION` 需 `ALTER SYSTEM` 权限） | ✅ `terminate` |
| `data.edit` | ✅ | ✅ 同 MySQL | ✅ 🔍 最低 12 | ✅ `rowid` 或 `INTEGER PRIMARY KEY` 为行身份 | ✅ `rowidAliases: ['ROWID']`（无主键堆表按 ROWID 编辑） | ✅ 同 Oracle |

**JDBC（`driver-jdbc`）** 每个保存的 JDBC 配置是一个产品，能力由预设（`src/manifest.ts` `featuresFor`）决定；上表的 OceanBase-Oracle 列表示该内置 JDBC 预设，不是原生 `driver-oracle` 产品。通用深度对任何驱动都声明：`query.execute`（`paramModes: in / out / inout`）· `query.cancel`（`protocol`）· `result.continue`（`cursor` + `nextResultSet`）· `transaction.managed`（隔离档 / 保存点 / 只读 begin 取自预设）· `catalog.browse` · `catalog.search` · `catalog.routines` · `data.edit`（MySQL 兼容模式与 OceanBase Oracle 加 `batchInsert`，Oracle 兼容模式声明 `rowidAliases: ['ROWID']`）；MySQL / PostgreSQL / Oracle / OceanBase MySQL / OceanBase Oracle 复用 `database-kit` 的共享知识，再加 `catalog.ddl` · `planner.estimated` / `planner.analyze`（MySQL / PostgreSQL 兼容模式 `params: true`，Oracle 兼容模式不支持参数化 EXPLAIN）· `session.list` / `session.kill`（Oracle 与 OceanBase Oracle 仅 `terminate`）。OceanBase 两个预设使用 `com.oceanbase.jdbc.Driver`、`jdbc:oceanbase://` 与 `useCursorFetch=true` / `useServerPrepStmts=true`，都声明只读事务（Connector/J 以 `SET SESSION TRANSACTION READ ONLY / READ WRITE` 实现）；接入方式显式选择 OBServer、ODP 集群、ODP SERVICE 或完整登录名，端口按接入方式推导。JDBC Oracle 预设把目标 `schema` 通过 `ALTER SESSION SET CURRENT_SCHEMA` 应用（小写名在 ORA-01435 时重试大写），OceanBase Oracle 则用 URL 的默认 Schema 路径；MySQL / OceanBase MySQL 的 JDBC 会话同样按服务器能力探测 `EXPLAIN`、`EXPLAIN ANALYZE` 与 `information_schema.ROUTINES`，并复用原生 MySQL 的编辑规则（含 JSON 键比较）。JDBC Oracle 兼容会话在连接时设置 NLS 文本格式，桥把 OceanBase Connector/J 的 `BINARY_FLOAT / BINARY_DOUBLE / TIMESTAMP WITH [LOCAL] TIME ZONE / ROWID` 专有类型码映射为数值 / 时区时间 / 文本，并在每笔托管事务结束时恢复物理连接的初始只读与隔离级别。通用模式没有执行计划、会话管理与 DDL。

### limits 一览

| `feature.limits` | MySQL | OB-MySQL | PostgreSQL | SQLite | Oracle | OB-Oracle |
|---|---|---|---|---|---|---|
| `query.execute.paramModes` | `in` `out` `inout` | `in` `out` `inout` | 未声明（仅绑定参数） | 未声明 | 未声明 | 未声明 |
| `result.continue.mode` | `offset` | `offset` | `cursor` | `cursor` | `cursor` | `cursor` |
| `result.continue.nextResultSet` | `true` | `true` | 未声明 | 未声明 | 未声明 | 未声明 |
| `transaction.managed.isolations` | `read-uncommitted` `read-committed` `repeatable-read` `serializable` | 同左 | `read-committed` `repeatable-read` `serializable` | `serializable` | `read-committed` `serializable` | 同左 |
| `transaction.managed.savepoints` | `true` | `true` | `true` | `false` | `true` | `true` |
| `transaction.managed.readOnlyBegin` | `true` | `true` | `true` | `false` | `true` | `true` |
| `session.kill.modes` | `cancel` `terminate` | `cancel` `terminate` | `cancel` `terminate` | — | `terminate` | `terminate` |
| `catalog.routines.kinds` | 未声明 | 未声明 | 未声明 | — | `procedure` `function` `package` `package-body` | 同左 |
| `data.edit.rowidAliases` | 未声明 | 未声明 | 未声明 | 未声明（`rowid` 身份） | `ROWID` | `ROWID` |

- **`limits` 不写 = 无限制**（`validateManifest` 以 `FEATURE_LIMITS_SCHEMAS` 校验形状）；`transaction.managed` 不写 limits 时 Host 读成 `isolations: []`、`savepoints: false`、`readOnlyBegin: false`——隔离级别 / 只读 begin 的按钮就不出现。
- Client 按 limits 决定可见性：隔离级别下拉只列 `isolations`，只读开关只在 `readOnlyBegin`，保存点只在 `savepoints`；会话面板的「取消查询 / 断开会话」按 `session.kill.modes` 显示；`continue.mode === 'offset'` 时结果网格提示「按偏移重查，无 ORDER BY 时顺序不保证」。
- 只有声明了 `query.execute.limits.paramModes` 的产品才接受 `paramModes`（MySQL / OceanBase-MySQL 的 `CALL` OUT / INOUT 参数；JDBC 配置同样声明）。

### 说明

- **声明 vs 探测**：manifest 回答「产品理论上能否」，`probe()` 回答「此版本、此账号、此只读模式、此刻能否」。`CapabilityService` 把二者合并为 `EffectiveCapabilities`：未声明 → 永远 `unavailable(unsupported)`；已声明且 probe 给出结果 → 以 probe 为准；probe 未覆盖 → 按声明。
- **PostgreSQL 版本门禁**：`minServerVersion: '12'` 写在 `query.execute / query.cancel / result.continue / transaction.managed` 之外的全部声明上；probe 低于 12 时所有已声明能力统一 `unavailable(version)`。
- **MySQL 5.7**：`planner.analyze` 对 < 8.0.18 报 `unavailable(version)`，其余能力照常。
- **TLS 语义统一 libpq**：`require` = 强制加密不校验证书；`verify-ca`（MySQL）校验证书链不校验主机名；`verify-full` 校验证书链 + 主机名（`sslCa` 可指定信任锚，否则系统信任库）。PostgreSQL 取值为 `disabled / prefer / require / verify-full`（没有 `verify-ca`）；MySQL / OceanBase-MySQL 为 `disabled / prefer / require / verify-ca / verify-full`；Oracle / OceanBase-Oracle 为 `disabled / prefer / require`；SQLite 无 TLS。MySQL 原生新建连接默认 `prefer`（优先 TLS、不校验证书，握手失败回退明文）；其他支持 TLS/SSL 的内置产品默认 `disabled`（不协商 TLS；Oracle 即明文 TCP）。生产或不可信网络应显式启用 TLS；MySQL / PostgreSQL 的证书字段只在 TLS 未禁用时显示。JDBC 预设仍默认关闭 TLS：MySQL `sslMode=DISABLED`、PostgreSQL `sslmode=disable`、OceanBase `useSSL=false`，Oracle Thin 使用明文 TCP URL。
- **Oracle `BEGIN / DECLARE`**：分类为 `maintain`（PL/SQL 匿名块可能写），不是事务控制；`anonymousBlock: true` 使整个块作为一条语句。
- **续取**：`hasMore` 是唯一续取开关（数据事实）；游标只在 `continuable` 时留在 continuation facet 上。PostgreSQL 用 `pg-cursor` 命名 portal（首读多取一行前瞻、续取同一 portal、不重查）；MySQL 按 `offset` 重查；Oracle / SQLite 用游标；MySQL 的结果续取路径还支持 `nextResultSet`（`CALL` 多结果集）。JDBC 一律 `cursor` + `nextResultSet`。
- **只读强制（`facts.readOnlyEnforcement`）**：MySQL `SET SESSION TRANSACTION READ ONLY` → `server`；PostgreSQL 读 `transaction_read_only` 实况 → `server` / `policy-only`；SQLite 以 `readOnly` 打开文件 → `server`；Oracle 无会话级只读 → 恒为 `policy-only`；JDBC 中 Connector/J 等服务端强制预设的只读连接 → `server`，Oracle JDBC 预设的 `Connection.setReadOnly` 只是驱动提示、仍为 `policy-only`。
- **OceanBase**：原生 `driver-oceanbase` 只提供 MySQL 模式的 OBServer / ODP 内嵌连接，已在 OceanBase CE 4.4.2.1 直连 OBServer 与 ODP 4.3.5 上闭环；Oracle 模式只由 JDBC / Connector/J 预设连接，商业企业版租户的真实协议与类型验证仍与社区版 MySQL 租户分开。
- **Oracle `ALTER SYSTEM KILL SESSION`**：本机测试账号无 `ALTER SYSTEM` 权限，只验证到拒绝分支；`session.kill` 的真库用例在有权限的账号下才能完整通过。

## 命名空间、连接字段与词法事实

| 产品 | `namespaces` | `fields`（key · role · 默认） | `secretSlots` | 标识符引用 | `supportsDollarQuote` | `supportsQQuote` | `anonymousBlock` |
|---|---|---|---|---|---|---|---|
| MySQL | `database`（一级，required） | host(localhost) · port(3306) · user · database（可选） · tls（默认 `prefer`，5 档） · sslCa / sslCert / sslKey（path，仅启用 TLS 时显示） | `password`（可选） | `` ` `` | ✗ | ✗ | ✗ |
| OceanBase-MySQL | `database`（一级，required） | host(localhost) · port（可空，直连 2881 / ODP 2883） · access · user · tenant / cluster / service（按接入方式显示：直连只显示 tenant，ODP 集群显示 tenant / cluster，ODP SERVICE 只显示 service，完整登录名隐藏三者） · database（可选） · tls（默认 `disabled`，5 档） · sslCa / sslCert / sslKey（仅启用 TLS 时显示） | `password`（可选） | `` ` `` | ✗ | ✗ | ✗ |
| PostgreSQL | `schema` | host(localhost) · port(5432) · user · database（可空） · ssl（默认 `disabled`，4 档） · sslCa / sslCert / sslKey（仅启用 TLS 时显示） | `password`（可选） | `"` | ✓ | ✗ | ✗ |
| SQLite | `database`（实际只有 `main`） | path（必填，`:memory:` 或文件） · busyTimeoutMs | （无；只读由连接记录 `access` 控制） | `"` | ✗ | ✗ | ✗ |
| Oracle | `schema` | host(localhost) · port(1521) · user · service（**必填**，Easy Connect 名） · tls（默认 `disabled`，`disabled / prefer / require`） | `password`（可选） | `"` | ✗ | ✓ | ✓ |
| OceanBase-Oracle（JDBC） | `database`（模式） | host · port（可空，直连 2881 / ODP 2883） · access · user · tenant / cluster / service（按接入方式显示：直连只显示 tenant，ODP 集群显示 tenant / cluster，ODP SERVICE 只显示 service，完整登录名隐藏三者） · database（默认 Schema） · properties | `password`（可选） | `"` | ✗ | ✓ | ✓ |
| JDBC（按 URL 模板生成） | PostgreSQL / Oracle 兼容：`schema`（PostgreSQL 默认 `public`）；MySQL 兼容：`database`（required）；其它模板无 `{database}` 时无命名空间 | host · port · service · database · user · schema（PostgreSQL / Oracle 兼容命名空间）· properties（keyValue，取自预设白名单） | `password`（可选） | 取自预设复用的原生包（通用模式 ANSI `"`） | 同预设 | 同预设 | 同预设 |

**`target.namespace` 作用于运行连接**（不只是目录过滤）：

- MySQL：`namespace[0]` 即物理连接打开的库；无 namespace 时回落记录的 `database` 选项。manifest 把 `database` 级标为 `required`：连接 `database` 可留空，但 SQL 标签必须先在下拉框选库。JDBC 的 MySQL 兼容模式同样以该库打开新会话。
- PostgreSQL：连接后 `SET search_path TO <schema>`。
- Oracle（原生与 JDBC 兼容模式）：连接后 `ALTER SESSION SET CURRENT_SCHEMA = "<schema>"`（小写 schema 名按字典大写重试）；OceanBase Oracle 的 schema 由 Connector/J URL 路径指定。
- SQLite：namespace 为 `['main']`，无切换。

### `SqlAuthoringProfile`（`authoring.version: 2`）

| 字段 | 作用 |
|---|---|
| `extraStringQuotes` / `escapeStringPrefixes` / `lineCommentRequiresWhitespace` / `executableComments` | 字符串与注释的词法边界（E-string、`N'…'`、`# 注释` 需空白、MySQL 可执行注释 `/*! … */`、`/*!80000 … */`） |
| `blockOpeners` | 过程体块开关键字（默认 `BEGIN CASE LOOP IF REPEAT`）；`END <word>` 按种类闭合 |
| `lockingReadPatterns` | 锁读语句（`FOR UPDATE`、`FOR SHARE`、`LOCK IN SHARE MODE`…）→ Host 按写风险处理 |
| `writingReadPatterns` | 可能写数据的「读」语句（`SELECT … INTO`、`NEXTVAL`、`PRAGMA`…）→ 升为 `write` / `maintain` |
| `implicitCommitKeywords` | 会隐式提交事务的语句关键字（MySQL / Oracle 的 DDL），只用于执行前提示；实际结束与否只认 `status().state === 'ended'` 的明确 disposition |
| `batchTerminator` | 批分隔符行（无则 `''`；Oracle `/` 刻意不设） |
| `literals`（`timestampLiteral` / `timestamptzLiteral` / `intervalLiteral` / `jsonLiteral`） | 字面量渲染 profile；`intervalLiteral` 取 `'unit-text'` 或 `'iso-8601'`（Oracle 用 `unit-text`） |

## 语句切分与分类

切分器只有一份：`packages/driver-sdk/src/sql-boundaries.ts`（`@dsh-data-center/driver-sdk/sql`；词法事实全部来自 `SqlAuthoringProfile`，锁读 / 写读 / 隐式提交转由 profile 的模式驱动）。Host 取得租约后使用 `session.authoring` 重新切分整个原始脚本；边界、语句数或风险发生变化立即拒绝执行。

| 规则 | 行为 |
|---|---|
| 顶层 `;` | 只在括号深度 0 且不在字符串 / 引用标识符 / 注释 / dollar 引号 / q 引号内时结束语句 |
| 批分隔符行 | `profile.batchTerminator` |
| Oracle 匿名块 | `anonymousBlock: true`：`BEGIN` / `DECLARE … END;` 是一条语句 |
| `CREATE <例程>` 体 | 从 `CREATE` 扫到例程对象关键字 → `BEGIN … END` 嵌套整体为一条；`PACKAGE` / `TYPE BODY` 的 `AS … END` 额外计层 |
| `$$…$$` / `q'[…]'` | `supportsDollarQuote` / `supportsQQuote` 时跳过 |
| 未闭合注释 / 字面量 / 全角 `；` | **fail-closed**：抛 `SqlBoundaryError`，Host 映射为 `database/bad-request`（带 `position`） |

分类（`classifySql`，在词法骨架上匹配）：

| 类别 | 风险 | 备注 |
|---|---|---|
| `read`（SELECT / SHOW / DESCRIBE / TABLE / VALUES…） | `read` | `lockingReadPatterns` / `writingReadPatterns` 匹配 → `write`；产品也可把语句直接归入 `read-lock`（按写风险处理，无策略开关） |
| `WITH` | — | 按结构解析 CTE 与外层主语句，逐 DML 语句头给出 `categories[]`；`noWhere` 按每个 UPDATE / DELETE 自身同层 WHERE 判 |
| `EXPLAIN` | `read`；带 `ANALY[ZS]E` → `write` | |
| `INSERT / UPDATE / DELETE / CREATE / ALTER` | `write` | `UPDATE / DELETE` 无 WHERE 标 `noWhere` |
| `DROP / GRANT / REVOKE` | `danger` | |
| `CALL / DO / SET / …`；Oracle `BEGIN`、`DECLARE` | `maintain` | |
| `BEGIN / COMMIT / ROLLBACK / SAVEPOINT` | `transaction` | `db_execute` 拒绝；策略开关为 `allowOther` |

风险级别：`read` · `read-lock` · `write` · `danger` · `maintain` · `unknown`。

## Client 能力清单

| 页面 / 区域 | 能力 |
|---|---|
| 结果区 · 语句结果 | 一条语句多个结果集 → 多个结果标签（`结果 1`、`结果 2`；多语句运行时 `语句 S · 结果 N`，标签按语句顺序交错）；DML / DDL 的 `status` 结果显示命令标签卡片（`INSERT 0 3`、`CREATE TABLE`）与 `affectedRows / changedRows`；`CALL` 的 OUT 参数显示在卡片与网格摘要行里 |
| 结果区 · 服务器消息 | 内联在产生它的结果标签 / 命令标签卡上（与错误卡片同级，不单独成页）：info / notice / warning 逐条显示级别、code / SQLSTATE、正文（PG NOTICE、MySQL warnings、PL/SQL 编译警告）；warning 琥珀色并在标题计 ⚠ 数；超过 10 条折叠为「显示全部 N 条」；可复制；续取页产生的消息挂在对应结果集上 |
| 结果区 · 摘要行 | 网格上方显示命令标签、影响 / 实际变更行数、OUT 参数（紧凑 pill）、耗时 |
| 结果区 · 「消息」 | 多语句运行的语句总览（命令标签、行数、OUT 参数、服务器消息逐条、错误） |
| 结果区 · 导出 | 7 格式全部走 Host 后台任务（csv / jsonl / json / markdown / html / xml / insert）；导出菜单显示当前 CSV 公式防护 / NULL 标记；INSERT 导出遇不可渲染列 → 任务日志 warn 告警 + 任务 message 计数 + 任务卡「⚠ N 条警告」 |
| 结果网格 | JSON 单元格保留服务器原文（淡色，双击查看 JSON 树）；NaN / Infinity 显示为文本；截断 LOB 显示 ✂ 与「已截断（原长 N）」；列头提示显示注释 / 默认值 / 精度 / 来源表；显示文本裁剪 512 字符（复制 / 查看器仍是全值）；排序 / 过滤 / 列显隐 / 固定列 / 列宽持久化；值查看器（text / JSON 树 / hex / 图片） |
| 事务 | 手动提交模式：事务条设置下次 BEGIN 的隔离级别与只读（按 limits）；活动事务显示隔离级别 / 只读 / 语句数 / 保存点列表（建立 / 回滚到）；`aborted` 红标；提交中止事务先确认（服务器将回滚）；DDL 隐式提交后事务如实结束并通知 |
| 对象树 / 对象浏览 | 13 种对象类型（含序列 / 触发器 / 类型 / 同义词 / 包 / 包体）的标签与图标；按类型 chip 过滤；「说明」列（序列参数、触发器时间 + 事件 + 表、同义词 → 目标）；同义词点击跳到底表；列注释 / 默认值列与列名提示；例程带签名（重载可分辨）；对象搜索 |
| 连接详情 · 数据 | Oracle 无主键堆表按 ROWID 编辑；列提示同网格；最多读前 200 行；乐观并发；编辑错误保留厂商码 |
| 连接详情 · 会话 | 「取消查询」与「断开会话」按 `session.kill.modes` 显示；等待事件、被谁阻塞（waitEvent / blockedBy） |
| 错误展示 | 统一错误卡：`[code] message`、kind 标签（`data` 与 `constraint` 同级）、厂商码 / SQLSTATE、约束名 / 表 / 列 / 语句位置 / 服务器 hint、trace id；运行错误、语句总览与表编辑共用 |
| 设置弹框「常规」 | 界面语言（中文 / English，与 dsh 语言设置共用）、「格式化」样式（关键字大小写 / 缩进）、结果集（`fetchSize` / 单结果行数上限 / 单结果大小上限）、执行历史开 / 关 / 清空 |
| 设置弹框「AI 策略」 | 执行策略 12 个开关（实时 policy）与「工作台预设能力」11 个开关 |
| 设置弹框「驱动」 | 驱动包列表（标签 / id / 版本 / 产品 / 来源）；卸载外置包；从本地目录加载 `node-pack`：确认后先只读校验纯 JSON manifest 与内容摘要，再凭 60 秒一次性 ticket 导入（信任确认）；Java 运行时（自动检测或手动目录、最大堆、空闲分钟）；JDBC 驱动按数据库类型：识别 jar、测试加载、保存 / 卸载，运行中的 JVM 表（JVM / 驱动 / 状态 / 内存 / PID）；桌面版的 Java 目录、驱动 jar、驱动包目录走系统对话框选择 |
| 设置弹框「高级」 | 全部运行限制（26 项数值 + 2 项导出设置），按连接 / 查询 / 浏览 / 事务 / 结果集 / 目录缓存 / 任务 / 导出分组，中英文名称、一句说明与单位，毫秒 / MB 同时以「15 秒」「1 GB」显示，原始键小字保留；热字段在下一次操作边界生效 |
| 设置弹框「诊断」 | 运行状态：运行时指标快照（会话 / run / 结果源 / 事务 / 任务队列 / zombie / 计数器）、生效 Config 与来源、驱动目录与版本 |
| 工具栏 | 执行当前 / 执行全部 / 停止 / 遇错继续、执行计划、格式化、发给 AI、提交模式与提交 / 回滚 |
| AI 面板 | 「新对话」· Workspace 下拉 · 主连接命名空间下拉 · 只读对比连接芯片 · 「在主会话中打开」；工具卡显示命令标签、影响 / 变更行数、OUT 参数、可折叠的输出消息（最多 20 条卡片 / 模型侧最多 100 条） |
| 其它 | 连接管理与导入导出、历史面板、任务面板、脚本文件夹、`@连接[/命名空间]` 绑定、生成 SQL 骨架、i18n（约 930 条 `t()` 源 key，中英文全覆盖） |

五个设置弹框都从工作台页头打开，按需加载为 `settings` chunk；插件不往 DSH 设置页注册条目。

## Config 默认值

部署期 `Config.runtime` 是 volatile 对象；热字段在下一次操作边界生效。下表即 `host/config.ts` 的 `CONFIG_RANGES`。

| 键 | 范围 | 默认 |
|---|---:|---:|
| `connections.connectTimeoutMs` | 1,000–120,000 | 15,000 |
| `connections.closeTimeoutMs` | 100–30,000 | 3,000 |
| `query.statementTimeoutMs` | 100–3,600,000 | 60,000 |
| `query.runTimeoutMs` | 1,000–3,600,000 | 300,000 |
| `query.cancelGraceMs` | 100–30,000 | 5,000 |
| `query.maxActiveRuns` | 1–64 | 8 |
| `query.maxQueuedRuns` | 0–256 | 16 |
| `query.queueWaitTimeoutMs` | 100–120,000 | 10,000 |
| `query.maxSessionsPerConnection` | 1–32 | 4 |
| `query.maxOpenSessions` | 1–256 | 32 |
| `query.eventLogEntries` | 128–16,384 | 2,048 |
| `query.eventLogTtlMs` | 60,000–86,400,000 | 1,800,000 |
| `browse.idleMs` | 60,000–86,400,000 | 900,000 |
| `browse.maxPinned` | 1–16 | 4 |
| `transactions.idleMs` | 30,000–3,600,000 | 300,000 |
| `results.ttlMs` | 60,000–86,400,000 | 1,800,000 |
| `results.sourceIdleMs` | 30,000–3,600,000 | 300,000 |
| `results.maxTotalMb` | 32–65,536 | 16,384 |
| `catalog.listCacheTtlMs` | 0–3,600,000 | 30,000 |
| `tasks.maxConcurrent` | 1–16 | 2 |
| `tasks.queueMax` | 0–256 | 16 |
| `tasks.queueWaitTimeoutMs` | 100–120,000 | 10,000 |
| `tasks.logBytes` | 16,384–4,194,304 | 262,144 |
| `tasks.artifactTtlMs` | 60,000–604,800,000 | 86,400,000 |
| `tasks.artifactMaxMb` | 1–16,384 | 1,024 |
| `tasks.artifactTotalMb` | 64–65,536 | 5,120 |
| `exports.csvFormulaGuard` | boolean | `true`（CSV 文本以 `= + - @`、制表符或回车开头时前置 `'`） |
| `exports.csvNullText` | text（≤ 32 字符） | `''`（NULL 单元格写入的文本） |

`results.fetchSize / maxRows / maxMb` 不在 Config 中：它们是 workspace 域的用户偏好，创建 run 时快照并由 Host 按硬上限 clamp。`maxCellBytes` 由 `maxMb` 推导下发。Agent 工具的 `db_read.maxRows`（1–500，默认 200）是另一套独立预算。

`query.statementTimeoutMs` 也作为 `ConnectRequest.timeouts.statementMs` 交给驱动：MySQL `SET SESSION max_execution_time`、PostgreSQL `SET statement_timeout`、Oracle node-oracledb `callTimeout`；JDBC 连接用它作语句 deadline。

## 存储四域

| 域 | 版本 | 内容 |
|---|---|---|
| `dsh_data_center_control` | 2（per-record） | `state`（`schemaVersion: 2` 原子聚合）：`connections` · `policy` · `bindings` · `credentialIntents` · `outbox` / `nextOutboxSeq` · `drivers`（JDBC 配置与 Java 设置） |
| `dsh_data_center_workspace` | 2（per-record） | `state`（`schemaVersion: 2` 原子聚合）：工作区文档 · 偏好 · `outbox` |
| `dsh_data_center_history` | 2（per-record） | `entries`：手动执行历史（`schemaVersion: 2`，含结构化错误）；声明 `invalidRecords: 'backup-and-skip'`，旧/损坏的可丢弃历史记录会移至备份并跳过，不阻止 Host 启动 |
| `dsh_data_center_tasks` | 2（per-record） | `tasks`：任务记录（`schemaVersion: 2`，终态 error 可带驱动结构化 details）；产物在 Host 数据目录 |

旧 `dsh_data_center` 域不打开、不读、不迁移；旧的 v1 连接导出文件与 `DC_DB_*` 凭据引用也不再读取，装前手动清理。连接导入 / 导出文件格式 `dsh-data-center/connections`（version 3）：`importConnections(file, { overwrite })` 返回 `{ imported, skipped }`，`skipped[].reason` ∈ `driver-missing | product-missing | invalid | duplicate-name`。

## RPC 方法清单

由 `scripts/generate-api.mjs` 从 `shared/api.ts` 的 `ROUTES` 生成 Host controller / 校验 / Client descriptors（DSH Remote namespace `database`）；"审计"列即 `RouteSpec.audit`，由 Remote 层统一记录 actor / outcome / 时长 / 错误码与有界 `detail`（id / name / kind / role / format / analyze / action，以及外置驱动与 JDBC 驱动 inspect / load / unload 的规范化 path 与 SHA-256 digest；不含 SQL、选项袋或秘密）。Remote 只接受 owner principal；Agent 必须走 `db_*` 工具与审批门。

| 分组 | 方法（参数） | 流 | 审计 action |
|---|---|---|---|
| bootstrap / 驱动 | `bootstrap()` · `listDrivers()` · `diagnostics()` | | |
| | `inspectExternalDriver(req: { path })` → `ExternalDriverCandidateView { ticket, path, driverId, version, label, contentDigest, expiresAt }` · `loadExternalDriver(req: { path, ticket })` → `DriverCatalogView` · `unloadExternalDriver(req: { driverId })` | | `driver.inspect` · `driver.load` · `driver.unload` |
| JDBC / Java | `jdbcSettings()` → `JdbcSettingsView` · `testJavaRuntime(req)` → `JavaRuntimeView` | | |
| | `inspectJdbcDriver(req)` → `JdbcDriverCandidateView` · `testJdbcDriver(req)` → `JdbcLoadTestView` · `saveJdbcDriver(req)` → `JdbcSettingsView` · `unloadJdbcDriver(req)` → `JdbcSettingsView` · `setJavaSettings(req)` → `JdbcSettingsView` | | `driver.inspect` · `driver.load` · `driver.unload` · `config.update` |
| 连接 | `listConnections()` · `listConnectionSessions()` · `connectConnection(connectionId, expectedRevision?)` · `disconnectConnection(connectionId)` | | |
| | `saveConnection(input)` · `deleteConnection(connectionId, expectedRevision)` · `testConnection(input)` | | `connection.save` · `connection.delete` · `connection.test` |
| | `exportConnections()` · `importConnections(file, options?)` | | `connection.export` · `connection.import` |
| 目标 | `getCapabilities(target)` · `getTargetSnapshot(target)` | | |
| 目录 | `listNamespaces(req)` · `listObjects(req)` · `describeObject(req)` · `getDdl(req)` · `listRoutines(req)` · `getRoutineSource(req)` · `searchObjects(req)` · `listServerSessions(req)` | | |
| | `killServerSession(req)`（`mode?: 'cancel' \| 'terminate'`） | | `session.kill` |
| 运行 | `startRun(req)`（`QueryRunRequest{ target, sql, transactionId?, maxRows?, fetchSize?, maxMb?, cancelOnDetach?, stopOnError? }`） · `runStatus(runId, afterSeq)` · `cancelRun(runId)` · `resultPage(req)` · `fetchMore(req)` · `releaseResult(req)` · `releaseRunResults(runId)` | | |
| | `watchRun(runId, afterSeq, signal)` | ✓ | |
| 事务 | `beginTransaction(req)` · `listTransactions()` · `watchTransactions(afterSeq, signal)` | ✓ | |
| | `savepointTransaction(req)` · `rollbackToSavepoint(req)` | | `transaction.savepoint` · `transaction.rollback-to` |
| | `commitTransaction(ref)` · `rollbackTransaction(ref)` | | `transaction.commit` · `transaction.rollback` |
| 实时 | `watchControl(afterSeq, signal)`（控制面失效事件流） | ✓ | |
| 计划 / 编辑 | `explain(req)` · `previewEdit(req)` · `previewEditBatch(req)` · `applyEdit(req)` | | `explain` · `edit.apply` |
| 偏好 / 历史 / 策略 | `getPreferences()` · `savePreferences(patch)` · `updateRuntimeLimits(patch)` · `listHistory(req)` · `deleteHistory(id)` · `clearHistory()` · `aiPolicy()` · `updateAiPolicy(patch, expectedRevision)` | | `config.update` · `policy.update` |
| 脚本 | `listScripts()` · `readScript(path)` · `writeScript(path, content)`（content ≤ 2,000,000 字符） | | `script.write` |
| 绑定 | `listSessionBindings(sessionId)` · `bindSession(input)` · `removeSessionBinding(sessionId, connectionId)` | | `binding.bind` · `binding.remove` |
| 任务 | `listTasks()` · `getTask(req)` · `listTaskArtifacts(req)` · `startExport(req)`（`ExportTaskRequest{ target, sql, format, filename?, maxRows?, table?, rowsPerInsert? }`） · `cancelTask(req)` · `deleteArtifact(req)` | | `task.export.start` · `task.cancel` · `artifact.delete` |
| | `watchTask(req, signal)` · `downloadArtifact(req, signal)` | ✓ | `artifact.download` |

审计 sink：append-only JSONL，64 MiB 时轮转为 `<path>.1`（保留一代）；轮转或写入失败通过 `db.audit.rotate-failed` / `db.audit.write-failed` 上报 Host 日志。

## Agent 工具

| 工具 | 参数白名单（`required` 加粗） | 行为 |
|---|---|---|
| `db_inspect` | `target` · `object` · `kind`（`objects \| routines \| sessions`） | 元数据；无 SQL；namespace 只来自 Host session binding，模型不能传入；对象列表 ≤ 2000 |
| `db_read` | `target` · **`sql`** · `maxRows`(1–500，默认 200) · `stopOnError`(默认 true) | 只接受风险为 `read` 的切片；`maxRows` 冻结进 manifest，同时作为 run 与 fetch 预算；单元格 > 2048 字裁剪（`cellsClipped`）；`hasMore` 含预算截断 |
| `db_explain` | `target` · **`sql`**（恰一条）· `analyze` | `analyze` 只对核心判定为只读的语句放行；`confirmBeforeRun` 时需审批 |
| `db_execute` | `target` · **`sql`** · `stopOnError`(默认 true) | 逐切片过 AI 策略；拒绝 `transaction` 类别；只读绑定拒绝；`stopOnError: false` 时每条都执行并逐条报告 |

结果卡片（`shared/tool-presentation.ts` 的 `DbRunMeta`）：`commandTag`、`changedRows`、`outParams`（渲染为字符串、裁到 200 字符）、`diagnostics`（卡片最多 20 条 `{ level, message }`；模型侧最多 `TOOL_MAX_DIAGNOSTICS = 100` 条，message 裁到 2048 字）。审批只有一道门：`tools/pre-execute` 冻结 `PreparedManifest`（scope / generation / binding / policy revision / SQL 切片 / `maxRows` / digest），工具体只消费一次；任何漂移 → `approval-stale`。

预设组成：`database-dba`（Database workbench）= DBA 人设行 + 已安装 `dsh-web-app` Standard 模式插件行的生成副本（`scripts/gen-standard-preset.mjs` → `host/preset/standard-template.ts`，`npm run check:preset-drift` 核对）+ 四个工具。「AI 策略」弹框的「工作台预设能力」11 个开关（Shell · 文件 · Skills · 联网 · 子代理 · Plan mode · 自动压缩 · 目标 / 后台 / 定时任务 · 仓库指令与时间上下文 · 提问 / 待办 / 进度更新 · cordis / present / 文档 / 插件管理）各拥有一组 Standard 行，默认全开，人设与 `db_*` 不可关。预设由 Host 按开关向 `agentPresets` 注册（`host/preset/registrar.ts`），工具在 `agent/created` 时挂载（`host/agent-tools-mount.ts`），不是预设行。用户侧说明见 [AI DBA 工具与审批门](../user/ai-dba.md)。

## 真库矩阵

`test/integration/*.integration.test.ts` 由环境变量门控，未设置时**逐用例**显式 skip（skip 原因写明缺失的变量名）。默认 `npm test` 只跑假驱动 / 内存存储 / 驱动单元测试；SQLite 测试直接用真实 `node:sqlite` 子进程，无需环境变量。

| 文件 | 变量 | 目标 |
|---|---|---|
| `driver-matrix.integration.test.ts`（PG17 组） | `DC_PG17_URL` | PostgreSQL 17 |
| `driver-matrix.integration.test.ts`（通用组） | `DC_MYSQL_URL` / `DC_PG14_URL` / `DC_PG17_URL` / `DC_ORACLE_URL` / `DC_OB_URL` | 连接、probe 与一次简单读；OceanBase 目标使用独立原生包 |
| `oceanbase-native.integration.test.ts` | `DC_OB_URL`；可选 `DC_OB_ODP_URL` / `DC_OB_CLUSTER` | 原生 MySQL 模式直连 OBServer 与经 ODP 的 `tenant#cluster` 路由、分页、目录、计划与事务 |
| `mysql-matrix.integration.test.ts` | `DC_MYSQL_URL` | MySQL 8.4（`dc_s4` 里的测试对象） |
| `oracle-matrix.integration.test.ts` | `DC_ORACLE_URL` | Oracle 23ai（`S5_` 前缀对象） |
| `integration/jdbc-matrix.integration.test.ts` | `DC_MYSQL_URL` / `DC_PG17_URL` / `DC_ORACLE_URL` + `DC_JDBC_MYSQL_JAR` / `DC_JDBC_PG_JAR` / `DC_JDBC_ORACLE_JAR` | 厂商 JAR 走通 execute、CALL 多结果与 OUT、游标、事务、目录、计划、取消与会话管理；JAR 未提交，缺省查 `node_modules/.cache/dsh-dc/`，否则显式 skip |
| `jdbc-bridge.test.ts` | （无）需要本机 JDK + 网络 | 提交的桥接 jar 跑 H2 内存库走通真实链路；首次从 Maven Central 下载 H2 到 `node_modules/.cache`；无 JDK / 无网时跳过 |
| `driver-jdbc.test.ts` · `jdbc-settings.test.ts` | （无） | jar 只读识别与 Java 探测；Host `JdbcRegistry` 的 ticket / 快照 / 保存 / 卸载、`replay()` 与「需要重新确认」 |
| `jdbc-jvm.test.ts` · `jdbc-session.test.ts` · `jdbc-mysql-knowledge.test.ts` | （无） | `JvmManager` 分组 / 空闲退出 / 未确认取消杀 JVM 与 `JdbcSession`，用 `test/helpers/fake-bridge.ts` 假桥；MySQL 知识入口复用 |
| `test/e2e/browser-e2e.ts` | `DC_E2E_BROWSER`（可选） | 真实无头 Chromium / Edge；`npm run test:e2e:browser`，不计入默认 `npm test` |

覆盖项：

- **MySQL**：probe 与能力事实；分页（LIMIT / OFFSET 重查）；值与列元数据（precision / scale / length、unsigned、source、raw JSON）；错误分类矩阵（constraint / not-found / data / syntax / cancelled / timeout / transient 与会话存活）；warnings（OK packet 的 note 计数与 `SHOW WARNINGS`）；`CALL` 多结果集 + OUT / INOUT；事务（协议级状态、隔离、只读 begin、保存点、DDL 隐式提交、失败语句不结束事务）；`sql_mode`；目录（触发器、describe 默认值 / 注释 / FK 动作 / CHECK / 触发器）；会话管理（self guard、wait event、blockers、cancel / terminate）；执行计划；TLS（require 不校验证书、verify-full 拒绝自签证书）。
- **PostgreSQL 17**：aborted 事务 commit 返回 ROLLBACK、保存点恢复、隔离与只读 begin；NOTICE / WARNING → warnings；`WITH … SELECT` 与 DML `RETURNING` 穿透同一 portal、命令标签原样；时间精度 / IEEE 特殊值 / raw JSON / 用户类型；错误分类矩阵（22P02、23505、42P01、42501、40001、57014、25P02、0A000、28P01）；会话管理（cancel / terminate、wait event、blockers、self guard）；目录（触发器、序列、类型、分区、继承表；describe 的 CHECK / 触发器 / FK 动作 / 注释 / 默认值）。
- **Oracle 23ai**：全部类型的规范解码（bool、raw JSON、毫秒时间戳 + 本地偏移、interval 文本、精确 NUMBER、IEEE 特殊值）；LOB 不截断 / 截断（`maxCellBytes`）；事务（隔离、只读 begin、保存点、DDL 隐式提交、服务器 flag）；PL/SQL 编译错误与编译警告（→ diagnostics）；错误分类矩阵（constraint details、syntax position、not-found、data、cancel、timeout）；会话管理（wait event / blockers、`ALTER SYSTEM KILL SESSION` 权限分支）；目录（序列 / 触发器 / 同义词 / 类型 details、物化视图、identity、注释、默认值、CHECK、触发器、分区、FK 规则）；ROWID 身份编辑；计划（estimated / analyze、owner 归一化、同名歧义）；SET CURRENT_SCHEMA 与大小写重试；游标续取。

**未配置环境变量时的全量 `npm run verify`**：build、strict typecheck、单元/合约/状态机测试、R1–R20 架构门禁、manifest / 体积预算与 JDBC 桥 jar 一致性检查全部通过；未设置数据库 URL 的真库用例逐条显式 skip。**`npm run verify:release`** 先要求 `DC_MYSQL_URL` / `DC_PG14_URL` / `DC_PG17_URL` / `DC_ORACLE_URL` 全部存在，再连续两轮运行 `verify`、文档检查和浏览器 E2E；任一失败、必要真库缺失或第二轮出现 timer/listener/session 泄漏时序问题都会失败。OceanBase 是可选真库矩阵，配置 `DC_OB_URL` / `DC_OB_ODP_URL` 时运行。

**待真机复核**：OceanBase 企业版 Oracle 租户与 ODP SERVICE 名路由；Oracle `ALTER SYSTEM KILL SESSION`（当前测试账号无 `ALTER SYSTEM` 权限）。OceanBase MySQL 模式的 OBServer 直连与 ODP 集群路由已在 OceanBase CE 4.4.2.1 / ODP 4.3.5 上验证，详情见 [原生驱动说明](../../packages/driver-oceanbase/README.md)。

## 体积预算

Client 按入口拆包并各有硬预算（`scripts/check-manifest.mjs`，`npm run check` 执行）：`lib/client.js` 是 ModuleLoader 外壳 + 槽位入口，`workbench` / `settings` / `editor` / `i18n-en` 是按需加载的 chunk（DSH 原生包内 chunk 协议）。当前字节数取自 `build-report.json`。

| bundle | 硬预算 | 警告线 | 当前 |
|---|---:|---:|---:|
| `client.js` | 136 KiB | 124 KiB | 74,407 B |
| `client.workbench.js` | 384 KiB | 360 KiB | 354,338 B |
| `client.settings.js` | 112 KiB | 100 KiB | 93,710 B |
| `client.editor.js` | 512 KiB | 480 KiB | 473,299 B |
| `client.i18n-en.js` | 128 KiB | 120 KiB | 114,231 B |
| `index.js`（Host） | 3,200 KiB | 3,000 KiB | 675,771 B |
| `tools.js`（db_* 工具入口） | 160 KiB | 128 KiB | 92,638 B |

DriverPack 在自己的 `package.json` 用 `dshDataCenter.budgetBytes` 声明预算：`driver-mysql` 与 `driver-oceanbase` 为 hard 4 MiB / warn 3,584,000 B（当前 `lib/driver.js` 1,749,346 B / 1,758,735 B）；`driver-postgres` 为 hard 2 MiB / warn 1,638,400 B（当前 428,207 B）；`driver-jdbc` 为 hard 2 MiB / warn 1.5 MiB（当前 461,377 B）；`driver-oracle` 为 hard 8 MiB / warn 7 MiB（当前 1,305,051 B）；`driver-sqlite` 为 `driver` 512 KiB / 384 KiB（当前 180,047 B）、`sqlite-runner` 128 KiB / 96 KiB（当前 88,115 B）。超过 hard 即 `npm run check` 失败，超过 warn 只告警。

## 相关页面

- [支持的数据库与驱动包](README.md) — 产品、驱动包与连接字段速览
- [JDBC 桥内部](jdbc-bridge.md) — `driver-jdbc` 的信任链、JVM 与构建
- [AI DBA 工具与审批门](../user/ai-dba.md) — 四个工具的用户侧说明
- [架构概览](../architecture/README.md) — DriverPack → Product → ProductRuntime
- [DETAIL.md](../../packages/data-center/docs/DETAIL.md) — 核心 bundle 的英文契约
- [DriverPack 接入指南](../../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md) — manifest 与 facet 契约
