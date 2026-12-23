# dsh-data-center v2

DeepSeek Harness 的数据库工作台插件。v2 按 [架构改造方案](<docs/dsh-data-center-架构改造方案.md>) 重写：核心只认 Driver SDK 的 manifest、能力与运行时 facet，不再认识某个数据库产品，也不保留旧引擎枚举、旧 RPC、旧存储域或兼容层。

> 当前版本为 `0.3.0-v2`（开发分支 `refactor/v2-architecture`）。从旧 `0.2.0-m4` 切换是**破坏性的**：请先阅读下面的“从旧版切换”，不要直接复制旧数据目录。

> 界面已恢复为原工作台布局：连接侧栏 · 两行工具栏 · SQL / 对象浏览标签 · 结果区与状态栏 · 右侧 AI 面板；设置页也回到原分区样式。页面只读取 v2 DTO，表单按 `FieldSpec` 渲染，运行目标仍是每个 SQL 标签的显式 `targetRef`——连接选择器只决定新建标签继承哪个连接，不改已有标签；目标失效时界面要求显式重绑。旧版的 DSH 共享右键菜单（连接行，以及结果网格的列 / 行 / 单元格）已接回 v2 操作；连接列表的方向键 / Home / End / 菜单键、侧栏对象搜索与命中直达、关闭事务标签前的提交 / 回滚确认、导入预览、结果列宽拖动 / 多种复制格式也已恢复。SQL 编辑区重新使用 CodeMirror 6（语法高亮、keyword / 表名补全、当前语句高亮、括号匹配、搜索与历史、Ctrl/Cmd/Alt+Enter）；本地结果导出恢复 CSV / JSON / Markdown / INSERT / HTML / XML / XLSX（当前视图或全部已取回行）；值查看器恢复文本行号 / 换行、JSON 树与路径复制、十六进制和图片预览。结果网格恢复按可视窗口渲染，SQL 与连接详情标签一起持久化；消息详情显示完整 SQL / 错误 / 租约处置，任务面板可读取事件日志，计划显示原始数据。v2 Host 新增 `listServerSessions` / `killServerSession` 路由，连接详情可按权限查看并结束其它服务器会话（拒绝结束当前工作台会话）。对象“数据”页恢复内联表格编辑：最多读取前 200 行，双击改值、新增行、标记删除，多个修改合并为一次 `previewEditBatch` 预览，并由 `applyEdit` 在同一个 Host 事务中原子执行。AI 输入框重新支持 `@连接名[/命名空间]`：候选来自 v2 连接列表与 `listNamespaces`，选择后通过 `bindSession` 加入会话目标，并保留引用序列化与命名空间下钻。
>
> 本轮按 v2 边界补回了四项旧能力：AI 的 `db_read / db_execute / db_explain` 富工具卡片（有界展示投影，不另存完整结果）；各 DriverPack 归一化的计划树（MySQL / OceanBase-MySQL、PostgreSQL、Oracle 可用，文本回退）；无主键表的唯一键显式选择确认与提交前重核；显式连接 / 断开的可保留浏览会话（默认 15 分钟空闲释放、全局最多 4 条、SQL/事务/游标/导出仍各自持有租约，不做通用连接池）。设计、边界与验证点见 [v2 四项能力恢复设计](<docs/v2-四项能力恢复设计.md>)。界面已全量接入中英文（约 930 处 `t()`、762 条英文词条，缺英文时回退中文源码句）；语言默认跟随 DSH 当前语言（zh 字典也带源句 key，中文客户端不会落到英文回退），工作台设置「工作台偏好 → 界面语言」也可在 中文 / English 间切换（写入 DSH 语言设置、整个客户端生效）。

## 包

| 包 | 作用 |
|---|---|
| `@dsh-data-center/driver-sdk` | 公开边界：`./wire`（JSON-safe DTO/schema）、`./cells`（唯一 `CellValue` 操作层）、`./runtime`（Host/驱动接口、manifest 校验，以及所有驱动共用的纯工具：错误载体与分类、abort 竞速、有界关闭、标识符引用、前导关键字、事务效果、计划归一化、能力派生、行身份派生、编辑 DML 构造、版本比较）、`./contract`（`runContractSuite`：每个 DriverPack 必须通过的合约测试套件） |
| `dsh-data-center` | 核心 DSH bundle：Host 内核、应用切片、生成的 Remote API、Client、DBA 预设工具 |
| `@dsh-data-center/driver-mysql` | MySQL、OceanBase-MySQL DriverPack |
| `@dsh-data-center/driver-postgres` | PostgreSQL DriverPack |
| `@dsh-data-center/driver-sqlite` | SQLite DriverPack（含可杀死的 runner 子进程） |
| `@dsh-data-center/driver-oracle` | Oracle Thin、OceanBase-Oracle DriverPack |

核心 `packages/data-center` **不依赖或打包**任何数据库库。四个驱动各自是 DSH Host bundle，安装核心后即使一个驱动也没有也必须能启动：连接列表仍可读，界面显示“需安装驱动”。

## 架构

```text
Client (manifest forms, TargetRef SQL tabs, typed result grid, tasks)
   │ generated typed Remote descriptors (single source: shared/api.ts)
Host generated controller → validation → audit of declared routes → application services
   │
ExecutionSupervisor(stream runs for queries and export tasks) ─ ResultStore / ResultSourceManager / TransactionManager / TaskCenter
   │
SessionRuntime / GenerationReaper ─ LeaseTable (single ledger) / RuntimeScheduler (every timer) / capacity / target invalidation
   │
DriverCatalog ── DriverContribution.manifest + lazy ProductRuntime
   │  Driver SDK apiVersion 2
driver-{mysql,postgres,sqlite,oracle}  (independent bundles)
```

- **DriverPack → Product → ProductRuntime → DriverSession**：manifest 是连接表单、方言词法、能力声明的唯一来源；`load(productId)` 延迟加载；会话只暴露 `probe/execute/cancel/close` 和显式 `facets` map（`continuation/transaction/catalog/planner/sessions/edit`）。原始会话和 facet 不离开 `SessionRuntime`，应用层只拿到受控的 `SessionOperations` 或窄端口。
- **能力开放注册**：`FeatureRegistry` 由功能切片注册 id，驱动 manifest 只能声明已注册的能力；只注册核心有消费者的 id；`EffectiveCapabilities` = 声明 + probe，Client 只做展示，Host 在每个入口再次校验。
- **Client 按 feature 拆 store**：`connections/editor/catalog/run/result/transaction/task/preferences/ui` 九个 store（`useSyncExternalStore` + 不可变快照 + 单调序列令牌）由 `createWorkbenchStores()` 显式组合；`Workbench.tsx` 只做组合（98 行、0 个 `useState`），每个组件用 `useStoreSelector` 只订阅自己的切片；迟到响应一律按令牌丢弃；SQL 标签的目标失效时执行/计划/导出按钮禁用并提示重绑，绝不回退到默认连接；`catalogStore` 按 `generation|catalogEpoch|kind|key` 缓存并合并并发请求，切标签不再触发 RPC 风暴；快照读取默认复用已缓存对象（不置 loading、不通知订阅者），只有新 generation、语句结束或刷新连接才显式 `refresh: true` 重取，避免 hook 反复重取导致「就绪 / 正在读取能力…」闪烁；结果视图经内部 `resultViewRegistry` 登记；破坏性操作统一走 `ui.confirm` 对话框；品牌 id 经 `ids.ts` 构造，无 `as never`。
- **规范值**：结果/编辑/导出统一使用 `CellValue` 判别联合和 SDK `CellValues`；二进制、精度整数、decimal、时间、JSON、数组、opaque 不再靠字符串前缀猜。
- **权威目标**：Client 只发 `TargetRequest`。Host 由当前连接记录、凭据和绑定重建 `TargetScope` 与 generation；改连接/凭据/驱动/策略会 fence 旧 generation，使审批、表编辑预览和结果续取失效。只有**连接定义本身**变化才会 drain 同一连接的旧 generation：默认库为空的连接，其浏览 pin（namespace `[]`）、绑定到某个库的 SQL 标签和只读比较绑定各持有自己的物理会话，彼此共存，不会互相 fence。
- **受管运行时**：一次租约对应一条专用物理会话；v2 不做通用连接池。`LeaseTable` 是租约的唯一账本（容量预留即入账，所有计数都是派生视图）；对会话与 facet 的每一次调用都经 `SessionRuntime.use()` / `SessionRuntime.execute()`——busy 相位、可用性守卫、驱动输出 schema 校验（违规即 `protocol` 并销毁会话）、错误分类只在这一处。执行 worker 与 RPC 流、工具调用解耦，事件有 seq 的有界 journal；取消必须等驱动确认或超过宽限后销毁会话才终态。`session.close()`、游标关闭、事务控制、探测与 shutdown 全部有 deadline（`RuntimeScheduler` / `connections.closeTimeoutMs`）：挂起的驱动被放弃，保留供关停重试的 zombie 句柄有上限，诊断保留累计计数，永远钉不住 run、槽位或卸载。Host 应用层与运行时统一使用注入的 `RuntimeEnvironment.clock/scheduler`（生产 `DeadlineScheduler`，测试可用虚拟时间），R20 门禁禁止应用层绕过环境直接使用 wall clock 或原生定时器。
- **任务只有一条执行路径**：导出任务的 SQL 作为 supervisor 的 stream run（`sink` 逐批写入产物文件）执行，`TaskCenter` 只管准入、状态、事件与产物，不再自己持有租约、取消或 grace 逻辑。完整终态 TaskView 先进入持久化控制面 outbox，再由可重试 handler 落盘 tasks 域并写审计，避免“产物已提交但终态记录未落盘”。
- **namespace 作用于运行连接**：`target.namespace` 不只是目录过滤——MySQL 以该库打开物理连接（`packages/driver-mysql/src/config.ts`），PostgreSQL 连接后 `SET search_path`（`driver-postgres/src/runtime.ts`），Oracle `ALTER SESSION SET CURRENT_SCHEMA`（`driver-oracle/src/runtime.ts`）；未限定的表名在目录、SQL 标签与 Agent 绑定三处解析到同一位置。MySQL 的 `database` 连接字段可留空；此时 SQL 标签必须先在工具栏数据库下拉选择库（manifest 的 `NamespaceLevel.required`），否则下拉显示「选择库…」并标红、状态栏同显「选择库…」，执行 / 计划 / 导出被拦截并提示，不会把 SQL 发到无默认库的会话去撞 `ER_NO_DB_ERROR`。
- **语句切分只有一份**：`packages/data-center/src/shared/sql-boundaries.ts` 由 Host（`host/application/query-rules.ts`）与 Client（当前语句高亮、格式化词法）共用；按括号深度切分，Oracle 匿名块与 `q'[…]'`、`CREATE <例程>` 体的 `BEGIN…END` 嵌套（manifest `routineObjectKeywords`）整体为一条，未闭合注释/字面量与全角 `；` fail-closed 为 `database/bad-request`。`WITH` 按每个 DML 语句头列出 `categories`（每个 CTE 体、嵌套 WITH、外层主语句；`MERGE`→update）逐类过 AI 策略，`noWhere` 也按各 DML 子句的 WHERE 判（子查询 / CTE 里的 WHERE 不能给外层免责）。边角：Oracle `DECLARE` 段内嵌子程序、MySQL `REPEAT()` 函数与长 `CREATE … FUNCTION` 头、Oracle `nq'…'` 均能正确切分。
- **表编辑乐观并发**：`EditOperation.expected` 把原行值加进 UPDATE/DELETE 的 WHERE（`packages/driver-sdk/src/edit.ts`），方言可声明 `comparable`（PG 排除 json/xml；Oracle 仅保留 text/bool，排除日期/时间戳/数值/LOB 等无法忠实回绑的列）；MySQL 启用 `FOUND_ROWS` 让 affectedRows 等于匹配行数；客户端跳过 opaque/bytes/json/array 与不可比较的 expected。零影响行报 `database/edit-conflict` 并回滚（`host/application/edit.ts`）。
- **Remote 只接受 owner**：`host/remote/base.ts` 拒绝非 owner principal（Agent 走 `db_*` 工具与审批门）；`ROUTES` 声明 `audit` 的路由由 Remote 层统一记录 actor/outcome/时长/错误码与 `detail`（仅 id/name/kind/role 等标识，不含 SQL、选项或秘密）；非 DomainError 的路由失败把堆栈写入 Host 日志。info 级事件 `db.connection.open / db.run.finish / db.run.cancel / db.task.transition / db.kernel.open / db.shutdown.done`。
- **AI 工具预算**：四工具各自声明 `required` 与参数白名单（`host/agent-tools.ts`）；`db_read.maxRows`（1–500，默认 200）冻结进 `PreparedManifest` 并同时作为 run 与 fetch 预算；结果单元格超过 2048 字裁剪（`cellsClipped`），`hasMore` 含预算截断。
- **可保留的浏览会话**：显式连接只保留一条 `pinned-browse` 给短元数据读取，默认空闲 15 分钟释放、全局上限 4 条，计入现有会话配额；运行、事务、游标、导出仍各自按需开关。断开是连接级取消，不删除保存的连接，也不改变它的 generation id。
- **结果所有权**：只有自动提交 run 的最后一条语句可以保留游标；终态前把租约交给 `ResultSourceManager`，事件标 `held-for-result-feed`。结果 TTL 固定，读缓冲页不续期；结果源空闲只关闭源并释放连接。
- **持久化**：`dsh_data_center_control`、`_workspace`、`_history`、`_tasks` 四个新域；每条记录声明 `schemaVersion`，控制面/工作区聚合与 outbox 同一次原子写提交（revision + CAS），control 聚合还保存外部凭据写入的 `credentialIntents`。`TerminalProcessor` 顺序消费 outbox，handler 有截止期限，handler/ack/fail 任一写入失败都进入可重排退避重试；用户导入导出格式 version 3（只声明 slot）。旧 `dsh_data_center` 域不被打开或读取。
- **凭据**：只通过 `CredentialStorePort` 访问 DSH rc.4 record API，不按连接名派生。每次保存先在 control 域持久化 intent，再向新的 Host-only key 写入凭据；连接记录携带 `credentialKeys[slot]`，其提交是凭据代的原子切换，旧 key 由提交后的 outbox 删除。失败或崩溃不会覆盖/删除旧连接仍引用的凭据，未被记录引用的 staged key 由启动和周期恢复清理。记录能力缺失 fail closed；显式 env 引用才读环境。
- **长任务**：导出的 SQL 作为 supervisor 的 stream run 执行，`TaskCenter` 只管准入、状态、事件与产物（`ArtifactStore` 负责 tmp→final 原子发布、同步字节预留、TTL、启动恢复与引用计数删除）；重开页面按 task id 继续看，终态产物可重新下载，取消/失败删除半成品；重启把非终态任务标为 `interrupted` 而不重放 SQL。run/task 终态先持久化 outbox，瞬态存储失败按调度器退避重试，关停有界收敛。
- **审计/历史/日志/指标分离**：用户历史可清空/关闭；日志使用 `ctx.logger` 字段；指标为快照（含 zombie 会话与各计数器）；审计是 append-only JSONL，三类来源都会落盘——run/任务终态、凭据变更元事件，以及 `ROUTES` 里声明了 `audit` 的安全相关 RPC（连接增删测/导入导出、kill 会话、事务提交回滚、explain、表编辑应用、AI 策略、会话绑定、导出任务、产物下载/删除）由 Remote 层统一记录 actor/outcome/时长/错误码，应用服务无法遗漏。每次 RPC 在网关生成结构化 `traceId`（Agent 工具执行同理），经 `AsyncLocalStorage` 透传到 run/task/transaction 的 view 与全部事件、控制失效日志、历史、审计、日志行（`trace=<id>`）和返回给 Client 的错误 `details.traceId`；Client `UiError` 提取同一 `traceId`。无旧诊断域写入和 `clientTrace` 写入口。

更详细的契约、默认值和阶段划分见 [架构改造方案](<docs/dsh-data-center-架构改造方案.md>)；每产品 × 能力的支持情况、Client 能力清单、Config 默认值与 RPC 方法表见 [支持矩阵 v2](<docs/数据库管理插件-支持矩阵-v2.md>)。

## 开发

环境：Node ≥ 24、DSH ≥ 0.3.0-rc.3、npm workspaces。

```powershell
npm install
npm run generate      # 从 packages/data-center/src/shared/api.ts 生成 Host/Client RPC 绑定
npm run build         # SDK → 四个驱动 → 核心 Host/Client/tools
npm run typecheck     # 全工作区 strict TypeScript
npm test              # SDK/Host 运行时/假驱动故障注入与驱动单元测试
npm run check         # 架构规则 + manifest/loader 契约/体积预算
npm run stage         # 输出可安装 folder：stage/dsh-data-center 及四个驱动
```

`npm run verify` 依次运行 build、typecheck、test、check。构建报告写入 `build-report.json`。Client 按入口拆包并分别设置硬预算：主入口 `lib/client.js`（DSH ModuleLoader 外壳，128 KiB）、`lib/client.workbench.js`（340 KiB）、`lib/client.editor.js`（512 KiB）、`lib/client.i18n-en.js`（96 KiB）、`lib/client.exporters.js`（32 KiB）；可选块通过 DSH 原生包内 chunk 协议和 scoped `require.async` 加载，Host 与四个驱动分账计量。

### 包边界（检查器强制）

- 核心 Host 源码不得出现产品 id（mysql/postgres/sqlite/oracle/oceanbase/sqlserver）或分支；产品差异只能放在 DriverPack。
- 核心 Host 不得 import 具体驱动包；驱动包不得 import 核心或 DSH Host/Client 实现。
- Client 不得 import SDK `./runtime`、DriverPack、Host 或 Node 内置；只可用 `./wire` 类型和 `./cells` 纯运算层。
- RPC 方法、参数 schema、返回 schema、Client descriptor 全部由 `packages/data-center/src/shared/api.ts` 生成；生成物过期是构建失败。
- 旧 `Engine` / `Flavor` / `SqlDialect` 封闭词汇、旧 `dsh_data_center` 域字面量在 v2 源码中被禁止。
- cordis Service 子类（Remote 控制器）不得声明 `#` 私有成员：cordis 通过上下文调用服务方法时以 Proxy 作为 `this`，`#` 成员会触发 V8 品牌检查（`Receiver must be an instance of class anonymous`）；用 TypeScript `private`（R11，`test/remote-receiver.test.ts` 守护）。
- **Client chunk 各自独立打包**（`scripts/build.mjs`：每个入口一次 esbuild `bundle`，仅外置 React），所以同时被 shell 和懒加载 chunk 运行时引用的模块会存在两份、模块级状态互不相通。含顶层可变状态的模块只能属于一个 bundle：右键菜单注册表（`workbench/context-menu.ts`）归 workbench chunk，shell 通过 `client/shell-bindings.ts` 的 bridge 对象把 DSH `contextMenus` 服务、SQL fence 回传和已绑定的 locale（`installLocale`）**按引用**交给 chunk；`npm run check` 的 R6b 以 import 闭包检查这一点（`test/client-chunks.test.ts` 另在构建产物上断言）。

## 使用

### 连接与查询

1. 打开数据工作台，在连接页新建连接。表单完全由已安装驱动的 `ProductManifest.fields/secretSlots` 渲染；端口默认值、认证方式与产品字段不在 Client 中写死。
2. 新建 SQL 标签时它继承当前连接为**显式 `targetRef`**（`connectionId / namespace / expectedRevision`）。以后切换连接选择器不会改变它。连接被改名/改库/轮换凭据/卸载驱动后，标签保留文本并提示目标已变更，由用户显式重绑。选择器始终显示**活动编辑器**（详情页优先，其次 SQL 标签）的目标连接：恢复工作区、删除所选连接或关闭详情页后都会同步，不会出现"选择器显示未选择、标签却能执行"的错位。**`namespace` 作用于执行连接**：MySQL 以该库打开连接、PostgreSQL 连接后 `SET search_path`、Oracle `ALTER SESSION SET CURRENT_SCHEMA`，所以未限定的表名在该标签的执行、对象浏览和 Agent 绑定里都解析到同一处（AI 输入框的 `@连接名/命名空间` 走同一机制）。
3. 结果网格只消费规范 `ColumnMetadata` 与 `CellValue`；“继续获取”受 `result.continue` 能力与预算约束，过期/失效源显示关闭原因。
4. 工具栏入口按 `EffectiveCapabilities` 显示/禁用；未知或不可用能力不能靠 UI 绕过，Host 仍会拒绝。
5. `startRun` 接受 `stopOnError`（默认 `true`）：一条语句失败即停止，后续语句标 `skipped`；设为 `false` 则每条语句自己的失败（语法、约束等）被记录后继续执行剩余语句并逐条报告——取消、超时与会话级致命错误仍会终止整个 run。

### 事务

事务由 Host 持有并通过 `beginTransaction` 以 SQL tab 的 `owner` 绑定。同一事务租约是 FIFO 互斥队列；`commitTransaction` / `rollbackTransaction` 在 busy 时返回 `database/tx-busy`。取消、超时或断连导致状态不明时事务进入 `lost`，不会继续宣称仍可提交。事务内不保留交互式游标。`watchTransactions(afterSeq)` 以带 seq 的事件流推送每条受管事务的状态变化（settled / lost / idle-rolled-back / disposed），刷新或重开页面可从 `afterSeq` 重放对账。

### 历史与诊断

手动执行的 SQL 进入本机历史（默认开、设置里可关），按连接过滤、分页读取；可放回新标签、重跑、复制、`deleteHistory(id)` 删单条或 `clearHistory()` 清空；AI 工具运行不记历史。设置/诊断页读取 `diagnostics()`：运行时指标快照（会话 / 活跃与排队 run / 结果源 / 事务 / 任务队列 / zombie 会话 / 各计数器）、生效 Config 及其范围与来源、驱动目录与版本。

### 导出任务与产物

结果上方「导出」菜单创建 `TaskCenter` 的 export 任务，格式 `csv | jsonl | json | insert`（结果区四格式下拉齐全；`insert` 可填目标表名与 `rowsPerInsert` 1–1000 默认 100，非法值内联报错并禁用导出）：独立租约从头流式消费 SQL，先写临时文件，成功后原子改名并登记 `TaskArtifact`。CSV 带 UTF-8 BOM 并使用 CRLF 行尾（Excel 直接识别为 UTF-8）；`insert` 需填目标表名，按方言自己的字面量渲染，`rowsPerInsert` 1–1000（默认 100）。格式写入器在 `packages/data-center/src/host/runtime/export-writer.ts`。下载通过可取消的 `downloadArtifact` 流分块读取；过期/删除后返回 `database/artifact-expired` 或 `not-found`。任务不依赖页面是否仍打开。另有本地即时导出（不经任务）的 7 种格式：CSV（BOM + CRLF）/ JSON / Markdown / INSERT / HTML / XML / XLSX，作用于当前视图或全部已取回行（`client/workbench/exporters.ts`）。

### DBA 工具（`database-dba` 预设）

`dsh-data-center/tools` 只在该预设中挂载 `db_inspect`、`db_read`、`db_explain`、`db_execute`。会话的目标来自 Host 的 `SessionBinding`（primary 或只读 comparison），不由模型参数伪造授权；模型也不能用参数覆盖 Host 绑定的 namespace。四个工具各自声明 `required` 与参数白名单（`additionalProperties: false`）：`db_inspect` 读元数据（`kind: 'objects' | 'routines' | 'sessions'` 选择分区，可带 `object` 看结构/DDL）；`db_read` 只接受分类为 read 的语句，`maxRows`（1–500，默认 200）冻结进 manifest 并同时作为 run 与 fetch 预算，单元格超过 2048 字裁剪并标 `cellsClipped`；`db_explain` 恰一条语句，`analyze` 只对只读语句放行；`db_execute` 逐条过 AI 策略且拒绝事务控制；`db_read` / `db_execute` 都接受 `stopOnError`（默认 true，false 时逐条报告结果）。写工具只在 `tools/pre-execute` 冻结一次 `PreparedManifest`（完整 scope/generation、binding revision、policy revision、SQL 切片、`maxRows` 与摘要）；通过标准 DSH 审批的 `ask` 后，execute 体只消费同一调用标识的 manifest 一次。体内没有第二个 `approval.request`，也不复制 DSH `approval policy = never` 判断。目标、策略或 SQL 任何变化都返回 `approval-stale`。

## 配置

部署期 `Config` 暴露一个顶层 volatile `runtime` 对象；热字段在下一次操作边界生效（新建 run、下一批 fetch、下一次租约获取/任务步骤），不会追溯截断一个已经开始的驱动调用。主要默认值（完整范围/说明见方案 §13.1）：

| 项 | 默认 |
|---|---:|
| 连接超时 / 关闭超时 | 15 s / 3 s |
| 语句超时 / run 超时 | 60 s / 300 s |
| 取消确认宽限 | 5 s |
| 最大活动 runs / 排队 runs / 队列等待 | 8 / 16 / 10 s |
| 每连接会话 / 全局会话 | 4 / 32 |
| browse idle / 最多保留浏览连接 | 15 min / 4 条 |
| transaction idle | 5 min |
| 结果 TTL / 结果源 idle | 30 min / 5 min |
| 结果总预算 | 16,384 MiB（受部署上限） |
| catalog 列表缓存 TTL | 30 s |
| 任务并发 / 队列上限 / 队列等待 | 2 / 16 / 10 s |
| 任务日志字节 / 产物 TTL | 256 KiB / 24 h |
| 单产物 / 总产物容量 | 1 GiB / 5 GiB |
| run 事件日志条数 / TTL | 2,048 / 30 min |

用户偏好（结果批大小 `fetchSize`、单结果 `maxRows`、`maxMb` 等）在 workspace 域，可在请求中调低，Host 再按硬上限 clamp；设置页显示生效值、范围和来源（部署 Config 还是用户偏好）。AI 危险开关是实时 policy，不属于 Config。

## 从旧版切换（破坏性）

1. 停用/卸载旧 `dsh-data-center` bundle（以及旧 profile 中旧驱动残留行）。
2. 删除开发 profile 的旧 `dsh_data_center` 存储域；新版本只打开 `dsh_data_center_control`、`_workspace`、`_history`、`_tasks`。不要删其它插件的域。
3. 旧版本以 `DC_DB_*` 引用/记录存进 DSH credentials 的秘密不会随域删除消失。请用 DSH credentials 的列表/管理能力核对并**手动**清除已知的旧引用或旧记录；不要按模式批量删除其它 key。v2 不再读取它们。
4. 丢弃旧 v1 `dsh-data-center-connections-*.json`；用 v2 导出/导入重新建立连接。v1 import 会被明确拒绝，无转换分支。
5. 执行 `npm run stage`，把 `stage/dsh-data-center` 与四个 `stage/dsh-data-center-driver-*` 分别作为 bundle 安装，再确认 profile 中已加载核心与四个驱动。**本仓库的构建/测试/打包脚本不会自动改动当前 DSH profile 或删除用户数据。**

## 测试与限制

- `test/runtime-*.test.ts` 使用假驱动/内存存储验证：提前退流、取消确认宽限、超时、generation 失效、事务 FIFO 与 busy、结果续取/释放、表编辑 digest 重放、凭据轮换/中文连接名、导出任务/产物等。`test/runtime-contract.test.ts` 覆盖方案 §12.2 的其余场景：多语句游标与 held-for-result-feed 交接、配额/排队/取消 queued、容量等待者取消后不饿死、事件 ring 淘汰后的 resync、不可取消语句下的 shutdown、`close()` 挂起的 zombie 会话、断连销毁、拨号超时、事务按 generation 绑定与空闲回滚、导出取消不留半成品文件。
- `test/query-rules.test.ts` 钉住共用切分器与分类规则：字符串/注释/标识符内的 `;`、CTE 按体分类、Oracle 匿名块与例程体不被内部 `;` 切断、`q'[…]'` 与括号内分号、未闭合/全角 `；` fail-closed、风险正则只读词法骨架。`test/edit.test.ts` 覆盖乐观并发（`expected` 进 WHERE、零影响行 → `edit-conflict`）。`test/agent-tools.test.ts` 覆盖审批门端到端（manifest 只消费一次、`maxRows` 冻结、参数白名单）。`test/remote-receiver.test.ts` 守护 cordis Proxy `this` 下 Remote 控制器不得声明 `#` 私有成员。
- 四项恢复能力另有纯模型与 Host 测试：连接 pin 的去重/复用/idle/断开/配额，MySQL/OceanBase、PostgreSQL、Oracle 计划归一化，唯一键确认与 apply 重核，工具元数据有界投影和卡片降级。
- `test/runtime-longrun.test.ts` 是内存/并发/配额长跑回归：2,000 个唯一连接队列组与 300 个排队/取消/超时的调度器 churn、24 轮 × 12 并发 artifact 配额竞争、ResultStore 全局字节预算截断与 TTL/删除记账、20 连接 × 10 轮 = 200 个 run 的会话/游标/队列组归零、80 次 connect/disconnect 的 epoch 回收，以及终态导出任务在保留期后连同持久记录一起回收；同时钉住 WorkScheduler 空组清理、ConnectionSessions epoch 清理与 TaskCenter 终态回收三处修复。
- 四个 DriverPack 各自接入 SDK 的 `runContractSuite`（每个声明的能力必须有对应 facet 且 probe 为 supported/带 reason 的 unavailable，不可用能力调用必须返回带 `featureId` 的 `unsupported`，返回值逐项 zod 校验）并有自己的单元测试；SQLite 的测试直接用真实 `node:sqlite` 子进程验证执行、取消、游标、事务、catalog 与编辑 DDL。
- 真实服务器矩阵是**环境变量门控**的 `test/integration/*.integration.test.ts`：`DC_MYSQL_URL`（MySQL 8.x）、`DC_PG14_URL`（PostgreSQL 14，下限）、`DC_PG17_URL`（PostgreSQL 17）、`DC_ORACLE_URL`（Oracle Thin）、`DC_OB_URL`（OceanBase MySQL 模式）、`DC_OB_ORACLE_URL`（OceanBase Oracle 模式，形如 `oracle://USER%40TENANT%23CLUSTER@host:2883/service`）。未设置的变量对应的用例会**显式 skip**（集中在 `test/integration/driver-matrix.integration.test.ts`，skip 原因写明缺失的变量名）；因此默认 `npm test` 不依赖任何真实库。设了变量后每个目标会验证连接/probe、三批 `result.continue` 与耗尽后会话复用、目录对象/结构，以及 probe 声明可用的 estimated plan / routines / search / server sessions，并分别验证事务提交与回滚；PostgreSQL 走 `pg-cursor` 命名 portal，其余驱动按各自声明的 cursor/offset 模式验证。没有变量时，四个驱动的单元测试用 mock/纯算法覆盖 manifest、SQL、类型与错误分类（`test/drivers/*.test.ts`），SQLite 的测试始终用真实 `node:sqlite` 子进程。
- 浏览器 E2E 是独立的 `npm run test:e2e:browser`（先构建；不计入默认 `npm test`）：不引入 Playwright/Puppeteer，由 `test/e2e/browser-e2e.ts` 用 Node 内置 WebSocket 直连本机无头 Chrome/Edge（自动探测，`DC_E2E_BROWSER` 可覆盖；都没有时显式 skip），按 DSH 的真实路由形态服务 revisioned combo `lib/client.js` 与 `/plugins/dsh-data-center/client.*.js` 包内 chunk，由 `test/e2e/browser-harness.tsx` 提供最小 DSH ModuleLoader / Cordis / Remote 壳。它验证 scoped `require.async("./client.<name>.js")` 只请求 DSH 包内 chunk 路由、`i18n-en` / `workbench` / `editor` 按需加载（`exporters` 不提前加载）、真实 Workbench 与 CodeMirror 在浏览器中渲染，以及 `watchControl` 的失效刷新、`events-resync-required` 后 resync 并以 `minSeq - 1` 续传。
- 已明确不在 v2：通用连接池、第三方不受信 DriverPack、DSH `ctx.jobs` 式持久重放、自动兼容旧 profile 数据或旧 import。数据编辑仅对驱动给出稳定 row identity 且列可编辑的对象开放；未知/opaque 类型只读。
