> **历史记录** · 原文件 `docs/dsh-data-center-架构改造方案.md`（dsh-data-center 架构改造方案（v2））· 首次提交 2026-12-21 · 状态：已实施；运行时基础、控制面与 Driver SDK v2 部分被 vNext 实施计划取代，Driver SDK v3、事务状态与结果模型被驱动改造方案修订；§1.3 不变量与 §1.2 非目标仍为现行
> 本文冻结，不再更新；当前契约见 [架构概览](../architecture/README.md)。索引：[设计记录](README.md) · [验证记录](../verification/README.md)。

# dsh-data-center 架构改造方案（v2）

> 状态：已实施并完成审核整改（v2，提交 `65ed274` 阶段 0–3 → `5bbcbe3` → `b0ee28d` → `6698984` → `7f5c54d` → 审核整改 `1403803` … `a87bf67` 及终审修正）· 2026-12-22
> 评审基线：工作区 `F:\workspaces\github\dsh-data-center`，版本 `0.2.0-m4`，HEAD `0ec8182`；运行中的 DeepSeek Harness `0.3.0-rc.4`。
> 定位：项目仍在开发期，本方案是一次**破坏性的彻底重构**。不保留旧连接记录、旧导入文件、旧 RPC、旧 store 或旧类型别名，不写双读双写和兼容层。旧的《总体设计》中关于 Engine/Flavor、端口与客户端的章节由本文取代；历史验证记录仍保留为历史材料，不再是新实现的依据。
>
> 现行能力/配置/路由矩阵见 [数据库管理插件-支持矩阵-v3](数据库管理插件-支持矩阵-v3.md)（由代码校对生成）。

## 实施结果与偏差（2026-12-22）

下文第 1–13 节保持设计基线原文；本节记录落地后**与原文不同或原文未写明**的实现结果。代码为准；与描述不一致处已在校对时指出。

**已落地（阶段 0–3 + 阶段 1）**

1. **`target.namespace` 作用于运行连接**（§6.1 的补充）：不只是目录过滤范围。MySQL 以 `namespace[0]` 作为物理连接打开的库（无 namespace 回落记录的 `database` 选项；`driver-mysql/src/config.ts`）；PostgreSQL 连接后 `SET search_path TO <schema>`（`driver-postgres/src/runtime.ts`）；Oracle 连接后 `ALTER SESSION SET CURRENT_SCHEMA = "<schema>"`（`driver-oracle/src/runtime.ts`）；SQLite 固定 `main`。
2. **`WITH` 分类**：四个 manifest 都声明 `WITH: 'read'`；核心 `classifySql`（`application/query-rules.ts`）在词法骨架上扫描 CTE 体——纯 CTE 读为 `read`，体内含 `INSERT/UPDATE/DELETE/MERGE` 归入对应 DML（`MERGE`→`update`），策略与只读门禁据此视为写。
3. **语句切分器唯一实现**：`packages/data-center/src/shared/sql-boundaries.ts`，Host（`splitSql`）与 Client（当前语句高亮、格式化词法）共用。规则：括号深度（只在深度 0 切）、Oracle 匿名块（`anonymousBlock`）与 `q'[…]'`（`supportsQQuote`）、`CREATE <例程>` 体的 `BEGIN…END` 嵌套（manifest 新增 `routineObjectKeywords`；`PACKAGE`/`TYPE BODY` 的 `AS…END` 多计一层；`END IF/LOOP/CASE/REPEAT` 按种类闭合；MySQL `IF()` 函数不算块）、批分隔符（`batchSeparator`，当前四驱动均未设；Oracle `/` 刻意不设）、未闭合注释/字面量与全角 `；` **fail-closed** → `database/bad-request`（带 `position`）。风险正则在"词法骨架"（注释→空白、字面量内容→空白、定界符保留）上匹配，`EXPLAIN ANALY[zs]E` 判为 `write`。
4. **AI 工具**（`host/agent-tools.ts`）：四工具各自声明 `required` 与参数白名单（`additionalProperties: false`）；`db_read` 新增 `maxRows`（1–500，默认 200），冻结进 `PreparedManifest` 并同时作为 run 与 fetch 预算；结果单元格 2048 字裁剪（`clipCellForTool`，结果带 `cellsClipped`）；`hasMore = info.hasMore || rowCount > rows.length || truncated.length > 0`。
5. **表编辑乐观并发**：`EditOperation.expected`（update/delete）把原行值加进 WHERE（`driver-sdk/src/edit.ts` `expectedPredicates`）；方言可声明 `comparable`（默认排除 bytes/unknown；Oracle `dialect.ts` 排除 CLOB/BLOB/BFILE/JSON/XMLTYPE）；`applyEdit` 发现 update/delete 语句零影响行 → `database/edit-conflict` 并回滚整个事务。
6. **Remote 与审计**：Remote 只接受 owner principal（`remote/base.ts` `caller()`；Agent 必须走 `db_*` 工具与审批门）；审计记录新增 `detail`（仅 `*id / sessionId / name / kind / role / format / analyze / action` 等标识字段，不含 SQL、选项袋、秘密）；非 `DomainError` 的路由失败把堆栈写入 Host 日志（peer 只收 message）；新增 info 级事件 `db.connection.open / db.run.finish / db.run.cancel / db.task.transition / db.kernel.open / db.shutdown.done`；审计轮转/写入失败经 `db.audit.rotate-failed / write-failed` 上报。
7. **阶段 0–3 其它落地**：`DeadlineScheduler`（所有定时器单一所有者）、`LeaseTable`（租约唯一账本）、`ExecutionSupervisor` 的 `sink` 抽象（导出任务作为 stream run，TaskCenter 不再自己 acquire/execute/cancel）、`ERROR_CODES` 移到无 zod 的 `shared/error-codes.ts`、`ROUTES` 声明 `audit` 由 Remote 层统一审计、九个 feature store、`runContractSuite` 真实合约套件、十类重复逻辑提到 `driver-sdk/runtime`。

**阶段 2–5 与 2026-12-22 审核整改（已落地，以代码为准）**

8. 导出任务格式扩为 `csv | jsonl | json | insert`，CSV 带 UTF-8 BOM + CRLF（`host/runtime/export-writer.ts`；`insert` 需 `table`，`rowsPerInsert` 1–1000 默认 100）；新增 `deleteHistory(id)` 路由；新增 `watchTransactions(afterSeq, signal)` 事件流路由；`QueryRunRequest.stopOnError`（默认 true）；`db_inspect` 新增 `kind: 'objects' | 'routines' | 'sessions'`；`importConnections(file, { overwrite })` 返回 `{ imported, skipped }`（`skipped[].reason` ∈ `driver-missing | product-missing | invalid | duplicate-name`）。
9. 真库矩阵：`test/integration/driver-matrix.integration.test.ts` 由 `DC_MYSQL_URL / DC_PG14_URL / DC_PG17_URL / DC_ORACLE_URL / DC_OB_URL / DC_OB_ORACLE_URL` 门控，未设置时逐用例显式 skip 并写明缺失变量。
10. **审核整改**（提交 `1403803`、`21a37c3`、`7d011de`）：`WITH` 分类改为 `categories[]` 每个 DML 语句头逐类过策略、`noWhere` 按各 DML 子句判；格式化器对含注释/不配平的括号原样返回，前缀字面量（`X'…'`/`N'…'`/`E'…'`/`_utf8mb4'…'`/`q'[…]'`）与数字字面量保持紧贴，并保证 token 序列等价与二次格式化幂等；`queryRunRequestSchema` 补 `stopOnError`；两个可选 API 参数槽（`expectedRevision`、`importConnections.options`）由类型与生成客户端统一为必传（值可为 `undefined`）；导出 INSERT 按段引用限定表名；事务/运行/任务 watch 改为先订阅再读 journal（不再丢唤醒），客户端与 `runStore` 在 `events-resync-required` 时用 `minSeq-1` 续传；导入 overwrite 保留既有 env 绑定并合并 record 绑定，表单保存改走 `planSecrets/secretSlotIssues`；乐观并发按方言排除不可比较列（PG json/xml、Oracle 仅 text/bool）、MySQL 启用 `FOUND_ROWS`、客户端只带可 round-trip 的 expected；切分器修复 Oracle `DECLARE` 子程序、MySQL `REPEAT()` 与长 `CREATE` 头、`nq'…'`；表编辑器 roving tabindex（Tab 可离开、内嵌按钮按键不被吞）、对象搜索 roving focus；i18n 管道修正（scope.effect dispose、重复注册容错、缺键回退、params 插值）并全量接入 762 条英文词条；默认跟随 DSH 当前语言（zh 字典含源句 key，修复中文客户端误落英文）；设置页「工作台偏好 → 界面语言」提供 中文 / English 切换（`setLocale` + `useUiLocaleRevision` 即时重渲染）；审计 detail 支持驼峰 Id 与嵌套 target；补回 detail-nav 持久化、`rowsPerInsert` 输入、`stopOnError` 开关、SQL 骨架生成（SELECT/INSERT/UPDATE/DELETE）、对象列表注释与行数估算（wire `ObjectInfo.comment/rowsEstimate`，MySQL/PG/Oracle）；catalog 快照读改为缓存优先——`ensureSnapshot` 默认复用缓存快照（不置 loading、不通知订阅者），只有新 generation、语句结束或刷新连接才显式 `refresh: true` 重取，修复工具栏「就绪 / 正在读取能力…」循环闪烁与 RPC 风暴；`NamespaceLevel.required` 为 MySQL/OceanBase MySQL 的 database 级标记必选：连接未配库且标签未选库时工具栏显示「选择库…」占位与红框、状态栏提示，执行/计划/导出被门禁拦截并给出可操作提示（`missingRequiredNamespace`），不再把 SQL 发到无默认库的会话换取 ER_NO_DB_ERROR。Client bundle 895,548 B（850 KiB warning 线之上、900 KiB hard 线之内）。

11. **2026-12-23 审核整改（H）**：control/workspace 域已按 vNext D 改为 version 2 单 `state` 记录聚合（含各自 outbox；control 另含 `credentialIntents`），不再是 §9 原始设计中的 version 1 多表快照。凭据改为 intent 预登记 → 新 Host-only key 写入 → 连接聚合原子切换 `credentialKeys` → outbox 删除旧 key；任务终态先进入持久 outbox 再由 handler 落盘 tasks 域与审计。Query/Explain 增加运行时入口 `AgentExecutionGuard`，应用层全部改用注入 clock/scheduler 并新增 R20 门禁；编辑预览不持有明文凭据，catalog epoch、transaction journal owner、zombie handle 等长运行状态有界。真库矩阵已扩为续取、事务 commit/rollback 与 probe 可用能力验证。

**方案明确推迟、仍为后续的项（未实施）**

- `catalog.snapshot` 能力与 Schema Diff 用例（§5.3、§7.2）；`dataCenterUi` 可选 UI 包（§12.4）。
- savepoint / 隔离级别 facet（§6.4、`transaction.savepoints` 未注册）；通用连接池（§13 第 5 条、§6.2）。
- 真实 SQL Server / DuckDB 驱动包：只做 `third-party-driver.test.ts` 的 `proto-driver` 扩展点验证（`DriverCatalog.register` 即可走 list/load/connect/execute/unregister）；未落地真实第三方驱动、原生依赖与 UI 路径。
- 真库矩阵 2026-12-23 实测通过 5 项：MySQL 8.4.13（@3308）、PostgreSQL 14.25（@5432）、PostgreSQL 17.12（@5433）、Oracle AI Database 26ai Free 23.26.3.0.0（`gvenzl/oracle-free:23-slim`，@1521/FREEPDB1）、OceanBase CE 4.4.2.1 MySQL 模式（@2881）。每项均覆盖 connect → probe → SELECT 1 → 三批 `result.continue` 与同会话复用 → namespaces/listObjects/describe（含 comment/rowsEstimate）→ probe 声明可用的 plan/routines/search/sessions → 事务 commit/rollback。带 5 个实库变量运行全量 `npm run verify` 为 370 pass / 1 skip（共 371 tests）；另曾用一次性脚本验证 namespace 作用于运行连接（MySQL、PostgreSQL 17、Oracle）。OceanBase Oracle 兼容模式属于商业企业版能力，公开社区版镜像无法提供 Oracle 租户，仍须以企业版真租户复核。

**与方案原文的偏差（已按代码写入本节或修正表格）**

- §5.3 能力表：原文 `data.edit` 行重复、`catalog.snapshot` 段落插在表格中间，已修复；实际注册 13 个 id，`transaction.savepoints` 未注册（表中标注为后续）。
- §13.1 Config 表：原文 `runtime.maxActiveRuns` 等键在实现中是 `query.maxActiveRuns / maxQueuedRuns / queueWaitTimeoutMs / maxSessionsPerConnection / maxOpenSessions / eventLogEntries / eventLogTtlMs`，另有 `browse.maxPinned`、`tasks.queueMax / queueWaitTimeoutMs / artifactMaxMb / artifactTotalMb`；已按 `host/config.ts` 的 `CONFIG_RANGES` 改正。
- §8.1 方法命名：原文示例 `connections.* / query.start` 为点分命名；实现为单一 DSH Remote namespace `database` 下的扁平方法名（`listConnections / startRun / …`），由 `shared/api.ts` 生成。

## 0. 结论

目标架构是：**一个轻量的 Host 内核 + 一个可注册的 DriverCatalog + 一个统一的执行运行时 + 按业务能力切分的应用模块 + 能力驱动的前端**。

四件事必须同时成立，缺一项都会留下“再加一个驱动/功能就要改内核”的尾巴：

1. **驱动是可注册的一等扩展单元。** 一个 DriverPack 同时提供 manifest、连接字段、密钥槽、产品/方言、基础会话和可选 facet；内置驱动与后续新增驱动走完全相同的协议。核心代码不再出现具体的数据库产品名。
2. **所有物理连接只归运行时所有。** 连接、事务、游标、结果续取、导出、任务、取消、配额、失效、卸载都由同一个监督器发租约和回收；生成器、RPC 流、React 组件和适配器都不拥有可泄漏的连接。
3. **能力是 Host 下发的数据。** UI 只依据 `FeatureCatalog` 渲染入口；Host 仍以同一能力表和完整 `TargetScope` 做最终门禁。禁止“按钮先给、点了再报 unsupported”。
4. **新功能是纵向切片。** 每个功能拥有自己的契约、应用服务、RPC 方法、store、视图与测试；通过组合已有 facet 或增加一个新的可选 facet 实现，不继续扩大一个 `DatabaseService`、一个 `Connection` 或一个共享 union。

本方案不把项目拆成微服务，不引入 OSGi/JDBC，也不做“通用 SQL AST/ORM”。这些会增加运行与维护成本，却不能解决数据库管理工具真正关心的元数据、方言、锁、事务、游标、DDL 与执行计划问题。

---

## 1. 目标、非目标与完成定义

### 1.1 改造目标

- 新增一个数据库：新增一个 DriverPack（可独立打包），核心、通用 UI、存储 schema 不需要修改。
- 新增一个数据库功能：新增一个应用切片和必要的可选 facet；不修改每个既有驱动的执行器，不把方法堆到 `Connection` 上。
- 新增一个使用方（UI、Agent、后台任务）：复用一个运行时与同一门禁，不新增第二条执行路径。
- 运维人员能回答：现在有多少连接/租约/游标/事务/排队任务、属于谁、卡在哪里、为何失败、如何安全取消、卸载/升级时是否还有活动资源。
- 驱动和功能的失败必须局部化：缺驱动、驱动版本不符、缺权限、旧连接不可解析，都不能让整个存储域或整个页面不可用。

### 1.2 非目标

- 不做 `dsh-data-center` 旧版本的数据迁移、旧连接 JSON 的兼容读取、旧前端 store 的迁移、旧 TypeScript 类型别名。
- 不开放“任意不受信任第三方代码可安全运行”的驱动沙箱。v2 的 DriverPack 是受信任代码，与 DSH 插件同权限；API 版本与契约测试是稳定边界，不是安全沙箱。原生/会阻塞的驱动可在包内用子进程实现，沿用 SQLite 的做法。
- 不在 v2 内实现一个通用查询优化器、通用 DDL 生成器或跨库 SQL 方言转换器。
- 不保证进程重启后恢复未提交事务、未完成查询、结果游标或后台任务继续执行。运行时状态永远不持久化；重启时只能保留历史/审计/任务记录并标记中断。

### 1.3 不可破坏的不变量

1. **单一实现门禁**：只有应用层通过运行时能访问驱动；只有 `ExecutionSupervisor` 能启动 `DriverSession.execute`；策略判定、审批和审计不能被驱动或 UI 替代。
2. **目标绑定**：一次运行、审批、表编辑、续取、导出、事务都属于一个不可变的 `TargetScope`（连接 + revision + 产品/驱动 + 命名空间 + 访问模式）。目标变化后旧操作必须 stale，绝不猜一个默认目标继续执行。
3. **资源先归监督器**：拿到租约后才可以开连接；状态不明、驱动异常、消费者退流、任务取消、插件卸载都必须最终进入确定的回收状态。清理代码不放在可能被跳过的生成器尾部。
4. **会话独占**：一条物理会话同一时刻只能服务一个租约、一个操作；有未关闭游标或未结束事务时不能偷偷执行下一条语句或把连接放回池。
5. **只读必须真实**：`readOnly` 只能宣称驱动/服务端实际施加的限制；只靠分类器或 UI 的只读必须标为“策略只读”，不能宣称“驱动层强制只读”。
6. **秘密只在 Host**：连接记录、RPC、结果、日志、导出、审计、Agent 工具结果里永远不出现密码、token、私钥或凭据记录值。
7. **能力三方一致**：manifest 声明、真实运行时探测、实际调用返回的 `database/unsupported` 必须一致，并由契约测试守护。

### 1.4 “不留尾巴”的完成定义

合并前必须全部成立：

- `src/`、`packages/` 中不存在 `Engine`、`Flavor`、`SqlDialect` 这类跨产品封闭枚举，不存在 `engine === 'mysql'`、`flavor === 'oceanbase'`、`switch (engine)` 之类的分支；唯一允许出现具体产品名的是各驱动包、测试夹具、迁移前历史文档。
- 旧的 `src/host/adapters/`、`src/host/ports/connector.ts`、`src/host/domain/product-profile.ts`、`src/host/domain/service.ts` 等资源管理大模块已删除或拆分完毕；没有“为了兼容暂时保留”的第二条执行链。
- `package.json` 的核心包不依赖任何驱动库；每个驱动包只在自己的包内加载驱动依赖。核心 Host bundle 里没有 `mysql2`、`pg`、`oracledb`。
- 所有持久化数据只在新域 schema 中；旧 `dsh_data_center` 域不读、不写、不迁移。旧导入文件 `version: 1` 被明确拒绝；导出只产出 v2。
- 新前端只读取 manifest 与 capabilities，不再有按 engine 选表单、选 SQL 方言、选表格取数模板、猜可编辑键或解析列 `extra` 的代码。
- 测试矩阵按第 12 节全部通过；有真实的 `lib/index.js`、`lib/client.js`、各驱动 bundle 与安装冒烟记录。
- README、设计文档、支持矩阵、DETAIL 文档只描述 v2；旧架构文档要么删除旧章节并指向本文，要么明确归为历史记录，不能再被实现者当作当前规范。

---

## 2. 当前问题 → 目标机制

| 当前问题（已核对） | 根因 | 目标机制 |
|---|---|---|
| 加驱动要改 shared、domain、client、storage、build 多处 | `Engine/Flavor` 是封闭 union；UI 按 engine 分支 | DriverPack manifest + 开放 ID + 产品/方言注册表；核心禁止产品名 |
| 新驱动按钮先出现，点了才 unsupported | 能力只在 Host 内部，不进 Client | `FeatureCatalog` + 每次 TargetScope 的 `EffectiveCapabilities` 下发 UI |
| 连接表单硬编码六种产品和端口；密码 ref 从显示名派生会撞名 | 连接模型扁平且绑定产品 | manifest 字段/密钥槽；稳定 connectionId 对应的 DSH credential record；无显示名派生 |
| 提前退流会遗留 active run 与连接；多语句破坏游标独占；事务等待者同时进入 | 资源由生成器、Runner、TxManager、ResultSources 各自管理 | 运行时拥有会话与租约；运行是监督器管理的任务；UI/RPC 仅订阅事件；游标/事务有显式独占状态机 |
| 在 A 库批准后改绑 B 库可执行；删连接后旧事务/游标仍在 | 摘要和失效范围不完整；各资源不知道 connection revision | 完整 `TargetScope`；连接/凭据变更递增 generation 并吊销所有旧租约及未完成操作 |
| SQLite 记录与持久 schema 打架；新驱动 enum 使域校验越来越脆 | Engine/Flavor zod schema 复制；驱动差异写进存储 | 核心只校验稳定信封与通用 JSON；字段校验由 manifest/驱动负责，缺驱动不阻止域打开；新域重新从 version 1 开始 |
| 导出/续取依赖正在消费的 RPC 流；刷新即中断；诊断只有 60 条自由文本 | 没有后台任务、审计、指标抽象 | `TaskCenter` 拥有长任务；结构化日志/指标；审计独立；运行时可重连、可取消、可对账 |
| 驱动全部静态打进 3.1 MB Host bundle；客户端功能不断膨胀 | 发版单元只有核心大包；功能与 UI 无贡献边界 | 驱动独立 DSH bundle + 重库惰性加载；核心 bundle 瘦身；前端按 feature 目录拆，必要时拆独立 client bundle |
| 新功能必须改大 `DatabaseService`、大适配器、54 个手写 RPC/descriptor、store 与闭合 tab 类型 | 没有纵向功能切片与单一 API 来源 | 应用模块各自拥有契约/服务/存储/UI；RPC 从单一清单生成或校验；结果视图与操作由功能注册表贡献 |

---

## 3. 目标架构总览

```text
┌──────────────────────────── Client ────────────────────────────┐
│ Workbench Shell：布局、会话入口、通用结果网格、命令/菜单          │
│ Connections │ Query │ Catalog │ Edit │ Explain │ History │ …    │
│   只读快照 & 按 feature 划分的 store；不持有连接语义              │
└─────────────────────────────┬──────────────────────────────────┘
                类型化 RPC / 事件订阅 / 任务查询（单一契约来源）
┌─────────────────────────────▼──────────────────────────────────┐
│ Host Application：按用例划分                                    │
│ Connections │ QueryExecution │ Catalog │ Transactions │ Edit   │
│ Explain │ Export │ Bindings │ Policy │ History │ Tasks │ Audit │
│    每个切片自己的 service / contract / repository port         │
├────────────────────────────────────────────────────────────────┤
│ ExecutionSupervisor：Run/Task 生命周期、配额、取消、事件日志      │
│ ResultStore / CursorManager / TransactionManager / TaskCenter   │
├────────────────────────────────────────────────────────────────┤
│ ConnectionManager：TargetScope/Generation、会话、Lease、健康     │
│ CapabilityCache：按 generation 探测、缓存、失效                  │
├────────────────────────────────────────────────────────────────┤
│ DriverCatalog：manifest 枚举、懒加载、DriverPack 注册/卸载        │
└─────────────────────────────┬──────────────────────────────────┘
                              │ Driver SDK (apiVersion = 1)
       ┌────────────┬─────────┼─────────┬──────────────┐
   driver-mysql  driver-pg  driver-sqlite driver-oracle  …下一步驱动
   （每个都是独立包 / DSH bundle；内置款与新增款同协议）
```

控制流只有两条，但都进入同一个运行时：

- **人工/事务**：UI → 应用服务 → `TargetScope` 重新解析 → 策略/能力校验 → 运行时 → `DriverSession`。
- **Agent/任务**：工具或 `TaskCenter` → 同样的应用服务 → 相同门禁/运行时；Agent 的目标只能来自 Host 的会话绑定，任务的目标只能来自用户/受信调用创建的不可变快照。

---

## 4. 包边界与目录

建议在同一仓库内采用 npm workspaces，拆为下列包（包名是工作名，目录和责任是硬约束）：

```text
packages/
  driver-sdk/                 # 类型、纯数据 schema、契约测试工具（不依赖 DSH Host/Client）
  data-center/                # 核心 DSH bundle：Host 内核 + 应用层 + Client + tools
  driver-mysql/               # MySQL 与 OceanBase-MySQL 两个 Product
  driver-postgres/
  driver-sqlite/              # 含独立 runner 子进程入口
  driver-oracle/              # Oracle Thin 与 OceanBase-Oracle 两个 Product
```

后续新驱动就是新的 `packages/driver-*`，对外可作为独立 DSH bundle 发布。核心包 `cordis.patch.yml` 只插入自己的核心行与 DBA 预设；各驱动包各有自己的 `cordis.patch.yml`，插入一行 Host 插件，例如 `dc-driver-postgres`。开发 profile 同时安装核心和四个第一方驱动；只装核心也必须能启动（显示“未安装任何数据库驱动”，不能崩溃）。

### 4.1 依赖规则

- `driver-sdk` 只依赖类型工具（如需可依赖 zod；不得引用任何 DSH Host/Client 包、核心实现或具体驱动库）。
- 核心 Host 可以依赖 `driver-sdk` 的类型和通用校验，不依赖任何 `driver-*` 包；Client 不引用 Host 或 driver-sdk 的运行时。
- 驱动包只依赖 `driver-sdk`、自身的 Node 驱动库和 Node 内置模块；不得引用核心的 `domain`、store、UI 或 DSH 内部实现。驱动的插件入口允许 `import type` 引用 `@deepseek-ai/cordis`（type-only peer）以声明 `apply(ctx)`，或使用 SDK 导出的 `defineDriverPlugin()` 适配器；所有业务能力只通过 SDK 类型和核心提供的注册面使用，不导出给 UI。
- 核心 Client 只允许引用 `driver-sdk` 中明确导出的 `wire` 子入口（纯 DTO/schema），不能引用 Host 运行时接口或任何驱动包。Driver SDK 分成 `./wire` 与 `./runtime`：前者可序列化、可被 Client 编译；后者是 `DriverFactory`/`DriverSession`/facet 函数接口，只供核心 Host 与驱动包使用。第 5 节所有运行时接口都属于 `./runtime`，不是“全部 JSON-safe”。
- 各驱动的 `apply(ctx)` 只做最小注册：取得 `ctx.dataCenterDrivers`，调用 `register(contribution)`；注册清理由 `ctx.effect` 返回 Promise。注册后插件不保留对已注册 manifest/runtime 的独占引用。
- 通用层不得出现具体产品名。驱动内部可自由按产品拆分；产品差异优先用 manifest/capability/dialect 表达，不能把 `this.oceanbase` 布尔分支散落十几处；确实不同的行为放在独立 Product 实现或策略对象里。

### 4.2 构建与依赖白名单

- 每个包独立 esbuild。核心 Host 只 bundle 自己的源码与小型通用依赖；`mysql2 / pg / oracledb` 留给各自驱动包。驱动包把所需库打进/随包发布自己的产物，不要求 profile 恰好有副本。
- 每个驱动包提供很轻的 manifest 入口（可直接被核心读取）和惰性 `load()`：第一次需要连接无关的方言、校验或真正连接时再动态 `import()` 重的 Node 驱动库，避免只为展示连接表单就加载全部 SDK。`oracledb`、原生插件或同步阻塞库由驱动包自己负责 worker/子进程入口及 `files` 清单。
- `scripts/check-architecture.mjs` 替代单纯 import 方向检查，并增加：
  - 核心源码不得命中 `mysql|postgres|sqlite|oracle|oceanbase|sqlserver` 等产品 id（测试夹具、文档、驱动包除外）；
  - Client 不得 import `driver-sdk` 运行时或任何驱动包；
  - 只有 `runtime/` 可以调用 DriverSession 的 `execute/acquire`；只有各驱动包能 import 对应数据库库；
  - 每个 RPC 方法只能来自权威 API 清单，Host 实现/Client descriptor 必须一一对应；
  - 新存储记录必须有 schemaVersion，且 core 的记录 schema 不含驱动私有字段。
- 体积预算按包分：核心 `lib/index.js`、`lib/client.js` 与各驱动 bundle 分账。核心 Host 的目标是不再携带驱动字节；客户端设 warning/hard cap 并在 CI 中失败，新增功能必须说明落点与增量。

---

## 5. Driver SDK

`driver-sdk` 是对外稳定边界，分 `./wire`（JSON-safe 的 DTO、manifest、schema，可给 Client）和 `./runtime`（驱动实现的函数接口，只给 Host/驱动）。`DriverPack` 的 `apiVersion` 为 `1`；核心只接受自己支持的版本，不兼容必须报 `driver-api-incompatible`，不能半加载。

### 5.1 Manifest：可展示、可校验、可枚举

```ts
interface DriverManifest {
  apiVersion: 1
  id: string                 // 实现 id，例如 "mysql2"；不是 "mysql" 产品
  version: string
  label: LocalizedText
  products: readonly ProductManifest[]
}

interface ProductManifest {
  id: string                 // 产品/方言 id，例如 "mysql"、"oceanbase-mysql"
  label: LocalizedText
  description?: LocalizedText
  namespaces: readonly NamespaceLevel[]   // 有序层级：key + 显示标签 + 可选 required（必选才能执行）
  fields: readonly FieldSpec[]            // 非秘密连接字段
  secretSlots: readonly SecretSlotSpec[]  // 秘密槽，与 fields 分开
  authoring: SqlAuthoringProfile          // 有版本的纯数据词法/编辑资料，可下发 Client
  features: Readonly<Record<FeatureId, DeclaredFeature>>
  defaultOptions?: JsonObject
}

interface DriverContribution {
  manifest: DriverManifest
  /** 第一次需要某个产品的校验、方言或连接时才调用；与是否已打开连接无关；同产品缓存复用。 */
  load(productId: string): Promise<ProductRuntime>
}
```

- `ProductManifest` 是 UI、校验、文档、能力矩阵的唯一产品元数据来源；`DriverCatalog.list()` 无需调用驱动即可给出全部产品、字段和默认值。
- `features` 里的 `DeclaredFeature` 表达静态可能性和版本门禁（如 `planner.analyze` 的最低版本）；最终是否可用由连接的 `probe` 判断。
- `id` 是稳定的逻辑标识，不用 TypeScript 封闭 union。核心通过 `DriverCatalog` 运行时校验；对未知 id 的 RPC/记录一律给出带 id 的结构化错误，不 cast。
- 核心提供 `validateManifest()` 与契约测试：字段 key 唯一、feature 至少在核心 `FeatureRegistry` 注册、同一驱动内产品 id 唯一（连接身份以 `(driverId, productId)` 为准）、每个声明支持的 feature 必须有真实实现或 probe 降级。
- `authoring: SqlAuthoringProfile` 从与运行时的 `DialectRuntime` 同一份产品定义生成（或由契约测试逐条互校），包含标识符引号、字符串转义规则、行/块注释、批分隔符、dollar/q-quote 开关、语言高亮 id、关键字补充与示例。Client 的当前语句高亮、选区切分和格式化只读取它和共享纯函数，不依赖已连接 Session，也不维护第二份 engine 判断。

### 5.2 字段、命名空间与密钥槽

`FieldSpec` 是声明式控件/校验描述，不是任意 HTML 或函数：

- `kind`: `text | integer | boolean | enum | path | url | keyValue`；
- `key`、本地化 `label/help`、`required`、`default`、枚举选项、数值范围/正则等基础约束；
- 可选 `section`、`visibleWhen`（用于认证方式等条件字段）；跨字段约束由驱动的 `validateConnection()` 返回按字段定位的 issue。
- `SecretSlotSpec`: `key`、`label`、`required`、`multiline`；秘密不放进 `fields`、不写日志、不出现在 `options` 的字段。
- 通用表单完全由 manifest 渲染，并用同一份约束给出即时反馈；Host 仍权威调用 `validateConnection()`。驱动不需要自己写 React。
- `NamespaceLevel[]` 取代 `database/schema` 的固定假设。例如 MySQL 一级 `database`，PostgreSQL 连接内一级 `schema`（database 在连接字段里），SQL Server 两级 `database/schema`，SQLite 固定 `main`。对象地址统一为 `{ namespace: string[], name, kind }`；由产品 manifest 定义层级的数量和标签，核心只把 `namespace` 当不透明有序路径。方言负责把 `ObjectRef` 拼成正确的限定名。层级可声明 `required: true`（MySQL/OceanBase MySQL 的 `database`）：连接未配置该值且 SQL 标签没有选定 namespace 时，工具栏的库下拉显示「选择库…」、状态栏提示，执行 / 执行计划 / 导出在客户端被门禁拒绝并给出操作提示；其余产品的空 namespace 仍表示产品默认（PG search_path、Oracle 登录 schema、SQLite main）。

连接表单、连接记录的 `options`、对象树、SQL 执行范围和导入导出全部使用这套 manifest/地址模型。UI 不再知道 `3306`、`1521`、Oracle 的字段叫 service、SQLite 没有 host。

### 5.3 能力表：声明 + 探测

`FeatureId` 不是核心里的一个封闭枚举或大 `switch`。`FeatureRegistry` 由各功能切片在启动时贡献 `FeatureDefinition`：命名空间化的 id、描述与 limits 校验；带版本的 payload schema 与 TypeScript 类型映射在有真实消费者时再加，不预先造。**只注册核心有消费者的 id**：没有 facet、没有用例的 id 不进注册表。核心只做 id 唯一性与已安装模块的一致性校验。驱动只能声明**已注册**的能力 id，不能在 manifest 里凭空造一个 UI 不认识的 id；因此“加驱动不改核心”适用于核心已提供的能力，“新增能力”则需要新增功能切片（及可选 UI/驱动 facet），但不需要改既有驱动。首版至少注册下表：

| 能力 ID | 含义 / limits 示例 | 必需还是可选 |
|---|---|---|
| `query.execute` | 所有驱动必须支持；不做假布尔，以基础接口为准 | 必须 |
| `query.cancel` | 取消方式：`protocol` / `destroy-session`；不支持的驱动不能伪装普通取消 | 必须（可声明 destroy） |
| `result.continue` | `{ mode: 'cursor' | 'offset', stableOrderRequired?: boolean }`；不声明时结果到首批即止 | 可选 |
| `transaction.managed` | 有真实 begin/commit/rollback 与状态读取 | 可选 |
| `transaction.savepoints` | 可选 | 可选（后续） |
| `catalog.browse` | 命名空间、对象列表、describe（基础工作台所需） | 建议所有 SQL 驱动 |
| `catalog.ddl` | 返回数据库原始 DDL | 可选 |
| `catalog.routines` | 过程/函数和源码 | 可选 |
| `catalog.search` | 对象名搜索 | 可选 |
| `data.edit` | 提供可定位行身份、参数绑定和 INSERT/UPDATE/DELETE 构建；缺失时 UI 不显示编辑网格。实施时加入乐观并发：`EditOperation.expected` 把原行可比列加进 WHERE，零影响行报 `database/edit-conflict` | 可选 |
| `planner.estimated` | 预估计划；返回格式由 planner 归一 | 可选 |
| `planner.analyze` | 实际执行计划；仅允许核心判定为安全只读的语句 | 可选 |
| `session.list` / `session.kill` | 服务端会话管理 | 可选 |

上表即实施后注册的全部 13 个 `FeatureId`（`packages/data-center/src/host/features.ts`；`session.list` 与 `session.kill` 各占一个 id）。`transaction.savepoints` 未注册（随 savepoint 用例一起加入）。

`catalog.snapshot`（规范化结构快照，供 Schema Diff）是**后续能力**：它随 Schema Diff 用例一起以新 facet 注册，v2 首版不注册占位 id。

每个功能返回统一状态，不合用几个全局布尔：

```ts
type FeatureState =
  | { state: 'supported'; limits?: JsonValue; note?: LocalizedText } // limits 形状由对应 FeatureDefinition 的 schema 定义并校验
  | { state: 'unavailable'; reason: 'unsupported' | 'version' | 'privilege' | 'configuration' | 'probe-failed'; message?: LocalizedText }
  | { state: 'unknown' }

interface EffectiveCapabilities {
  productId: string
  productLabel: LocalizedText
  serverVersion: string
  versionSupported: boolean
  facts: {
    readOnlyEnforcement: 'server' | 'policy-only'
    stringEscapes: 'backslash' | 'standard' | 'unknown'
    // 其它由核心统一注册、序列化的事实（不塞任意未定义对象）
  }
  features: Readonly<Record<FeatureId, FeatureState>>
  probedAt: number
}
```

- manifest 的声明回答“这个产品理论上能否”；`probe` 返回的覆盖回答“这个版本、账号、只读模式、命名空间此刻能否”。二者的差必须可解释。
- `facts.readOnlyEnforcement` 必须实测：无法证实的驱动只能标 `policy-only`；如果产品/驱动不支持真实只读，创建只读对比连接时 UI 明示这是策略保护，且受管功能按此降级。
- 探测只做只读、容错、带超时的能力读取；某个可选能力探测失败只让该项变 `unavailable(probe-failed)`，不应让基础 `query.execute` 不可用。探测结果按 `TargetScope` generation 缓存（含命名空间，必要时短 TTL），连接/凭据/设置/驱动重载即失效。
- Client 只消费 `EffectiveCapabilities` 做展示与交互；服务端在执行、续取、编辑、导出、查询计划等入口用同一个 feature gate 再验一次，错误 details 包含 `{ featureId, reason }`。

### 5.4 Driver / Session / 可选 facet

```ts
/** 某个产品的 load(productId) 返回值：无连接能力 + 建连接入口。可以在从未连接成功时加载，不能持有物理连接。 */
interface ProductRuntime {
  validateConnection(input: ConnectionDraft): Promise<ConnectionIssue[]>
  connect(request: ConnectRequest): Promise<DriverSession>
  readonly dialect: DialectRuntime
  readonly valueCodec: ValueCodec
  classifyError(error: unknown): DriverError
}

interface ConnectRequest {
  readonly connectionId: ConnectionId
  readonly revision: number
  readonly driverId: string
  readonly productId: string
  readonly options: JsonObject           // 已按 manifest 校验
  readonly secrets: Readonly<Record<string, string>> // 核心解析后才传入，不能落盘/打日志
  readonly namespace: readonly string[]  // 打开时的默认命名空间范围
  readonly access: 'read-write' | 'read-only'
  readonly timeouts: { connectMs: number; statementMs: number }
}

interface DriverSession {
  probe(signal: AbortSignal): Promise<ProbeResult>
  /** 一条已经由核心切分、未经改写的语句。返回行流或影响行数；maxRows/批大小由核心设上限。 */
  execute(statement: ExecuteRequest): Promise<StatementOutcome>
  /** 真正停掉正在跑的语句；幂等。无法确认时必须让会话在之后不可复用。 */
  cancel(reason: CancelReason): Promise<void>
  close(): Promise<void>

  readonly transaction?: TransactionFacet
  readonly catalog?: CatalogFacet
  readonly planner?: PlannerFacet
  readonly sessions?: SessionAdminFacet
  readonly edit?: EditFacet
}
```

- **无状态能力不放在 Session 上**：连接前的字段校验、方言、值编解码、错误分类属于 `ProductRuntime`；只有 `probe/execute/cancel/reset/close` 和需要连接内资源的可选 facet 属于 `DriverSession`。不能等到连接成功才有切分 SQL 或解析错误的实现。
- **基础方法必须窄**：连接、探测、单条执行、取消、关闭。不要继续往 `DriverSession` 里加备份、用户管理、导入等用例方法；它们以后是独立可选 facet，并且只有在有真实功能和测试时才定义。
- `CatalogFacet` / `PlannerFacet` / `EditFacet` 的每个方法都要对应 manifest 能力；返回核心定义的规范 DTO（如 `ObjectDescription`、`PlanOutcome`、`EditPlan`），不把驱动原始对象漏给上层。
- `DialectRuntime`：引号、限定对象名、占位符、字面量、分页/包装只读查询、事务控制效果判断与词法事实。安全分类与策略仍归核心；不允许驱动单方面宣布某条语句“安全读取”。**参数化表编辑 DML 的唯一生成者是 `EditFacet.build(...)`**，它可以使用本产品的 Dialect/ValueCodec 辅助，但核心 `data-edit` 只负责验证、预览、digest 与事务编排，不持有各产品 SQL 模板。计划的 `PlanSummary` 由 `PlannerFacet` 归一返回，不散落在核心。
- `ValueCodec`：驱动原生值 ↔ 核心 `CellValue` 的唯一桥。列元数据至少分 `nativeType` 与 `logicalType`，并提供 `nullable`、`editable`、`generated/identity` 等结构化标记；不再让客户端从类型字符串或 `extra` 文本猜。
- `DriverError`：`{ kind: 'auth'|'permission'|'syntax'|'constraint'|'cancelled'|'timeout'|'disconnect'|'transient'|'unsupported'|'protocol'|'unknown'; driverCode?; sqlState?; message; retryable: boolean }`。核心只按 `kind` 做控制流与 UI 文案；原始码保留在 details 供诊断。断连由驱动的 `classifyError` 判定，核心不维护 `PROTOCOL_CONNECTION_LOST` 这类供应商码表。核心不以 SQL 自动重试；仅连接建立/健康修复可重试。

### 5.5 规范值：去掉魔法字符串

`ResultCell` 从 `string | number | boolean | null` 升级为有正式 schema 的 JSON-safe 判别联合 `CellValue`，不再是“说明文字”：

```ts
type CellValue =
  | { kind: 'null' }
  | { kind: 'bool'; value: boolean }
  | { kind: 'number'; value: number }
  | { kind: 'int64'; value: string }
  | { kind: 'decimal'; value: string; scale?: number }
  | { kind: 'text'; value: string }
  | { kind: 'bytes'; base64: string; length: number }
  | { kind: 'temporal'; subtype: 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval'; value: string; precision?: number }
  | { kind: 'json'; value: JsonValue }
  | { kind: 'array'; elementType?: string; value: readonly CellValue[] }
  | { kind: 'opaque'; typeName: string; display: string }
```

- 明确区分 null、bool、有限 number、int64/decimal（字符串保留精度）、text、binary（base64 + bytes 类型）、date/time/timestamp（保留原精度和时区信息）、json、array、opaque；
- 文本内容即使写成 `hex:abcd`、`\x...`、JSON 字符串也永远是 text，不再靠前缀猜二进制；
- 核心提供唯一的值操作层 `CellValues`：合法性、按线上编码后的字节估算（预算必须按 base64/数组展开后真实大小计）、显示/复制格式、逻辑比较与稳定排序（int64/decimal 按数值、时间按瞬间/精度、binary 按字节）、过滤强制转换、编辑输入 parser。网格显示、排序/过滤/导出、值查看器、复制、表编辑与任务侧导出全部调用这一层，禁止前端一份、TaskCenter 一份。
- 编辑框/控件由列的 `logicalType` 决定，parser 产出带类型 `CellValue`；Client 不构造 SQL 参数，Host 在应用时用 `ValueCodec` 再校验并绑定。`opaque`/未知 logical type 一律只读。
- 不支持的驱动原生类型用 `opaque` 保留 typeName 与安全文本表示，不可静默转成错误语义的字符串。

这会触及 `ResultRow`、导出器、DataGrid、ValueViewer、table-edit 与所有适配器的 `toCell`；必须一次改完，避免留下两套 cell 表达。

---

## 6. 统一运行时

### 6.1 TargetScope 与 generation

客户端只能提交可验证的 `TargetRequest`（连接 id、想要的命名空间和它上次见到的 revision）；**权威 `TargetScope` 永远由 Host 根据当前连接记录、凭据与 Agent 绑定重新构造**。客户端提交的 `access`、`bindingRole`、`driverId`、`productId` 等即使出现也只能用于一致性比对，绝不作为授权输入：

```ts
interface TargetRequest {
  connectionId: ConnectionId
  namespace?: readonly string[]
  expectedRevision?: number       // 恢复的标签/重试带上；Host 发现已变化就返回 target-stale，要求显式重建
}

interface TargetScope {
  connectionId: ConnectionId
  connectionRevision: number       // 连接定义保存时递增
  driverId: string
  productId: string
  driverVersion: string
  namespace: readonly string[]     // 实际打开的默认范围；空数组=产品默认
  access: 'read-write' | 'read-only'
  bindingRole?: 'primary' | 'comparison' // Agent 场景
}
```

- `ConnectionCatalogService` 负责 `TargetRequest → TargetScope` 的唯一解析（应用当前用户、Agent 绑定和只读角色）；UI 的 tab 仅保存 `{connectionId, namespace, expectedRevision}` 的 TargetRef 和展示快照，不保存或回传授权字段。禁止从“当前选中连接”临时拼目标。
- `ConnectionManager` 为每次真实打开计算不可伪造的 `generationId`/fingerprint：它覆盖 TargetScope、连接定义的规范散列、凭据指纹（只存内存散列，不记录秘密）、运行时探测结果、驱动包版本。缓存能力、会话、租约都挂在 generation 上。
- 连接记录保存、删除、凭据变化、驱动卸载/升级都会让对应旧 generation 立即进入 `draining`：停止发新租约，取消/回滚旧事务，关闭游标/结果源，取消依赖它的导出/任务，然后关闭会话。旧结果继续可读已缓冲行，但 `hasMore=false, sourceClosed=true`；需要重新执行。
- 审批/执行应用层的 `PreparedManifest` 包含完整 TargetScope、当前 `generationId`、binding revision、policy revision、语句原文切片/分类/摘要。prepare 后改库、改连接、轮换凭据、重载驱动或改策略，re-digest/当前 generation 必然不一致 → `approval-stale`，必须重新准备与确认。导出任务与表编辑预览同样持有完整 scope + generation，不允许“用当前 record 重新打开原 SQL”；续取只有同 generation 的 result source 才有效。

### 6.2 连接、租约与配额

`ConnectionManager` 是唯一打开/持有/关闭物理会话的组件。应用层只调用运行时拿 `Lease`：

```ts
type LeaseKind = 'ephemeral-run' | 'transaction' | 'result-feed' | 'browse' | 'probe' | 'task-run'

interface Lease {
  readonly id: LeaseId
  readonly scope: TargetScope
  readonly generation: number
  readonly kind: LeaseKind
  // 只通过运行时的方法使用；不能让调用方拿到裸 DriverSession 后自行保存
}
```

- 每个租约对应至多一条物理会话，按 `LeaseId` 串行执行。会话状态：`opening → idle ↔ busy → draining → closed`；supervisor 记录 `owner`、`createdAt`、`lastUsedAt`、`expiresAt`。
- 浏览连接也走租约，只是 idle 时可保留；它不再是藏在 `BrowseConnections` 里的第二套连接管理。探测使用独立 `probe` 租约，不能抢占用户正在执行的事务会话。
- **v2 不做连接池，不留池化钩子**：只实现“受管专用连接”（ephemeral-run 每次新开、结束关闭，事务/游标/任务 pin 住）与可保留的 browse 会话。任何 `dirty/unknown/cancel-unconfirmed` 会话一律关闭销毁，绝不因“应该没事”复归池中。若未来确有性能需求，必须另立 ADR、重新设计 reset/健康契约并用基准证明，不能在 v2 预留半成品接口或配置开关。
- 配额（部署期 Config，可被单次请求调低）：全局最大活动 run、每连接最大会话、最大排队数/等待超时、连接超时、每条语句超时、整个 run 上限、取消确认宽限、事务空闲回收、结果/结果源 TTL、任务并发上限。超配额返回 `database/busy` 或进入显式 `queued` 状态，不能无限开连接。
- browse 元数据读取有独立数量/并发上限；长 introspection 不得占住用户事务。连接关闭必须有 grace deadline；超时强杀或丢弃句柄，并记录结构化失败，不偷偷吞掉。

### 6.3 运行、取消与事件订阅

`ExecutionSupervisor.startRun(plan)` 是唯一启动 SQL 的入口；它返回一个由 supervisor 持有的 `RunHandle`，RPC 的 AsyncIterable 和工具调用只是订阅者：

- Run worker 由 supervisor 启动并拥有，**不依赖消费者迭代**。事件写入有序 ring/journal（带递增 seq）；订阅者随时可读/从 seq 重放。消费者提前 `.return()`、网络断开或刷新，不会让清理代码不执行。
- 默认策略：UI 的 run 订阅断开即发出 `cancel('client-disconnected')`；显式 `cancelRun(runId)` 幂等；后台任务另有权衡策略（继续运行，直到任务被取消/完成）。无论取消来源，都会走到状态机终结。
- 状态：`queued → running → stopping → completed | failed | cancelled`。`stopping` 只是请求已接受，不是终态；驱动确认语句结束，或超过取消宽限后销毁会话，才进入终态并发布唯一 terminal 事件。`run/terminal` 带 `leaseDisposition: 'released' | 'rolled-back' | 'destroyed' | 'held-for-result-feed'`；UI 区分“干净释放”和“强制销毁”。
- **终态与结果源 pin 的所有权交接**：若最后一条语句要留下可续取结果，worker 在进入终态前把租约所有权原子移交给 `ResultSourceManager`，`run/terminal` 报 `completed + held-for-result-feed` 而不是谎称已 released；此时连接仍被结果占用是合法状态。之后 source 关闭/过期时发 `result/source-released`（带最终 `released|rolled-back|destroyed`）。通用 finally 只能释放自己仍拥有的租约，不得把已移交的会话误关。执行失败、取消或中断永不保留结果源。
- 取消/超时：每条语句和整个 run 分别有 deadline；core 用 AbortSignal 通知驱动，同时调用 `session.cancel(reason)`；驱动实现不能用“race 里 reject，后台原查询继续跑”来假装取消完成。若只能杀进程/断连接才能停，如实声明 `destroy-session` 并销毁，后续操作换新会话。服务端自己报的 timeout 与用户取消用不同错误种类；永远只有一个终态。
- 事件类型固定为：`run/queued`、`run/started`、`statement/started`、`result/created`、`statement/completed|failed`、`run/terminal`（及兼容 UI 需要的有序增量）。事件带 seq/runId/scope；`run/terminal` 内含最终 statements 摘要。任何代码不能靠“循环自然结束”才释放资源。
- 事件 journal 的条数/字节/TTL 上限见默认值表；终止事件至少保留到对应结果 TTL。订阅从 `afterSeq` 请求重放时，若该 seq 已被淘汰，返回明确的 `events-resync-required`（含当前最小 seq），Client 必须调用权威 `runStatus/resultSnapshot` 重新对账并恢复正常订阅，不能静默等待一个永远不会到的终态。任务日志同样有 `lossy`/offset 语义；测试必须覆盖“断线跨过终态”和“ring 溢出后重连”。

#### 结果与续取规则（明确语义，不靠偶然）

1. 一个 run 的所有语句使用同一条物理会话，保留会话内变量、临时表、事务控制等语义（除非明确是只读 browse/probe 租约）。
2. **只有 run 的最后一条语句可以留下可续取游标**。前面的语句若读到上限，关闭游标并标 `truncated: 'statement-limit'`，不会 `hasMore=true`。需要单独续取某条中间查询时，把它拆为新 run 执行。
3. 受管事务 tab 与脚本事务租约内不留下交互式游标：结果受单次预算约束，后续操作不被一个未消费结果占住；要浏览大结果，在自动提交标签中执行。流式导出是独立任务，用自己的专用租约从头到尾消费完。
4. `result.continue` 只对拥有 `result-feed` 租约的最终结果可用。游标归 `ResultStore` 的元数据 + `ResultSourceManager` 的 pin 会话共同管理；同一 result 同时只允许一个 in-flight fetch（per-result mutex），重复点击返回 busy 或等前一个完成，不能并发拉同一个游标。
5. 首批取多少由每结果预算/偏好决定，后续 fetch count 必须被服务端限制在配置硬上限（不得把任意 count 直接拼进 SQL）。fetch 期间返回的行仍经过结果预算 `append`，达到上限立即继续关闭并释放。
6. 释放顺序：标记 source closed → 关闭驱动游标（幂等、有超时）→ 归还/销毁租约 → 从 pending 表删除 → 发布 `sourceClosed/hasMore=false`。关闭任何一步失败都销毁会话，不把异常状态还给池。
7. 过期扫描器统一驱动：结果 TTL、结果源 idle TTL、事务 idle TTL、browse idle TTL 都由 supervisor 的时钟/定时器管理，并在 shutdown 清理，不依赖“下一条请求顺便扫”。**结果 TTL 从创建时固定，读取已缓冲页不续期；只有实际 fetch 下一批才更新 source `lastActivityAt`**。因此浏览已缓存行不会永久占住连接，长期不取下一批则 source 先过期关闭，但结果仍可读到自己的 TTL 结束。
8. 结果 DTO 包含 scope、generation、列/类型、截断原因、游标方式、源状态。generation 失效时旧结果仍可读缓存但不可续取/导出。

### 6.4 事务

- `TransactionManager` 持有 owner（tab/task）→ pinned 租约；acquire 后 `begin()`，用驱动真实状态确认；不能确认立即销毁。
- 同一租约的操作由 **FIFO 互斥队列**串行化：等待者在循环中重新检查条件，或由锁的所有权直接交接；绝不允许“全部被唤醒后一起进入”。同一 tab 的并发 run 请求按 FIFO 排队，排队可被取消；`commit/rollback` 只有 idle 的 `active` 才接受，busy 时返回明确的 `tx-busy`，由 UI 禁用按钮并提示等待，不靠 UI 猜状态。
- 状态 `active → settling → disposed`；commit/rollback 只能从 idle 的 active 进入 settling，新语句不能插队。提交/回滚失败或驱动状态不确定：best-effort rollback + 销毁会话 + 租约移除 + `tx/lost` 事件；不能继续宣称事务还在。
- 语句在事务连接上出错不擅自回滚（由数据库事务规则决定，由用户提交/回滚）；但取消/超时/断连等驱动状态不明则整个事务判为 lost，回滚后销毁。
- **事务模式由 Host 持有**：`TransactionView` 包含是否自动提交、当前状态/语句数/owner；客户端断线重连从 Host 对账，不再出现“Host 有租约但 UI 以为是自动提交”的分裂。tab 关闭、连接失效、插件卸载都走同一 `closeOwner`；关闭失败不得静默。
- savepoint、隔离级别等若未来有 UI/工具消费，再作为可选 facet 与能力加入；v2 不保留半成品字段。

### 6.5 生命周期与卸载

- Cordis `ctx.effect` 的 disposer 必须返回 Promise；先关闭新请求入口，再 `await runtime.shutdown()`：取消 queued/running/stopping 工作、关闭事务、结果源、browse、任务、驱动资源、清定时器。shutdown 可重入、幂等、有 deadline。
- 初始化是异步的：若在 `open()` 完成前卸载，晚到的 storage/controller/runtime 句柄必须立即关闭，不允许把已卸载的实例挂到存活 context 上。
- 驱动包注销时：Catalog 立即将 contribution 从“可用于新建”的列表摘掉（UI 不再提供该产品新连接），但 **Catalog/runtime 继续强持有已加载的 ProductRuntime 与活跃 Session 闭包**；`unregister` 等待对旧 generation 的取消/结算/关闭全部完成才释放引用并返回。新 acquire 返回 `driver-unavailable`。因此插件 disposer 必须 `await catalog.unregister(id)`，不会在活动会话还需要 `cancel/close` 时先把模块清掉。驱动包升级/重载同路径。
- 所有异步 worker 都登记在 supervisor，不允许“忘了 await 的 `void promise`”成为释放路径。日志记录关闭失败；禁止 `.catch(() => undefined)` 后宣称成功。

---

## 7. 应用层与功能切片

`DatabaseService` 拆成下列应用服务（位于 `packages/data-center/src/host/application/`）。它们只编排纯规则、仓储和运行时，不直接开连接/不支持 SQL：

| 模块 | 责任 | 主要依赖 |
|---|---|---|
| `connections` | CRUD、测试、v2 导入导出、连接状态查询 | DriverCatalog、credentials、runtime |
| `query` | 解析当前目标、切分/分类/策略、启动 run、订阅/取消、结果页、续取 | Policy、Supervisor、Dialect、Capabilities |
| `catalog` | 对象树、describe、DDL、routines、搜索；缓存与失效 | Browse 租约、CatalogFacet、Capabilities |
| `transactions` | 模式切换、begin/commit/rollback、tabs 对账 | TransactionManager |
| `data-edit` | 从结构化元数据判定可编辑键、预览、digest、参数化应用；无键表只读 | CatalogFacet、EditFacet、方言、TransactionManager |
| `explain` | 估计/实际计划用例、策略、汇总 | PlannerFacet、Capabilities |
| `bindings` | 会话 ↔ 连接/命名空间/角色（仅属于 Host） | 仓储、connections |
| `policy` / `agent` | AI 危险开关、PreparedRun、审批绑定、工具适配 | query 的公共规则；不能绕开 runtime |
| `history` | 用户历史（独立于审计） | history 仓储 |
| `tasks` | 导出/导入/备份等长任务编排 | TaskCenter、Supervisor |
| `audit`、`diagnostics` | 操作审计与运行时观测 | AuditSink、logger、metrics |

跨模块复用纯规则（SQL 风险分类、语句切分、审批摘要）放在 `application/query-rules` 或 SDK 的纯函数模块，代码 owner 明确，避免复制到多个服务。现有 `policy.ts`、`sql-risk.ts`、`prepared-run.ts` 中正确的判断逻辑保留，但输入类型改为新 DTO；不保留旧签名。

### 7.1 新功能的标准形态

新功能优先按以下顺序选择最轻的落点：

1. **纯用例组合**：只依赖既有 facet。例如新的导出格式 = 读取 `CellValue` + 格式 writer；只在核心增加一个功能目录，驱动不用改。
2. **新可选 facet**：只有部分产品原生提供的能力（账号权限管理、原生备份、批量装载、执行计划提示等）。在 SDK 定义窄 facet + FeatureId + capabilities/limits，受影响驱动实现并过契约测试，其他驱动不实现；UI 与 Host 按能力隐藏/拒绝。
3. **新语句类别/策略**：在核心 feature 的分类规则（按方言词法）与 Policy 表登记，默认未知类别仍拒绝；所有驱动自动受益，不往驱动里写授权逻辑。
4. **新 UI/结果视图**：在对应应用功能和 Client 里新增独立目录、store 与 `ResultViewContribution`/tab 类型，不往闭合的 `ResultTab.kind` 或 `RunEvent` 加字段。核心必需功能直接编译进核心 Client（v2 唯一的 UI 落点，见 8.4），结果视图通过 Client 内部 `resultViewRegistry` 登记。UI 仍由 capability 决定是否可用。

每个功能至少交付：共享 DTO 与 schema、Host 应用服务、能力门禁、RPC 定义、Client store/UI（有 UI 时）、失败与权限测试、对受影响数据库的真实集成用例、支持矩阵条目。功能代码不能直接 `new DatabaseConnection()` 或 import 驱动包。

### 7.2 三个示例（用来验收切片是否成立）

- **Schema Diff**：新增 `features/schema-diff` 用例和可选 UI 包；依赖新增的 `catalog.snapshot` 能力/规范化 `ObjectSnapshot`（对象身份、列 logicalType/默认值/生成列、约束、索引等所有权信息），不能只拿 DDL 文本猜语义。实现该 facet 的驱动参与，未声明 `catalog.snapshot` 的产品不显示语义 diff（不要核心为各库解析 DDL）；差异算法与展示仍不进入各驱动。
- **数据导入**：新增 `TaskCenter` 任务类型；解析输入、按表/列类型经 `ValueCodec` 转换、通过 EditFacet 参数化批量写入；可选驱动批量装载 facet 作为优化，不改变基础实现。导入不是裸露的 `Connection.execute` 调用。
- **索引/慢查询诊断**：新增用例读 `planner`/`SessionAdmin` 与指标；不塞进 `db_read` 的 action enum。AI 若要调用，单独注册工具，并复用同一应用服务、完整审批与审计。

### 7.3 策略与审批只有一道门

- 所有写、锁读、可能执行写操作的 `EXPLAIN ANALYZE`、存储过程调用等风险判断都发生在应用层公共规则中；人工入口只受连接只读/数据库权限约束，AI 入口还受实时 AI policy 约束。驱动只执行已经通过门禁的语句切片，不参与授权决策。
- `PreparedManifest` 是审批票：它在一次 `tools/pre-execute` 里冻结**完整 TargetScope + generationId + binding revision + policy revision + 规范 SQL 切片/分类/摘要/displayReason**，并以 Host 生成的调用标识（callId/digest）保存为一次性/短期记录。审批只走 DSH 的标准 `ask`/answerer 流程；插件不再在工具体里直接调用 `approval.request`、不自行读取 `policy` 配置绕过流水线（当前 `agent-tools.ts` 的体内 fallback 必须删除）。
- `execute` 只接受同一调用标识对应、未消费、未过期的 manifest；执行前重新解析当前目标、能力/policy，并核对 generation/digest。缺失、已消费、已过期、任何字段变化都返回 `approval-required`/`approval-stale` 并拒绝执行，由模型重新发起完整调用，绝不“体内再问一次”。
- `approval policy = never` 由 DSH 审批流水线在派发 answerer 前强制拒绝；工具层不复制其判断，只把结果映射为 `approval-policy-never`。显示给用户的理由包含环境标签、目标名/库、语句数、首条写/风险，但批准永远只属于该确切 manifest。
- 人工/Agent/任务都写同一结构化审计；审批同意不是数据库授权，数据库账号权限与真实只读仍是最终硬边界。

---

## 8. Client、RPC 与状态

### 8.1 RPC 契约只有一个来源

- 将当前手写的 `DatabaseController`、`DatabaseApi`、`descriptors` 三份（54 个方法全部重复）改为**单一权威 schema 源**：按 feature 分组的 API 定义覆盖方法名、参数、返回 DTO、流事件、错误 details 和取消信号。构建脚本从它生成 Client API/types/descriptor、Host 参数校验与路由/返回 schema 校验/类型约束；Host 处理器必须实现生成的接口，缺一个方法或 DTO 不匹配在编译期失败。不再用“三份手写表 + 相等测试”，也不保留手动改生成物的例外。错误码同样是生成源的一部分，`ERROR_CODES` 与各 feature 错误 details 一并漂移检查。
- 方法按资源/用例命名（`connections.*`、`query.start/cancel/fetchResult`、`catalog.*`、`tasks.*`），但保留一个 DSH Remote namespace 由清单生成；“通用 method/payload 总线”不允许，参数仍强类型、有前后校验。
- 所有可能阻塞的调用（开启 run、获取下一批、取消未立即完成等）必须携带/关联可取消 signal；不能传 signal 的 unary RPC 不用于可长时间阻塞的操作。run/result 订阅带 `afterSeq`，由 supervisor 事件日志补发；事件已被淘汰时按 6.3 的 `events-resync-required` 对账。长任务不再占用 RPC 流，改为任务订阅与产物下载。
- RPC 只返回 session 控制快照和事件，不返回裸驱动对象/连接句柄/秘密。错误统一 `{ code, message, details }`，错误码表从一份枚举生成，Client 不依赖未知内部码也能显示。

### 8.2 连接与目标绑定

- 数据源、会话、控制台/编辑器标签分开。**每个 SQL 标签保存 `targetRef: { connectionId, namespace, expectedRevision }`**（可为空=草稿）；执行时只发送 `TargetRequest`，Host 按 6.1 重新解析并返回新的展示快照，绝不再取“工具栏当前选中连接”。工具栏选择只决定“新开标签继承哪个连接”；已有标签不随选择漂移。左侧连接树与 SQL 标签是不同概念。
- 刷新恢复：标签、文本、目标引用（含 expectedRevision）、当前激活 tab 都进 workspace 域；若连接已被删/改/缺失或 revision 变了，标签显示“目标不可用/已变更”，保留文本并让用户显式重绑，不能静默沿用旧方言或换成默认连接。草稿标签首次执行时显式绑定并持久化。
- 通用连接表单由 manifest 渲染；选择产品后下拉字段、默认端口、认证、密钥槽随 manifest 变化。不保留 `FormState` 的 host/port/user/... 固定结构或 `DEFAULT_PORTS` 表。
- 所有发回数据库的 SQL 模板都由 Host 的 `ProductRuntime` 产生：分页/取行、表编辑 DML 由 `EditFacet`，INSERT 字面量与生成的 SELECT/UPDATE/DELETE 骨架由方言；Client 只做展示/纯交互。编辑器的当前语句高亮、选区范围、格式化和补全只消费 manifest 下发的 `authoring: SqlAuthoringProfile` + 共享纯函数，不直接读 Engine，也不需要在线连接；Host 执行时仍用权威切分器重新切分，并用契约样例保证两处边界一致。CodeMirror 的语言模块按 `authoring.editorLanguageId` 从通用注册表选择（MySQL/PostgreSQL/标准等），没有专属模块则回退到 profile 驱动的标准高亮。

### 8.3 Store 与缓存

每个 feature 有自己的 store/actions：`connectionsStore`、`editorStore`（tabs 与目标）、`catalogStore`（分资源 keyed cache）、`runStore`、`resultStore`、`transactionStore`、`taskStore`、`preferencesStore` 等。根 `Workbench` 只做组合，不再把 13 个 store 的创建逻辑与跨域业务都堆在一个工厂/大对象。

- 服务器权威快照 + 不可变更新 + 迟到响应 token（保留现有正确模式）；`catalogStore` 用通用 keyed resource cache，按 `(generation, namespace, objectKind/key)` 缓存。每个 scope 有 `catalogEpoch`：手动刷新、提交后的可能影响结构的 DDL（事务内未提交的 DDL 不能误判已生效）、连接/凭据切换都使其递增并丢弃相关 key；外部会话改 schema 不会通知插件，所以列表缓存默认 TTL 30 s、下次读取过期重取，详情缓存只在显式刷新/epoch 变更/dependents 失效时更新。loading/error 统一由 cache 管理。
- 表编辑依赖 Host 返回的结构化列 traits / keys / 预览 statement；Client 只保存用户草稿和展示，不再复制“主键/唯一键”判定，也不解析列 extra。
- `ResultStore` 拆分运行事件归并、已到行缓存、分页/续取与视图排序过滤的职责；视图层消费规范 `CellValue`，所有导出共用类型化值模型。
- 所有本地保存显式串行化并反馈失败：编辑草稿、偏好写入不能先更新 lastSaved 再 fire-and-forget；加载失败不清空用户数据；`pagehide` 只保证即时发出，不承诺未确认落盘成功。
- Capabilities 是连接 store/capability store 的一等数据：能力未加载/unknown 时相关入口禁用而非默认显示；能力变化驱动按钮重绘。

### 8.4 前端体积与拆包

- **v2 只有一种 UI 落点**：所有功能（连接、查询、结果、目录、编辑、计划、历史、设置、任务列表）编译进核心 Client，按 feature 目录拆 store，结果视图经 Client 内部 `resultViewRegistry` 登记。**可选 UI 包的扩展 API（`dataCenterUi` / `registerClientFeature`）按本节自己的规则执行：没有真实走通的第一方可选功能，就不承诺这套 API。** 它随第一个真实的可选功能（Schema Diff UI）一起引入，届时须满足：版本化 Cordis 服务、贡献类型 `resultView`/`catalogPanel`/`settingsSection`/`command`/`taskDetail`、插件卸载自动撤销贡献与订阅、不暴露 DOM body/全局写权限、不承诺给第三方。
- 核心 Client bundle 只保留工作台骨架与上述必需模块；独立功能包单独计量，不占核心体积。核心 `lib/client.js` 保留 warning 850 KiB / hard 900 KiB 门槛并逐步降低预算；构建输出 per-feature/per-bundle 报告，新增功能必须声明是“核心必需”还是“独立可选包”，禁止以“顺手多打进来一个重库”的方式超预算。

---

## 9. 持久化、凭据与设置

### 9.1 新域与记录

开发期不迁移旧 `dsh_data_center` 域。改造落地时删除该域的旧存储并从零创建下列新域。**版本号含义固定如下**：域 spec 的 `version: 1` 是这个新域的存储格式版本；每条记录/文档的 `schemaVersion: 1` 是该记录格式自身的版本；面向用户的连接导入导出文件另叫 `version: 2`（与旧 `version: 1` 文件区分）。以后改变不兼容记录形状时，不能只在仓储里“收到后再转换”：DSH storage-domain 在 `open()` 时先按当前 zod schema 校验所有已存记录，一条失败会拒绝整个域。因此未来破坏性升级必须提前提升域版本/更换域或保留一个能解码旧值的 zod schema，再在受控迁移步骤中重写；v2 没有历史负担，不实现迁移器，也不写“仓储自动迁移”的假承诺。

| 域 | 内容 | 特性 |
|---|---|---|
| `dsh_data_center_control` | connections（公共信封）、policy、AI session bindings | 小而关键，安全策略写不被大草稿阻塞；打开必须宽松到“缺驱动也能读连接列表” |
| `dsh_data_center_workspace` | SQL 标签/目标、布局、格式、结果偏好、历史开关等 | 可包含大文本，独立写链、校验与上限；与 control 分开 |
| `dsh_data_center_history` | 手动执行历史（用户可见，可清空/关闭） | 环、可丢弃，不是审计 |
| `dsh_data_center_tasks` | 任务记录、进度与少量日志摘要 | 重启时将 running/stopping 标为 interrupted；不自动重放 |

运行 id、结果、游标、事务、租约、指标不持久化。每条控制记录只存稳定信封：

```ts
interface ConnectionRecord {
  schemaVersion: 1
  id: ConnectionId
  name: string
  driverId: string
  productId: string
  options: JsonObject                 // 驱动 manifest 声明并校验的普通字段
  secretBindings: Record<string, SecretBinding> // 只有引用方式，绝无值
  readOnly: boolean
  environment?: string
  color: ConnectionColor
  revision: number                    // 保存/凭据配置变更递增
  createdAt: number
  updatedAt: number
}
type SecretBinding = { kind: 'record' } | { kind: 'env'; ref: string }
```

- 核心不把 `driverId/productId/options` 的合法性绑定到存储 schema。打开域时只校验公共信封；连接实际使用时由 `Catalog.resolve()` + manifest validator 校验字段并给出可定位错误。这样卸载一个驱动不会让其他连接与整个域不可用。
- 连接 import/export v2 包含 `format: "dsh-data-center/connections", version: 2, connections: [{ name, driverId, productId, options, secretBindings(record→无值), ... }]`，不包含任何秘密；导入先检查 driver/product 是否存在，再逐字段校验。旧 v1 文件不受理（明确错误、无转换分支）。
- 保存连接前的校验只做当前 manifest；如果某个已存连接引用了未安装的驱动，UI 显示“需安装驱动 X”，允许改名/删除/导出但不能测试/连接。

### 9.2 凭据

- 核心定义窄的 `CredentialStorePort`（`readRecord` / `modifyRecord` / `deleteRecord`、记录变更与 reference 变更订阅），由一个 `DshCredentialStoreAdapter` 接到运行中的 rc.4 服务。rc.4 的 `@deepseek-ai/dsh-credentials` 类型已声明 records 与 `record-updated`/`reference-updated` 事件；仓库当前的 peer 依赖/适配器只接了旧的 `resolve/describe/set/unset`。**阶段 B 的第一项就是补匹配版本的依赖/类型，用真实 DSH 注入做读写、独占修改、删除和事件冒烟**；运行时若缺这些能力，v2 直接报 `credentials-api-incompatible`，绝不退回按名字写 env ref 的旧办法。适配层隔离 DSH API 的版本差异，业务层只依赖该端口。
- 对 `SecretBinding {kind:'record'}`，键仅由稳定 `connectionId` + slot 派生，例如 `credentialKey('dsh-data-center', `${connectionId}.${slot}`)`；**不使用连接名**。值只通过 `CredentialStorePort`（生产为 `modifyRecord`）读写；删除连接时按 slot 清 record。可选的 `kind:'env'` 是用户明确指定环境变量名时才使用，不能默认回退把密码写进环境引用。
- 用户输入密码/令牌后只发给 Host 的专用保存方法；Host 负责写 DSH credentials record。Client 只拿到 `secretStatus: {slot, configured, source, writable}`，从不读取值，也不展示名称派生的 ref。
- `credentials/record-updated`、`reference-updated` 以及每次 acquire 时的秘密指纹共同保证：修改密码、外部 env 变化后不复用旧连接。轮换不要求改连接名或写连接 options；旧 generation drain，下一次探测/打开用新值。
- 必须覆盖中文连接名、仅大小写/标点不同的名字、多密钥槽、删除后清理、无权限读写 credential store 的降级（只支持 env，并说明不可保存密码）。不得把记录权限描述成 OS 级密钥箱；DSH credentials 是受控的本地记录。

### 9.3 设置分层与 Config

- **部署期 Config**：连接超时、运行上限/并发/排队、结果硬上限、取消宽限、任务并发、日志级别等。实现真正的 `Config` schema 并让它进入 `apply(ctx, config)`；需要原位更新的字段用 DSH 支持的 volatile 语义，普通字段变更按框架重启语义处理；禁止插件自行改写 profile 文件。没有消费者的 `StartupConfig` 若不实现就删除。
- **用户偏好**：结果批大小/缓冲预算、历史开关、布局、格式等，存 workspace 域，可被单次请求调低；服务端 clamp 到部署硬上限。AI 安全开关继续存独立实时 policy，不属于 Config。
- **凭据**：只走 credentials；不进入 Config/options/日志。
- 设置页显示生效值与硬上限来源（部署策略 vs 用户偏好），避免改了不生效。

---

## 10. 任务中心、审计与可观测性

### 10.1 TaskCenter

长操作（流式导出、批量导入、备份恢复、迁移、批量 DDL 等）不能再绑定一条 RPC 流或前端组件生命周期。新增 `TaskCenter`：

```text
任务记录：id, kind, owner(kind/id), scope snapshot, title, createdAt, state, progress, message, error, counters
状态：queued → running → stopping → succeeded | failed | cancelled
重启恢复：非终态记录 → interrupted（不自动执行 SQL）
```

- 任务的 SQL 作为 `ExecutionSupervisor` 的 stream run 执行（`sink` 逐批写入产物文件），`TaskCenter` 只管准入、状态、事件与产物，不再自己持有租约或取消逻辑；UI 只订阅 `tasks.watch(taskId, afterSeq)`，刷新或重开页面按 id 续看进度/日志/结果。日志用有界 append-only ring/文件，按 absolute offset/seq 增量读取并标 `lossy`，不要无限累积。取消幂等；任务终止语义与 Run 一样等驱动/worker 确认或强制销毁资源，不把 stopping 当完成。
- 元数据按需持久化到 tasks 域；输入中的秘密不入记录，只存引用；scope、配置、SQL 快照/摘要和审批绑定要能审计。重启后保留记录用于查看与“创建新任务重试”；不自动重试非幂等操作，重试前做幂等键/状态检查。
- **任务产物是一等契约**：`TaskArtifact { id, taskId, kind, filename, mime, bytes, createdAt, expiresAt, state:'ready' }` 由 TaskCenter 写入 Host 管理的专属数据目录并登记所有权；`tasks.listArtifacts(taskId)` 和可取消的流式下载 RPC 只允许同一 owner 读取。成功完成后可在保留期内任意重看/重新下载，不再依赖浏览器持有一个 Blob；任务被取消/失败时默认删除不完整文件，不提供半成品下载（若以后要支持，必须另立 `partial` 合同、标注与校验，不在 v2 隐式存在）。任务删除、过期、启动对账都会删除对应文件；删除失败有日志/指标，不吞。产物的字节数、TTL、总容量进部署配额表。
- 任务与查询共用 `ExecutionSupervisor`、配额与取消语义，但任务可有自己的并发上限和拥有者；任务不套用 DSH `ctx.jobs`（它归属活 Agent、面向文本输出），只借鉴其准入、first-wins terminal、bounded ring 的纪律。
- 现有的流式导出/未来的导入是首批 TaskCenter 用户；原先挂在 `ResultTabs` 组件里消费 base64 RPC 流的实现删除。

### 10.2 审计、历史、诊断分离

- **用户历史**：手动执行历史（500 条环）用于 UI；可按用户设置关闭/清空，不是合规记录，也不记全量数据库审计。
- **审计**：`AuditLog` 端口 + 本地追加式实现（JSONL 或专用存储均可，需原子追加/轮转/容量策略），记录连接创建/修改/删除、审批决定与执行、成功/失败的手动与 Agent 执行、表编辑 apply、导入导出任务开始/结束、凭据变更的元事件（不记值）。字段至少 `{ at, actor:{kind,sessionId?}, action, scope, approvalDigest?, outcome, durationMs, rows?, bytes?, errorKind? }`；SQL 文本是否落审计按配置（或哈希/裁剪），敏感值永不记录。只追加、不能被普通历史操作清空；UI 不提供任意“清空审计”。
- **诊断/日志**：使用 `ctx.logger` 的结构化日志，事件名如 `db.connection.open`、`db.run.finish`、`db.cancel`、`db.lease.release-failed`、`db.task.transition`，仅含 id/耗时/行数/字节/错误种类，不输出密码/SQL 字面量整文。现有把 Host 诊断写入核心域、以及任何已认证 peer 都可写 `clientTrace` 挤掉 Host 证据的问题一并移除/隔离。
- **指标快照**：每个 generation/全局统计 open/idle/busy/pinned 会话、活动/排队 run、未关结果源、活动事务、task 队列、失败/取消分类、探测时长等，通过只读 diagnostics RPC/设置页暴露；用单测验证计数在 release/destroy 后回零。日志/指标不是持久审计，三者不可互相替代。

---

## 11. 实施顺序与旧代码处置

改造在一条集成分支上完成，最后作为一个破坏版本合并。下面每一步都要求编译、契约测试与对应旧测试替换完成；**不允许把临时适配层、旧类型或旧域带进最终合并**。临时兼容只允许存在于未发布的开发分支内，且有删除清单。

### 阶段 A：新契约与基础模型（先删“旧词汇”）

1. 新建 `packages/driver-sdk`：manifest、FieldSpec、FeatureId/FeatureState、CellValue、TargetScope、ConnectRequest/Session/Facets、DriverError、契约测试工具；写 `validateManifest` 和 feature registry。
2. 新 Host 契约：共享 DTO 按 `connections / catalog / query / results / transactions / editing / explain / history / tasks / preferences` 拆文件（保留单一 barrel 也可以，但领域不混写）；所有 ID 使用品牌类型；删除 `Engine`/`Flavor`/旧 `SqlDialect` union。
3. 淘汰旧 shared 助手：`identifiers.ts`、`export-cells.ts`、`sql-generators.ts`、`connection-rules.ts`、`sql-split.ts` 的 engine 分支拆为“核心纯算法 + 产品 manifest/Dialect 提供的事实”；在此之前不写新的 engine 特判。
4. 参考清单：`shared/contracts.ts`（787 行）按领域拆；`host/ports/connector.ts` 与 `host/adapters/registry.ts` 移入 SDK/新 Catalog；`host/domain/product-profile.ts` 删除；`host/storage/spec.ts` 的 engine/flavor zod 枚举删除。

### 阶段 B：运行时与持久化重建（先让旧 bug 不可能再发生）

1. 实现 `ConnectionManager`、generation/租约、配额、健康、失效、browse 会话、CapabilityCache/Probe；它拥有唯一打开/关闭路径。
2. 实现 `ExecutionSupervisor`（启动、事件日志、取消、timeout、停止等待、终态）、`ResultStore`（类型化值、预算、TTL）、`ResultSourceManager`（游标 pin、单 in-flight fetch、TTL/释放）、`TransactionManager`（串行队列、状态机、lost）、`TaskCenter` 骨架；所有定时器的所有权归 supervisor。
3. 新存储域和仓储：control/workspace/history/tasks；`CredentialStorePort` 真实适配 + 读写/事件冒烟；重构 connections、policy、bindings、preferences 的新记录；启动路径只打开新域；按附录 B 清理旧 `dsh_data_center` 开发数据与旧 `DC_DB_*` 凭据。
4. 用假驱动写状态机/故障注入测试（先不依赖真库）：提前退流、取消不确认、事务竞态、失效、shutdown、配额、结果预算；阶段验收后再接真驱动。

### 阶段 C：四个第一方 DriverPack 迁入新协议

1. 新建四个 `driver-*` 包，manifest 只声明真实支持的产品；驱动代码移入包内并去掉对外部 domain/shared 的反向依赖。先迁移 SQLite 与 PostgreSQL（实现差异最小/事务游标最典型），再 MySQL 家族，最后 Oracle 家族。
2. 把旧连接类按 facet 重建：执行/取消/事务/异常 -> Session；元数据 SQL/DDL/routines/search -> CatalogFacet；计划 + 计划摘要 -> PlannerFacet；会话列表/KILL -> SessionAdmin；表编辑 SQL -> EditFacet；引号/占位符/分页/字面量/值映射 -> Dialect/ValueCodec。拆分时保留已经验证过的正确细节（行数截断原因、Oracle/NUMBER/LOB 保真、OB 回退、SQLite 进程游标），但依据新能力表重新测试。
3. 删除旧 `src/host/adapters/**` 与旧 `src/host/ports/**`；核心 `DriverCatalog` 不再 import 任何具体驱动。补驱逐/热重载场景测试与每驱动契约测试。

### 阶段 D：应用层与 Client 全量切换

1. 将 `DatabaseService` 拆为第 7 节列出的应用模块，重写查询/导出/表编辑/事务编排走新 runtime；删除 `runner.ts`、`runs.ts`、`run-connection.ts`、`result-sources.ts`、`tx-leases.ts`、`browse.ts` 中旧的资源管理实现（纯规则可移入对应 manager）。`agent.ts`/prepared-run 接完整 TargetScope + generation；删除工具体内直接问审批的 fallback，按 7.3 只保留 pre-execute 一道审批门。
2. RPC 单一清单与生成/校验；Host Controller 变薄，无策略、无资源管理；Client `remote/database.ts` 的 54 个手写方法和 descriptor 表替换为生成物/清单校验。错误码表统一生成。
3. Client 拆 store 与 feature；重写连接表单为 manifest 表单；SQL 标签绑定 TargetScope；按 EffectiveCapabilities 显示/隐藏与解释；表编辑只消费结构化 metadata；结果网格/导出/查看器改类型化 `CellValue`；将结果视图/菜单注册表从闭合 kind 改为功能贡献。
4. 删除旧 `ConnectionPanel` 固定表单、`SqlEditor` engine switch、`fallback mysql/postgres`、旧缓存/重复编辑判断与相关旧测试。补 Client 组件用例与端到端交互验证。

### 阶段 E：运维能力、打包与最后清理

1. TaskCenter 承载流式导出及首个长任务（含产物下载/保留/清理）；审计/日志/指标/Config 到位；移除旧诊断写入和 `clientTrace` 滥用路径；补齐取消/超时/断连分类、只读真实性校验、错误模型。
2. 分化构建：核心/各驱动包/客户端 bundle；新增架构检查与预算；包清单、图标/本地化、DSH manifest/patch 更新；本地安装脚本能同时安装核心与四驱动，没有驱动包时也能启动。
3. 清理清单：删除所有旧 enum、旧 schema、旧 import v1、旧文件/旧导出、过期文档段落；`grep` 架构规则通过；重写 README/总体设计中的架构章节与支持矩阵（从 manifest/契约测试生成或校对）；旧的验证记录标注历史。
4. 全量验收见第 12 节；冻结 Driver SDK `apiVersion=1` 与首个 v2 版本。

### 阶段 F：用新驱动/新功能反向验证（并入合并门槛）

至少完成一个**不修改核心**的新驱动走通原型（SQL Server 最推荐：两级命名空间、Windows/实例认证、T-SQL、`GO`、分页/占位符/类型都不同于现有四库；时间有限可先 DuckDB 验连接/值模型，但 SQL Server 才能验证产品差异）。再完成一个只消费既有 facet 的新功能（建议一种新的导出格式，例如 Parquet/NDJSON 里的一个），以及 Schema Diff（新增 `catalog.snapshot` 可选 facet 与独立可选 UI 包，用来验证跨驱动 facet 和届时才引入的 `dataCenterUi`）；流式导出已作为 supervisor 的 stream run 落地。若走通需要改核心 engine 分支或加特例，则架构未完成，不能以“先特殊处理”合并。

---

## 12. 测试与验收矩阵

### 12.1 契约测试工具（随 SDK 发布）

每个 DriverPack 必须通过同一组契约测试，advertised feature 逐项测，不支持的 feature 必须返回带 featureId 的结构化不支持，而非原始驱动异常：

- **连接/探测**：manifest 校验、必要字段/秘密槽、连接失败分类（认证/网络/TLS/未知）、probe 无副作用、有版本门禁、只读标志与实际一致、未知产品/驱动 fail-closed。
- **执行/结果/值**：查询行、影响行数、多结果/无结果、空结果、NULL/空串、超长值、int64/decimal 精度、二进制、时间/时区、JSON/数组/opaque 往返；只取一批即停且驱动不把全表读进内存；超过预算标记原因正确。
- **事务**：begin/inTx/commit/rollback、断开/取消/报错后的状态、不会释放带事务的连接；事务脚本中的控制语句与游标语义。
- **取消/超时**：取消后直到驱动确认或会话已销毁才终态；重复取消幂等；服务端 timeout 与用户取消可区分；断连可分类并失效缓存。
- **分页/续取**：每产品 cursor/offset 真实行为、最后一页、无 `ORDER BY` 模式如实声明、同一游标并发 fetch 被串行/拒绝、关闭/过期/TTL/销毁资源归零。
- **可选 facet**：catalog / planner / sessions / edit 的存在必须与 capabilities 一致；每个已声明的 feature 至少一个正例、无权限/不支持的反例。

### 12.2 Host 运行时与安全回归（假驱动 + 真驱动）

| 场景 | 必须断言 |
|---|---|
| 消费者在 `statement/completed` 后提前 `.return()`/断流 | supervisor 仍走 cancel/结算；终态事件唯一；连接/会话/结果源计数归零/按 TTL 受管 |
| 最后一条结果留下 cursor 后 run 终态 | `run/terminal` 为 `held-for-result-feed`，通用 finally 不误关；source 关闭后才有实际 release 事件与计数归零 |
| 多语句 `SELECT 超一页; UPDATE/COMMIT` | 中间结果不再 `hasMore=true`，后续语句不在游标事务里意外执行；最后一条可续取语义有明确测试 |
| 两个并发操作争用同一事务 tab | 不会同时执行；先到先服务或明确 `tx-busy`；状态一致；等待者取消不会丢通知 |
| 在 A 库/角色准备，改绑定或改连接后 execute/export | 全部 `approval-stale`；不会打开新 host/新库；旧事务被回滚/销毁；旧结果源关闭 |
| 删除/编辑连接、轮换凭据、卸载/升级驱动时有活动 run/tx/cursor/task | 新租约拒绝/迁移；旧资源 drain；无残留句柄；旧任务标失败可解释，不自动重启 |
| shutdown/初始化未完成即卸载 | `await` 后无定时器、pending worker、会话、任务；晚到句柄关闭 |
| 并发数超限/排队/取消 queued | 不越界开连接；queued 取消有终态；排队与执行超时分别报告 |
| 凭据 | 中文名、相似名不串号；重命名不搬秘密；删除清 record；值不进日志/API/错误 |
| 目标与审批 | 客户端只发 TargetRef；恢复标签时 revision 变化 → 显式重绑；prepare 后改库/凭据轮换/驱动重载 → `approval-stale`；工具体无第二审批入口 |
| 事件重连 | 断线跨过终态仍可重放/对账；ring 淘汰后 `events-resync-required` 后经 `runStatus` 恢复，不悬挂 |
| SQLite/所有驱动记录重建 | 新域从零打开；某驱动缺失不阻止控制域加载；错误记录导入被明确拒绝 |
| 驱动错误映射 | 断连/取消/超时/权限/语法/约束分类；核心无供应商错误码集合；不自动重试非幂等 SQL |

### 12.3 真实数据库矩阵

- 每个发布驱动至少跑其代表性的真实版本：现有 MySQL 8.4、PostgreSQL 14/17、Oracle、OceanBase（MySQL/Oracle 模式）、SQLite 临时/内存文件；新增 SQL Server 按支持版本。
- 集成覆盖：连接、对象元数据（表/列/索引/外键/DDL/routines/search/sessions）、查询截断与续取、取消/超时、事务提交回滚、表编辑预览/应用/冲突回滚、计划、导出（CSV/JSON/INSERT 流与客户端其它格式）。OceanBase-Oracle 仍标“待真实租户验证”，不能拿主 Oracle 通过冒充。
- 对每个 driver 的 manifest feature 生成/核对支持矩阵；测试 skip 必须显式原因，不能把 skip 当通过。

### 12.4 Client/端到端

- 能力驱动：不支持 planner/sessions/routines/edit/continue 时按钮/分区不出现并给出原因；绕过 UI 直接调用被 Host 拒绝。
- SQL 标签切连接不漂移目标；刷新恢复 target；删连接后显示不可用而不回退。
- 动态 manifest 表单渲染与校验；连接测试/保存/删除/重命名；多密钥槽。
- 类型化结果：`hex:` 普通文本、二进制、decimal/int64、时间、null 的显示/排序/过滤/复制/导出/值查看一致。
- 表编辑：无键/视图只读，生成列不误编辑，Host 预览/客户端显示一致，事务应用/冲突回滚。
- TaskCenter：导出/导入可刷新后按 id 继续看、进度/取消/失败可恢复；未重连时不丢结果。
- TaskCenter 产物：完成文件刷新后仍可按 owner 下载、取消/失败不残留半成品、过期与删除真正回收文件；不同 owner 不能下载。
- 可选 UI 包（随 Schema Diff 一起引入）：`dataCenterUi` 注册的 Schema Diff 在独立 `dsh.client` 包中工作，插件卸载撤销全部贡献；无 `catalog.snapshot` 的产品不显示入口。v2 首版无此项。
- 键盘/可访问性/主题既有基线不回退；主链接、空态、错误态与中断态文案中英齐全。
- 真实安装：核心 + 四个驱动 bundle 的 stage/install、只装核心、卸载一个驱动、重启 DSH 后新域生效；浏览器端无旧 bundle 缓存错误。

### 12.5 新驱动 / 新功能准入门槛

- 新驱动：只新增自己的包/行，不改核心产品分支；manifest 完整、apiVersion 支持、合同测试全过、真实库集成过、支持矩阵/文档可见、bundle 和惰性加载符合预算；无原生/ABI 泄漏到核心。
- 新功能：单一切片目录与契约、走同一门禁/runtime、不新增 `Connection` 大方法（除非确认为新的窄 facet）、具备能力降级与审计/指标覆盖、更新测试矩阵与支持说明。评审必须检查“无驱动的产品名、无第二条执行路、无 UI 主导的权限/编辑判断”。

---

## 13. 关键设计决定与默认值（实施时不再重新发散）

1. **保留模块化单体，不做微服务/OSGi；驱动作为同 monorepo 的可独立打包 DSH bundle。** 第一方内置驱动仍走同一 DriverCatalog 注入协议。
2. **产品 manifest 与实现分离；DriverPack 是安装/加载单位，Product 是用户连接选择的语义单位。** 连接身份包含 driverId + productId；无全局 Engine/Flavor enum。
3. **无兼容层。** v2 新域、新 RPC、新类型、新前端从零开始；旧 `dsh_data_center` 域在开发 profile 中删除。只产出 v2 导入格式并拒绝 v1。
4. **核心不存驱动私有字段，不在持有域打开时校验驱动选项。** 只校验公共信封；使用连接时解析 manifest 与 capabilities。
5. **v2 不做通用连接复用。** 只保留受管专用连接和可超时的 browse 会话；池化及其 reset/health 契约不在 v2 内，未来作为独立 ADR 重新设计。
6. **只有最后一条语句可保留交互式游标；事务内不保留交互式游标。** 多语句语义一律同会话。导出走独立任务的专用租约。
7. **任务在进程内执行，记录可持久化；重启不续跑 SQL，只标 interrupted。** 自动重试仅限明确幂等且注册了重试策略的操作，默认不重试写。
8. **所有异步资源都有 owner 与 deadline；`void close()` 不再作为释放路径。** shutdown 返回 awaitable Promise 并由 Cordis 等待。
9. **凭据只存 DSH record/env ref，不存值、不从名字派生。** 轮换/缺失/环境变化都会使旧 generation 失效或拒绝新操作。
10. **审计/用户历史/诊断严格分离。** 任何一处都不能拿另两处替代；审计不暴露秘密。

### 13.1 数值默认值、范围与生效规则

以下为 v2 初始默认值，全部随 `Config` schema 校验并显示在设置/诊断页；不再散落为常量。键名与范围以 `packages/data-center/src/host/config.ts` 的 `CONFIG_RANGES` 为准（`[min, max, default]`）。标“热”的项在下一次操作边界读取（`runtimeOf(config)` 取 volatile 对象的当前值）：新建 run/事务/fetch/task 步骤/租约获取时使用新值；已经开始的单个驱动调用不追溯截断，但下一个语句、下一批 fetch 或下一次获取立即按新值判定。调低并发上限不杀正在跑的活动调用（空闲的多余会话被关闭，新获取等待/受限直至低于上限）；需要立即停止用取消或 shutdown。用户偏好只能把请求值调低到其范围内，并再被 Config 硬上限 clamp。

设置页「运行限制（部署配置）」可以直接修改这些值：`updateRuntimeLimits(patch)` 按 `group.field` 键校验范围后，经 DSH config editor 写入 profile 的 `cordis.patch.yml`（`database` 行的 `config.runtime`），`runtime` 为 volatile 字段，保存后不重启插件；全部恢复默认时该行的 config 覆盖被移除。被更高层（home patch / 命令行 overlay）覆盖时写入被拒绝，报 `database/config-rejected`。

| Config 项（实际键） | 初始默认 | 允许范围 | 生效 | 超限/触发结果 |
|---|---:|---:|---|---|
| `connections.connectTimeoutMs` | 15 s | 1–120 s | 热 | 连接阶段报 `database/timeout`，不留下半开会话 |
| `connections.closeTimeoutMs` | 3 s | 0.1–30 s | 热 | `session.close()` 超过即放弃等待：租约关闭、句柄进 zombie 列表，shutdown 再试一次后记录并放手；挂起的驱动永远不能钉住 run、槽位或卸载 |
| `query.statementTimeoutMs` | 60 s | 0.1–3,600 s | 热 | 取消该语句；run 终态 `failed(error=timeout)`，状态不明则销毁会话 |
| `query.runTimeoutMs` | 300 s | 1–3,600 s | 热，随 run 创建快照 | 到总 deadline 取消当前语句并终态 failed(timeout)；不继续后续语句 |
| `query.cancelGraceMs` | 5 s | 0.1–30 s | 热，随取消创建快照 | 驱动未在该时间内确认结束则销毁会话，再发唯一终态；`release=destroyed` |
| `query.maxActiveRuns` | 8 | 1–64 | 热 | 超过则进入 queue（若还有位置）；无位置立刻 `failed(database/busy)` |
| `query.maxQueuedRuns` | 16 | 0–256 | 热 | 只能对新建 run 生效；满则立刻 `failed(database/busy)`，不占连接 |
| `query.queueWaitTimeoutMs` | 10 s | 0.1–120 s | 热，随排队创建快照 | queued 超时 → 未执行、终态 `failed(database/busy)`；显式取消则 `cancelled` |
| `query.maxSessionsPerConnection` | 4 | 1–32 | 热 | 获取租约在 queueWait 内等待空位；超时 `database/busy` |
| `query.maxOpenSessions` | 32 | 1–256 | 热 | 全局同上；当前活动连接不因调低被强杀 |
| `query.eventLogEntries` | 2,048 | 128–16,384 | 热；按最旧淘汰 | seq 不再可用就发 `events-resync-required` |
| `query.eventLogTtlMs` | 30 min | 1 min–24 h | 热 | 终态事件至少保留到 `results.ttlMs`（TTL 取两者较大值） |
| `browse.idleMs` | 15 min | 1 min–24 h | 热 | idle browse（`pinned-browse`）会话关闭；下次浏览重新打开 |
| `browse.maxPinned` | 4 | 1–16 | 热 | 显式连接保留的可复用浏览会话全局上限；计入 `query.maxOpenSessions` |
| `transactions.idleMs` | 5 min | 30 s–1 h | 热 | 无 busy 的 idle 事务自动回滚；busy 不计 idle，结束后重新计时 |
| `results.ttlMs` | 30 min | 1 min–24 h | 热；创建结果时快照 | 结果与其 source 过期关闭；读缓冲页不续期 |
| `results.sourceIdleMs` | 5 min | 30 s–1 h | 热 | 无 fetch 的 source 关闭并释放会话；已缓冲结果仍可读到 TTL |
| `results.fetchSize` / `maxRows` / `maxMb` | 200 / 100,000 / 64 | 50–5,000 / 1,000–1,000,000 / 8–4,096 | **用户偏好**（workspace 域，不在 Config 中），创建 run 时快照；受 Config 硬上限 clamp | 行数/编码后字节任一先到即截断，续取 count 再被硬上限限制 |
| `results.maxTotalMb` | 16,384 | 32–65,536 | 热；每个结果创建时算生效上限 | store 生效总预算 = `min(maxTotalMb, max(32 MB, 4 × 该结果生效的单结果 maxMb))`；总预算满时后续 append 被截断并标 `total-bytes`，不驱逐其他 tab 的结果；低于单结果上限时设置页明确提示 |
| `catalog.listCacheTtlMs` | 30 s | 0–1 h | 热；读取缓存时判断 | 过期后下次访问重新读取；手动刷新/epoch 失效立即生效 |
| `tasks.maxConcurrent` | 2 | 1–16 | 热 | 多余任务排队，受 `tasks.queueMax` / `tasks.queueWaitTimeoutMs` 限制 |
| `tasks.queueMax` | 16 | 0–256 | 热 | 任务队列满则拒绝新任务（`database/busy`） |
| `tasks.queueWaitTimeoutMs` | 10 s | 0.1–120 s | 热 | 排队任务超时 → 终态 failed(busy)；显式取消则 cancelled |
| `tasks.logBytes` | 256 KiB/任务 | 16 KiB–4 MiB | 热；任务创建时快照 | 环形保留最早可淘汰的日志并标 `lossy`，绝不无限增长 |
| `tasks.artifactTtlMs` | 24 h | 1 min–7 d | 热；产物完成时快照 | 到期后台清理文件与 registry；过期再下载返回 artifact-expired |
| `tasks.artifactMaxMb` | 1,024（1 GiB） | 1–16,384 | 热 | 超过单文件上限任务失败并删除半成品 |
| `tasks.artifactTotalMb` | 5,120（5 GiB） | 64–65,536 | 热 | 总容量满时拒绝新任务产物配额，不淘汰未过期产物 |

与设计稿的差别：设计稿把运行限额写在 `runtime.*` 前缀下，实现按 `connections / query / browse / transactions / results / catalog / tasks` 分组（顶层 volatile 对象是 `runtime`，键是 `runtime.query.maxActiveRuns` 这种两级形式）；`tasks.artifactMaxBytes` 改为以 MiB 计的 `tasks.artifactMaxMb` / `tasks.artifactTotalMb`；`query.eventLogEntries` / `query.eventLogTtlMs` 归入 `query` 组。Agent 工具 `db_read.maxRows`（1–500，默认 200）是独立的工具级预算，不属于 Config。

日志级别/日志 sink 是普通启动期 Config（改后按 DSH 重载语义）；上述运行时限额热更新。任务并发/产物默认值是 v2 的最低运维合同，变更默认值须同步改本表、schema 和测试，不在代码中硬编码第二套数字。

### 13.2 主要风险与控制

- **一次性改动面大**：按阶段 A→F 的垂直依赖推进，每阶段用假驱动/真驱动/集成门禁验证，拒绝“先加特例后补”。分阶段只存在开发分支，不发布双轨。
- **状态机和并发最易错**：先用可注入时钟/假 session/故障注入把第 12.2 节逐条变红变绿，再接真驱动；禁止用真实数据库作为唯一并发测试手段。
- **各驱动的方言行为被低估**：contract suite 强制每个声明的 feature 真实验证；SQLite/Postgres/MySQL/Oracle 的特殊行为直接沉淀为 dialect/facet 测试和文档，不再写核心分支。
- **性能回退/包变大**：先以受管专用连接保正确性；指标对比连接建立耗时、活跃会话数与启动耗时；驱动独立包+惰性加载，预算 CI 拦住回退。
- **范围膨胀**：新功能必须按第 7.1 节落位；DriverPack 只实现已有核心用例需要的 facet，不预先造几十个空方法。v2 先稳定最小可用 SPI 与四个第一方驱动，再以 SQL Server 原型验证，不开放不受信第三方。

---

## 附录 A：旧文件 → 目标归属（清理时逐项核对）

| 旧位置 | v2 处置 |
|---|---|
| `src/shared/contracts.ts` | 按连接/catalog/运行/结果/事务/编辑/偏好/历史/任务拆 DTO；删 `Engine`/`Flavor` 与旧 union |
| `src/shared/capabilities.ts`、`src/shared/categories.ts` 的 engine/dialect 枚举 | 移入 driver-sdk 的 FeatureRegistry/manifest/词法事实；旧类型删除 |
| `src/shared/identifiers.ts`、`export-cells.ts`、`sql-generators.ts`、`sql-split.ts` | 纯核心算法 + Dialect/ValueCodec 输入；不再接收 `Engine` |
| `src/shared/connection-rules.ts`、`connection-export.ts` | manifest 通用校验/表单规则 + v2 导入导出；旧固定字段规则删除 |
| `src/host/ports/*`、`src/host/adapters/**`、`src/host/domain/product-profile.ts` | 删除，分别由 driver-sdk/各 driver 包/DriverCatalog manifest 取代 |
| `src/host/domain/service.ts` | 拆为第 7 节应用服务；只留薄组合入口 |
| `src/host/domain/runner.ts`、`runs.ts`、`run-connection.ts`、`result-sources.ts`、`tx-leases.ts` | 由 ExecutionSupervisor / ResultSourceManager / TransactionManager 取代；纯规则保留进对应模块 |
| `src/host/domain/browse.ts` | 浏览租约+Catalog 应用服务+规范化缓存；旧连接管理删除 |
| `src/host/domain/connections.ts` | ConnectionService + Catalog/manifest 校验 + 稳定凭据；删除 engine 特判 |
| `src/host/domain/table-edit.ts`、`plan-summary.ts`、`sql-risk.ts`、`prepared-run.ts`、`policy.ts`、`agent.ts` | 纯规则按新 DTO/scope 重写或迁移；资源部分交 runtime；prepared scope 完整化 |
| `src/host/remote/controller.ts`、`src/client/remote/database.ts` | 单源 API 清单/生成绑定；应用服务切分；不再手抄 descriptor |
| `src/host/storage/spec.ts`、`repositories.ts` | 新四域 schema 与仓储（域 version 1、记录 schemaVersion 1）；`CredentialStorePort` 真实适配与冒烟；旧 `dsh_data_center` reader 不保留 |
| `src/host/agent-tools.ts`、`tools.ts` | 工具 schema/执行改新 DTO/能力，保留唯一审批门和 Host 身份；不复用旧 Prepared 形状 |
| `src/client/stores/**`（含 `index.ts`、`snapshots`） | 按 feature 拆 store；TargetScope 绑定/能力驱动/类型化结果/缓存失效/串行落盘 |
| `src/client/page/**`（ConnectionPanel、Toolbar、EditorTabs、TableDetail、ResultTabs、TableDataView、AiPanel 等） | 通用 manifest 表单/能力驱动入口/TargetScope 标签/函数贡献视图；剔 engine 分支与重复编辑规则 |
| `src/client/editor/**`、`grid/**`、`exporters/**`、`views/**` | 纯类型化/纯算法模块；访问 profile 而非 Engine；旧引擎 fallback 删除 |
| `scripts/build.mjs`、`stage.mjs`、`check-boundaries.mjs`、`check-manifest.mjs` | 多包构建/stage/安装；新架构检查；每包预算；不再手改 `DRIVER_HOMES` 才能加驱动 |
| `test/**` | 旧 engine/fixture 测试按新契约重写；新增 SDK 契约套件、runtime 故障注入、client 组件、端到端、真实库矩阵；旧类型相关用例不得“先跳过”保留 |
| `docs/README` 架构/支持矩阵章节、`docs/DETAIL.md` | 最后统一回写为 v2；历史验证记录留作历史并注记，不引用旧接口作规范 |

---

## 附录 B：开发环境破坏性切换清单

开发期没有旧数据迁移器，以下是一次性人工/脚本步骤，必须写进实施 PR 的升级说明与开发重置脚本（只针对开发 profile，不自动删除用户的其它数据）：

1. 停止/卸载旧 `dsh-data-center` bundle，备份可有可无；确认没有旧版进程仍在写数据库。
2. 删除旧域 `dsh_data_center` 的存储（包含旧 connections、旧 diagnostics/history/preferences 等）及其仅由旧 schema 使用的文件；不触碰其它插件的域。创建的新域只有第 9.1 节的四个 `dsh_data_center_*`；启动日志应明确报告打开这四个新域，不尝试读旧域。
3. **旧的密码不在旧域里**：v1 通过 `DC_DB_<连接名>_PASSWORD` 等引用写进 DSH credentials 的值/记录不会随域删除消失。由开发者用 DSH credentials 的列表/管理能力核对并手动清除已知的旧 `DC_DB_*` 引用或旧 records（不批量删其它插件的 key；不要猜名字匹配就删除）。新版本不读取它们。新 v2 的测试连接应使用 record 绑定或新路径验证已无旧引用。
4. 丢弃旧 `dsh-data-center-connections-*.json`（v1）文件；用 v2 重新建立测试连接。若旧 profile 的 profile patch 中还有旧驱动/旧 bundle 行，卸载并重新按“核心 + 四个驱动 bundle”安装，重启后核对没有第五个残留驱动 row。
5. 执行 `git grep` 清理清单与第 12 节测试；确认旧域目录、旧 `Engine` 类型、旧 RPC descriptor 都不再被编译或打包。本文中的清理是开发切换，不承诺最终用户无损升级。
