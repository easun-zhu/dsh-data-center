> **历史记录** · 原文件 `docs/dsh-data-center-vNext改造实施计划.md`（dsh-data-center vNext 优化改造实施计划）· 首次提交 2026-12-22 · 状态：已实施（步骤 A–H 全部完成）；其中若干机制后被 v3 重塑（Driver SDK v2 → v3、事务状态、结果源分组）
> 本文冻结，不再更新；当前契约见 [受管运行时与会话](../architecture/runtime-and-sessions.md)。索引：[设计记录](README.md) · [验证记录](../verification/README.md)。

# dsh-data-center vNext 优化改造实施计划

> 状态：A–H 已完成（本机自动门禁、Chromium E2E 与 MySQL 8.4 / PostgreSQL 14、17 / Oracle 26ai Free / OceanBase CE MySQL 扩展真库矩阵通过；仅 OceanBase Oracle 模式待商业企业版租户复核）
>
> 基线：`refactor/v2-architecture @ 68984a3`
>
> 约束：项目仍处于开发期。不保留旧数据、旧 RPC、旧 store、旧 Driver API 或双执行路径；每个新机制落地时同步删除它替代的旧机制。

## 1. 目标与不变量

这次改造不是继续给 `ConnectionManager`、`TaskCenter` 和各应用服务补分支，而是把已经分散的运行时职责收回三个唯一入口：

1. `WorkScheduler + CapacityLedger` 是等待、占用、取消和公平调度的唯一入口。
2. `SessionRuntime` 是打开、使用、结算和销毁物理会话的唯一入口；应用层不再取得 DriverSession 或 facet。
3. 领域命令通过带 `expectedRevision` 的聚合、UnitOfWork 和 outbox 修改控制面；query/run、事务、任务和产物都携带不可伪造的调用者与目标身份。

安全红线先于结构迁移：凭据不能进入公开标识，目标变化不能继承旧凭据，模型不能扩大绑定范围，审批/编辑只能原子消费一次，超时必须到达驱动调用和清理路径。

## 2. 实施顺序

每一步都必须同时满足：旧路径已删除、回归测试覆盖失败模式、类型检查/构建/架构门禁通过；不能先引入一个未接入生产的抽象再等待以后迁移。

### 步骤 A：身份与秘密边界（已完成）

- 公开 `generationId` 改为随机不透明 ID；内部目标键只用于等值判断，不向 Client、Agent、任务视图或日志暴露。
- 删除生产路径的无盐秘密摘要；凭据版本只进入 Host 内部的目标版本。
- 连接选项变化、产品变化或命名空间对应的 endpoint identity 变化时，不继承旧凭据。
- 连接文件升级为新格式：只声明 slot，不携带 record binding 或 env 引用；overwrite 仅在 endpoint 相同且 slot 仍被声明时保留宿主内已有绑定。
- 保存/导入失败后的孤儿凭据可追踪并由回收路径删除。

验收：固定密码无法从任何 RPC 字段离线复算；同 ID 改 host 后旧密码不可解析；导入文件中的环境变量名永远不会成为新绑定。

### 步骤 B：单次授权与并发所有权（已完成）

- preview/approval 改为同步 CAS `prepared → claimed`，先 claim 再执行任何 `await`；失败只进入确定的终态，不留下可重放状态。
- 同一 owner 的并发 `begin` 按完整目标区分；不同目标必须立即报冲突，不能复用先到者的事务。
- Run、Result、Transaction、Task、Artifact 的所有查询、续取、取消、删除、下载都在应用/运行时层校验 owner 与 scope，不只依赖 Remote 路由。
- `InvocationContext` 由 Host Gateway 构造并向下传递，Agent 工具只能收窄绑定 namespace。

验收：并发 apply 至多执行一次；不同 namespace 的并发 begin 不会串线；换 owner 后所有读取/操作入口均被拒绝；`db_inspect` 不接受模型提供的 namespace。

### 步骤 C：统一运行时底座（已完成）

- 注入 `RuntimeEnvironment`：clock、timer scheduler、id source、random source、logger；生产与测试不再各自创建计时器。
- 用一个 `CapacityLedger + WorkScheduler` 取代 `ConnectionManager` 内部的等待队列、TaskCenter 队列和 Supervisor 的取消/公平性逻辑。
- 建立 `SessionRuntime` 的完整用例端口：execute、stream/fetch/cursor.close、probe、catalog、edit、transaction、cancel/close。facet 不再离开运行时。
- 所有驱动调用由运行时施加取消宽限、deadline、超时强杀、broken 状态和 bounded close；回滚和 cursor.close 也属于驱动调用。
- `ConnectionManager` 拆为 `TargetRegistry`、`SessionRuntime` 和 `GenerationReaper`；删除原类及所有直接 facet 访问。

验收：忽略 signal 的 execute/commit/rollback/cursor.close 都会在 deadline 后释放租约；交互查询与后台导出按策略公平调度；运行时之外不存在 DriverSession/facet 调用。

generation 与目标身份的退休、排队取消、fence、drain barrier 已独立到 `GenerationReaper`；Query 的事务目标校验、运行生命周期、结果所有权、source/store 联动释放和统计已统一到 `QueryRuntimePort`。`RuntimeKernel` 及其运行时组件不再保留旧的 `connections` 属性命名。

### 步骤 D：控制面与事件终态（已完成）

- Connection、Policy、BindingSet、Workspace 改为 revisioned aggregate；仓储写操作全部 CAS。
- UnitOfWork 同事务提交聚合变更和 outbox；catalog 失效、凭据 GC、审计、UI 失效由有序的 `TerminalProcessor` 消费。
- 删除 fire-and-forget terminal hook 和各模块独立的 event journal/watcher，改用带 seq、TTL、字节上限和 resync 的通用 `EventJournal<T>`。
- 删除连接由领域操作级联清理 binding；catalog 只在 Host 失效事件或显式 refresh 时重取。

实现落点：storage-domain 只提供单键原子写，因此 control/workspace 域各使用一条版本化状态记录；聚合突变、CAS 检查与 outbox 记录在同一次 `update/put` 中提交。Connection 改为 `revision + expectedRevision`，Policy/BindingSet/Workspace 仓储全部做 CAS；删除连接在同一领域事务中级联移除所属 session binding。Run/Task 终态、credential 变化和事务提交后的 catalog 失效只写持久化 outbox，由单实例 `TerminalProcessor` 按源内顺序消费、失败退避重试并写入可重放的 UI invalidation journal。Run/Task/Transaction 的有界日志统一到 `EventJournal<T>`。

验收：两个相同 revision 的并发写仅一个成功；进程在提交聚合后、处理 outbox 前崩溃，重启仍能完成副作用；事件淘汰后客户端得到确定 resync，不丢终态。

### 步骤 E：Driver SDK v2 与 FeatureModule（已完成）

- [x] Driver API 直接升到 v2：manifest/schema/目录视图只接受 apiVersion 2，第一方驱动与测试夹具全部升级，不保留 v1 分支或兼容读取。
- [x] DriverSession 改为显式 `facets` map（`continuation` / `transaction` / `catalog` / `planner` / `sessions` / `edit`）；运行时与契约套件只经该 map 取 facet，session 上不再有可选 facet 属性。
- [x] SQL 词法/切分引擎下沉到 `@dsh-data-center/driver-sdk/sql`，由驱动 manifest 的 `SqlAuthoringProfile` 事实驱动，Host 与 Client 共用同一实现；分类、风险、只读门禁与 AI 策略仍只在 Core。
- [x] SDK 打出 JS、`.d.ts`、source map 和真实包元数据；exports 的 `types` 只指向 `lib/*.d.ts`，删除仓库源码 type 入口和 data-center 的 paths 映射。
- [x] 新增 tarball 契约测试：`npm pack` → 空目录安装 → 断言只含构建产物 → strict `tsc` 编译第三方消费者 → 注册 DriverPack、跑契约套件、最小 probe/execute 与 SQL 切分。
- [x] FeatureModule 完整纵向切片：每个切片拥有自己的 `shared/schemas/<slice>.ts`（query / result / transaction / catalog / planner / sessions / edit，由 `shared/schemas.ts` barrel 公开）并挂到 `FeatureModule.schema`；Host 侧按切片声明 feature 定义、required、所属 facet 与各自拥有的 RPC 路由，由组合根注入 `FeatureRegistry`；Host handler 保持一域一服务（sessions 从 `CatalogService` 独立为 `SessionAdminService`），路由审计声明与权限门禁集中在路由表与 `CapabilityService`；Client store / view 全部通过 `shared/features.ts` 的 `FEATURE_SLICES` 与 `CoreFeatureId` 类型化门禁引用能力，R15 架构门禁禁止裸 feature id；`resultViewRegistry` 从模块级单例改为 Workbench 实例级注入；`test/feature-modules.test.ts` 校验共享目录、切片定义、 schema、SDK 契约路径与 RPC 路由所有权一致及注册表注入隔离。

验收：核心不依赖具体驱动；第三方只安装发布 tarball 即可实现并注册驱动；新增功能不修改巨型 service/store/union。

### 步骤 F：产物与客户端彻底迁移（已完成）

- [x] `ArtifactStore` 独立于任务执行，负责 tmp/final、原子配额预留、TTL、启动恢复、引用计数删除和下载句柄生命周期；TaskCenter 只保留任务视图与所有权校验，Kernel 注入独立 `ArtifactStore`。
- [x] Client 通过 `FileSink` 边收边写；没有流式落盘能力时在开始前拒绝大产物（> 64 MiB），不再把全部 chunk 合并进内存；流式环境经 File System Access API 直接写文件。
- [x] Views 只展示和派发命令；Commands 是一个流程的唯一写入者，并协调跨 store 更新。删除组件直连 RPC：新增 `client/commands/`（connections / table-edit / catalog / bindings / history）由 `createWorkbenchStores` 组合注入 `WorkbenchContext.commands`；ManifestForm / ConnectionSidebar / TableDataEditor / ConnectionDetail / AiPanel / HistoryPanel / TasksPanel / ObjectSearchBox 全部改为派发命令（TaskStore 新增 `getTask`）；R16 架构门禁禁止 Workbench 视图直连生成 API。
- [x] Host revision 推动控制面 watch，取消常驻轮询：新增 `watchControl(afterSeq, signal)` 流（复用 TerminalProcessor 失效日志，事件带 seq/kind/id/revision，淘汰位置返回 `events-resync-required + minSeq`）；修复聚合事务提交后未唤醒 TerminalProcessor 的问题（StateUnitOfWork 提交通知 → DurableOutbox 监听 → processor 立即 drain）；Client 新增单一 control watch 循环，负责游标续传、resync 后刷新快照、断流重连；连接/凭据/目录/任务事件按类合并刷新；删除连接会话 10 s 轮询与任务浮层 1 s 轮询（诊断仅在设置页可见时按需轮询，保留）。
- [x] 按 shell、workbench、editor/CodeMirror、英文词典和大导出器拆包并分别设置硬预算：主入口 `lib/client.js` 与按需块 `lib/client.{workbench,editor,i18n-en,exporters}.js` 都注册为 DSH ModuleLoader 模块；`client/chunk-loader.ts` 仅通过主工厂提供的 scoped `require.async("./client.<name>.js")` 请求包内 chunk，URL、revision、缓存、并发去重与 HMR 均由 DSH 模块系统负责；shell 首次打开工作台加载 workbench 块，首个 SQL 标签加载 editor/CodeMirror 块，`apply` 前加载英文词典块，首次本地导出加载 exporters/fflate 块；`check-manifest` 分别校验 DSH chunk 注册契约与硬预算。

验收：并发产物不能超卖配额；崩溃遗留 tmp 可恢复；1 GiB 下载不随体积增加堆内存；核心入口和按需入口分别低于预算。

### 步骤 G：数据能力、工程门禁与交付

- 恢复并真实验证各驱动原有能力：SQLite planner、Oracle/OceanBase 计划路径、PostgreSQL 服务端游标；OceanBase 两种模式补齐真租户矩阵。
- RuntimeEnvironment 下补齐故障矩阵：挂起、忽略 signal、非法 schema、裸错、commit/rollback/close/cursor.close 挂起。状态机测试使用虚拟时间。
- CI 覆盖 tarball SDK、六类真库、浏览器 E2E、内存/并发/配额测试；架构门禁增加 Application 不引用运行时 Manager、facet 不越过 SessionRuntime、Feature 三侧贡献完整等规则。
- 全链透传结构化 traceId；删除过时架构文档、遗留导出、死代码和“暂时兼容”分支，只保留当前规范与历史验证记录。

验收：`verify`、真库矩阵、浏览器 E2E 和故障矩阵全部通过；旧执行路径搜索为零；支持矩阵中的能力由真库结果而非声明填充。

## 3. 当前批次完成记录

后续每完成一步只在此记录已落地并验证的事实，不用“设计完成”代替实现完成。

| 步骤 | 状态 | 已落地 | 验证 |
|---|---|---|---|
| A 身份与秘密边界 | 已完成 | 随机公开 generationId；进程内 keyed target index；连接失效即退休 ID；keyed 内部秘密指纹；保存/导入跨 endpoint 清旧凭据；导出升级为 v3，只声明 slot | 287 测试中 281 通过、6 真库跳过；verify 全通过；新增秘密指纹、改 host、显式 record 占位、v3 导入回归 |
| B 单次授权与并发所有权 | 已完成 | edit claim 在首个 await 前同步完成；事务 opening 按完整 generation 判等；Gateway actor 下沉到 run/result/transaction/task/artifact/edit；TransactionBegin 不再接受客户端 owner；db_inspect 删除并忽略模型 namespace | 并发 apply 仅一条 UPDATE；同 owner 双 namespace begin 明确冲突；跨 owner 的查询、续取、取消、事务、任务、产物与编辑均 permission-denied；全套通过 |
| C 统一运行时底座 | 已完成 | `RuntimeEnvironment` 统一注入 clock/id/random/timer/logger/capacity；唯一 `CapacityLedger + WorkScheduler` 同时调度交互运行、导出任务和多池物理会话，旧 Supervisor/TaskCenter 队列及 SessionRuntime waiter 全删；导出一次原子预留 task+run 池；`ConnectionManager` 拆为 `SessionRuntime + GenerationReaper`，应用只依赖 `SessionRuntimePort`，每次调用仅获受控 `SessionOperations`，原始 DriverSession/facet 不再越界；rollback/commit/cursor.close 均受硬 deadline；Query 与 Agent 查询路径统一经 `QueryRuntimePort`，`RuntimeKernel` 改用 `sessionRuntime`；新增 R12/R13 架构门禁 | 293 测试中 287 通过、6 真库跳过；verify 全通过；新增共享容量原子性、queueMax=0、round-robin 防饥饿、task 与 interactive 竞争同 run 池、注入时钟/ID、打开中被失效的 generation drain、Query 运行时边界回归；client bundle 895,200 B（超预警线、仍低于 900 KiB 硬线） |
| D 控制面与事件终态 | 已完成 | control/workspace 域升级为单记录原子状态；Connection/Policy/BindingSet/Workspace 全部 revision + CAS；聚合与 outbox 同一次原子写；删除连接原子级联清理 binding；Connection/Policy 写 RPC 透传 `expectedRevision`；新增 `StateUnitOfWork`、`DurableOutbox`、有序重试 `TerminalProcessor` 与 UI invalidation journal；Run/Task/Transaction 全部改用通用 `EventJournal<T>`；删除 `onChanged`/`onTerminal` fire-and-forget hook，终态历史使用幂等 run key；新增 R14 架构门禁 | 301 测试中 295 通过、6 真库跳过；verify 全通过；新增 Connection/Policy/BindingSet/Workspace 并发 CAS、失败凭据编辑不得覆盖胜者、连接删除级联 binding、聚合+outbox 原子重启恢复、失败头阻塞保序与重试、EventJournal 边界/waiter 回归；client bundle 895,378 B（超预警线、低于 900 KiB 硬线） |
| E Driver SDK v2 与 FeatureModule | 已完成 | API v2（manifest/视图/四驱动/夹具）；`DriverSession.facets` 显式 facet map；SQL 词法/切分引擎迁至 SDK `./sql`（Core 只留分类与策略）；SDK 产出 JS + `.d.ts` + map，exports types 指向 `lib/`，移除源码 type 入口与 data-center paths；SDK 包元数据与信任模型 README（DriverPack 是可信进程内代码，非沙箱）；`test/sdk-package.test.ts` 完成 tarball 空目录安装/注册/类型检查/最小调用；`shared/schemas.ts` 拆为 `shared/schemas/{base,query,result,transaction,catalog,planner,edit,sessions,tasks,workspace,durable}.ts` + barrel，各切片 schema 挂到 `FeatureModule.schema`；Host `features/` 按切片拆出 query/result/transaction/catalog/planner/sessions/edit 模块并由组合根注入 `FeatureRegistry`（`requiredIds` 取代目录硬编码），每个切片声明所拥有的 RPC 路由；sessions 从 `CatalogService` 独立为 `SessionAdminService`；新增 `shared/features.ts` 为 feature id 唯一目录，Host 门禁与 Client 视图全部引用 `FEATURE_SLICES` 常量，`assertSupported`/`isSupported` 参数收窄为 `CoreFeatureId`；新增 R15 门禁禁止裸 feature id 字面量；删除 `resultViewRegistry` 模块级单例改为 Workbench 实例注入；`test/feature-modules.test.ts` 校验共享目录、切片定义、切片 schema、SDK 契约路径与 RPC 路由所有权一致及注册表注入隔离 | 305 测试中 299 通过、6 真库跳过；verify 全通过；tarball 测试通过（含严格 tsc 与契约套件）；client bundle 895,865 B（超预警线、低于 900 KiB 硬线） |
| F 产物与客户端彻底迁移 | 已完成 | F1 独立 `ArtifactStore`：tmp→final 原子发布、写入前同步字节预留（committed + reserved 不超总配额）、abort 释放预留并删除 tmp、启动恢复清理 `*.tmp`/无主文件并剔除缺失/过期/损坏产物、TTL 过期清理、下载句柄引用计数（删除立即拒绝新下载、最后一个句柄关闭后 unlink）；TaskCenter 改为经 ArtifactStore 写入/下载/删除/恢复，Kernel 注入 `artifacts`。F2 Client `FileSink`：流式 sink 逐 chunk 落盘（File System Access API）；无流式能力且产物超过 64 MiB 时在下载 RPC 开始前拒绝；字节数不一致或异常时 abort sink；Workbench 默认注入浏览器 FileSink 工厂。F3 Commands 层：`client/commands/` 提供 connections（save/test/remove/export/import，含 reload/select/notify 跨 store 协调）、table-edit（loadRows 运行+取消+结果释放、previewBatch、apply）、catalog（DDL/例程/搜索/服务器会话）、bindings、history；由 `createWorkbenchStores` 组合注入 `WorkbenchContext.commands`；ManifestForm / ConnectionSidebar / TableDataEditor / ConnectionDetail / AiPanel / HistoryPanel / TasksPanel / ObjectSearchBox 不再直连生成 API（TaskStore 新增 `getTask`）；新增 R16 门禁。F4 Host revision watch：`api.watchControl(afterSeq, signal)` 流与 `controlInvalidationEventSchema`；`TerminalProcessor.watch` 基于 EventJournal 支持续传与 `events-resync-required + minSeq`；修复 StateUnitOfWork 提交后未唤醒 DurableOutbox/TerminalProcessor 的链路（UoW.subscribe → 立即 drain）；Client `createControlWatch` 单循环负责游标/resync/重连，`workbenchStores` 按 connection/credential/catalog/task 事件合并刷新连接/会话/目录/任务；删除会话 10 s 轮询与任务 1 s 轮询。F5 客户端拆包：`client/chunk-loader.ts`+`useChunk` 相对主脚本 URL 注入 `lib/client-chunks/{workbench,editor,i18n-en,exporters}.js`（复用 `require`、去重缓存、保留 query 串、失败可重试）；shell 首次打开工作台加载 workbench 块，首个 SQL 标签加载 editor/CodeMirror 块，`apply` 前加载英文词典块，首次本地导出加载 exporters/fflate 块；`check-manifest` 对主入口与每个块分别校验加载器契约与硬预算 | 328 测试中 322 通过、6 真库跳过；verify 全通过；`test/control-watch.test.ts` 覆盖 Host 事件流与中止结束、淘汰后 minSeq 恢复、Client 断流重连与 resync 续传；`test/client-chunks.test.ts` 覆盖相对 URL/query 透传、缓存与并发去重、脚本注入 require、构建产物工厂注册；F5 预算：shell 92,426 B（hard 128 KiB）/ workbench 287,123 B（hard 340 KiB）/ editor 468,811 B（hard 512 KiB）/ i18n-en 76,208 B（hard 96 KiB）/ exporters 20,622 B（hard 32 KiB） |
| G 数据能力、工程门禁与交付 | 已完成（外部真库只剩 OceanBase Oracle 商业企业版租户） | 已完成 G1 终态发布可等待可恢复、G2 运行时驱动输出边界与虚拟时间故障矩阵、G3 Application → Runtime 端口化与 R17/R18/R19 架构门禁、G4 结构化 traceId 全链透传、G5 SQLite planner（真实 SQLite 引擎验证）、G6 死代码与过时文档清理（`noUnusedLocals` 门禁）、G7 Oracle / OceanBase-Oracle 统一估计计划路径（OB-Oracle 按 Oracle 模式启用）、G8 PostgreSQL 服务端游标续取（`pg-cursor` 命名 portal，替换 `LIMIT/OFFSET` 重查）、G9 浏览器 E2E（真实无头 Chromium + 生产构建产物 + 最小 DSH ModuleLoader/Cordis/Remote 壳）、G10 内存/并发/配额长测（修复 WorkScheduler 空队列组、ConnectionSessions epoch、TaskCenter 终态任务三处无界增长）；公开社区版可运行的真库矩阵已全部复核，仅剩需商业企业版租户的 OceanBase Oracle 模式。明细见文末「步骤 G 分批进展」 | 361 测试中 355 通过、6 真库跳过；verify 全通过；`test:e2e:browser` 1/1 通过；G1 `terminal-publication` 4/4、G2 `runtime-fault-matrix` 13/13、G3 `check-architecture` R17/R18/R19 通过、G4 `trace-propagation` 4/4、G5 `drivers/sqlite` 12/12、G6 `tsc --noUnusedLocals` 通过、G7 `drivers/oracle` 23/23、G8 `postgres-session` 15/15 + `postgres-driver` 16/16、G9 `test:e2e:browser` 1/1、G10 `runtime-longrun` 6/6 |

> **历史批次说明**：上表 F/G 行保留各提交当时的测试数与体积。F5/G9 明细中的自制 `client-chunks` / `currentScript` URL 推导已经被 G11 完整删除并由 DSH 原生包内 chunk（`lib/client.{workbench,editor,i18n-en,exporters}.js` + scoped `require.async`）取代；现行实现与验证以 G11 和步骤 H 为准，不再存在旧加载路径。

### 步骤 G 分批进展（明细）

**G1 终态发布可等待可恢复（补步骤 D 缺口）**

- `TerminalSink.publishRunTerminal / publishTaskTerminal / publishCredentialChanged` 由 fire-and-forget 改为返回 Promise，仅在 outbox 记录持久化后 resolve。
- `TerminalProcessor` 对瞬态存储失败在注入的 `RuntimeEnvironment.scheduler` 上指数退避重试（首 50ms、上限 5s），对 `ZodError` 立即失败不再空转；`shutdown()` 在 `publicationPolicy.shutdownBudgetMs`（Kernel 取 cancelGrace + 2×closeTimeout）内有界收敛，放弃时以 `database/shutdown` 拒绝未落盘终态。
- `ExecutionSupervisor.waitForTerminal` 只在终态 outbox 落盘后解除（`run.resolveTerminal` 移到发布成功回调，放弃时 `rejectTerminal`），关停阶段等待未完成的终态发布并记 `db.shutdown.run-terminals-timeout`。
- `TaskCenter.#complete` await 终态发布、关停等待 `finishPromise`、重启恢复的 `interrupted` 任务补发 `task.terminal` outbox；Kernel 凭据更新在同一可重试链路上发布。
- `test/helpers/memory-storage.ts` 新增 `setWriteHook` 写故障注入（写前抛错不产生任何状态变更）；新增 `test/terminal-publication.test.ts` 4 例。
- 验证：332 测试中 326 通过、6 真库跳过；verify 全通过。

**G2 运行时驱动输出边界与虚拟时间故障矩阵**

- 新增 `host/runtime/driver-output.ts`（R12 白名单内的 SessionRuntime 私有适配件）：`execute`/`continuation.fetch` 热路径按 SDK wire 契约就地结构校验（不克隆大结果：columns 经 `columnMetadataSchema`，cells/hasMore/continuation/行宽逐项校验），`probe`/catalog/planner/sessions/edit/`transaction.inTransaction` 冷路径经 SDK zod schema `scan` 规范化。
- 任何违规统一抛 `database/driver` + `details.kind='protocol'`，`SessionRuntime` 将产生违规的租约标记 broken 并在释放时销毁、不再复用；`classifyError` 防御化（classifier 抛错或返回畸形 DriverError 时降级 `unknown` 并记 `db.driver.classify-failed/classify-invalid`）。
- 修复 `#openLease` 先 `retireIfIdle` 后判断 generation 状态导致普通连接失败被误报 `database/target-stale` 的缺陷；`probeDefinition` 的驱动中止信号改由注入 scheduler 定时（不再用真实 `AbortSignal.timeout`）。
- `deadline.ts` 导出 `RuntimeScheduler` 接口（`DeadlineScheduler` 实现）；新增 `test/helpers/virtual-time.ts`（VirtualClock/VirtualScheduler/createVirtualEnvironment：按虚拟时间顺序触发、支持取消/interval/race、每次回调后 flush 微任务）；FakeDriver 增加非法 outcome/chunk/probe/catalog/plan、probe 挂起、connect 错误、classifier 抛错/畸形旋钮。
- 新增 `test/runtime-fault-matrix.test.ts` 13 例：非法 outcome/chunk/probe/catalog/plan 均 protocol 失败并销毁租约、裸错成为 DomainError、普通连接失败保持 classified kind 而非 target-stale、classifier 异常降级 unknown、虚拟时间下精确到毫秒的 execute 超时（statementTimeout+cancelGrace+2×closeTimeout=140ms）、`use` 超时 250ms、probe 超时 120ms、connect 超时 300ms、close 挂起在 closeTimeoutMs=40ms 被放弃成 zombie 且释放容量、shutdown 重试 zombie 有界。
- 验证：345 测试中 339 通过、6 真库跳过；verify 全通过；`runtime-fault-matrix` 13/13。

**G3 Application → Runtime 端口化与架构门禁 R17/R18/R19**

- 新增端口 `host/runtime/transaction-runtime-port.ts`、`task-runtime-port.ts`（`ExportPlan` 移入该端口）、`browse-session-port.ts`；`TransactionManager implements TransactionRuntimePort`、`TaskCenter implements TaskRuntimePort`、`ConnectionSessions implements BrowseSessionPort`。
- `application/transactions.ts`、`tasks.ts`、`catalog.ts`、`sessions.ts` 改依赖端口类型；`application/edit.ts` 去掉对 `ExecutionSupervisor`/`TransactionManager` 的具体依赖，改注入 `QueryRuntimePort`（`startRun` + 带 owner 校验的 `waitForTerminal`）与 `TransactionRuntimePort`；`QueryRuntimeStatement` 增加可选 `params` 以承载参数化编辑语句；组合根 `kernel.ts` 注入 `runtime: this.queryRuntime`。应用层不再出现任何运行时管理器类型。
- `scripts/check-architecture.mjs` 新增：
  - **R17** `host/application/**` 与 `agent-tools.ts` 禁止出现运行时管理器标识符（`SessionRuntime/ConnectionSessions/ExecutionSupervisor/ResultStore/ResultSourceManager/TransactionManager/TaskCenter/WorkScheduler/GenerationReaper/ArtifactStore/LeaseTable`），且 `../runtime/*` 导入只允许端口与纯契约模块（`*-runtime-port.ts`、`browse-session-port.ts`、`lease-table.ts`、`environment.ts`、`session-operations.ts`）。
  - **R18** 除 SessionRuntime 私有适配文件外禁止 `.facets` 访问与 `sessionOperations(` 调用，价值层面的绕过同样关闭。
  - **R19** 每个 feature slice 必须同时具备：Host `FeatureModule`（`slice` 字段匹配）、在 `FEATURE_MODULES` 中被导入、拥有并挂载 `shared/schemas/<slice>.ts`、每个 feature id 以 `FEATURE_SLICES.<slice>.<key>` 出现；非 `required: true` 的 feature 必须被 Client 代码引用为门禁/消费者。
- 验证：345 测试中 339 通过、6 真库跳过；verify 全通过；`check-architecture` R17/R18/R19 通过。

**G4 结构化 traceId 全链透传**

- 新增 `host/observability/trace.ts`：`newTraceId()`（`tr_<uuid>`，不派生自连接或凭据）、`isTraceId`、`currentTraceId`、`runWithTraceId`（`AsyncLocalStorage` 请求作用域）、`traceAwareLogger`（追踪作用域内的日志行追加结构化 `trace=<id>` token，后台无作用域日志保持原样）、`traceIdOf`。
- Remote 网关 `host/remote/base.ts`：每个 unary/stream RPC 生成独立 traceId；handler、校验、审计全部在该作用域内运行；stream 的每个 `next/return/throw` 步骤显式绑定同一 trace（异步生成器按调用者上下文恢复，不能只在创建时绑定）；`AuditRecord.traceId` 记录同一 id；`DomainError` 与意外错误经 `toRemoteError(error, traceId)` 把 `details.traceId` 返回给 Client（保留原 details 字段）。Client `toUiError` 提取 `traceId` 到 `UiError`。
- Agent 四个工具的 `execute` 各自在 `runWithTraceId(newTraceId(), …)` 中运行，工具内 run/audit/log 可关联。
- 领域模型新增必填 `traceId` 并进入 zod schema：`RunEventBase`/`RunSnapshot`、`TaskView`/全部 `TaskEvent`、`TransactionView`/`TransactionEvent`、`HistoryRecord`；`ControlInvalidationEvent.traceId` 可选并在 outbox 处理时从 run/task 终态或当前作用域带入。`ExecutionSupervisor` 由 `plan.traceId ?? currentTraceId() ?? newTraceId()` 捕获并在所有事件/快照/终态 journal 上盖章；`TaskCenter` 在 `TaskView` 与全部事件上盖章，导出 run 继承任务 trace；`TransactionManager` 在 view/事件上盖章；`QueryService.recordTerminal` 写 `HistoryRecord.traceId`；Kernel 的 `runTerminal`/`taskTerminal` outbox handler 用 `runWithTraceId(snapshot.traceId, …)` 恢复作用域，`#auditRun`/`#auditTask` 写入 traceId，Kernel logger 统一包一层 `traceAwareLogger`。
- 新增 `test/trace-propagation.test.ts` 4 例：trace token 校验与日志装饰/作用域不泄漏；unary RPC 每次新 trace → handler/audit/错误 details 同一 id；stream RPC 全部迭代步骤与失败保持同一 trace；真实 Kernel 下 run/task/transaction 的 view、全部事件、控制失效日志、历史与审计均携带同一 trace。
- 验证：349 测试中 343 通过、6 真库跳过；verify 全通过（shell 92,625 B < 128 KiB 硬线）；`trace-propagation` 4/4。

**G5 SQLite planner 恢复（真实 SQLite 引擎验证）**

- 新增 `packages/driver-sqlite/src/planner.ts`：`createSqlitePlannerFacet` 以 `EXPLAIN QUERY PLAN <sql>` 取回 `id/parent/notused/detail` 行；`normalizeSqlitePlan` 按 `parent` 计算深度并用 SDK `planNormalizer` 生成 `PlanTree`（节点 operation 保留 SQLite 原文 detail，`SCAN/SEARCH <table>` 提取 table、`USING [COVERING] INDEX <idx>`/`USING INTEGER PRIMARY KEY` 提取 index），`text` 为 detail 行拼接，`raw` 为原始计划行；`analyze: true` 以 `unsupportedFeature('planner.analyze')` 拒绝；signal 已中止时以 cancelled 拒绝；畸形计划行（非数组/非数值 id/parent）按 protocol 错误拒绝。
- `SqliteSession` 新增显式 `facets.planner`，`probe()` 实际执行一次 `EXPLAIN QUERY PLAN SELECT 1` 校验（失败则 `planner.estimated` 报 `unavailable(probe-failed)`）；`featureDeclarations` 新增 `planner.estimated`（`planner.analyze` 仍不声明）。
- 更新 `test/drivers/sqlite.test.ts`：manifest/probe/contract suite 断言改为 planner facet 存在且 `planner.estimated` 被 contract suite 实际 exercise（新增 explain 样例）；新增 planner 专项用例，在真实 SQLite 文件上验证 `SEARCH people USING COVERING INDEX idx_people_name` 的文本/树/表/索引提取、`IN (子查询)` 多节点且子查询节点 depth>0、`ANALYZE` 返回 unsupported(featureId=planner.analyze)、aborted signal 返回 cancelled、坏 SQL 返回 not-found；同步 `docs/数据库管理插件-支持矩阵-v2.md` SQLite `planner.estimated` 一格。
- 验证：350 测试中 344 通过、6 真库跳过；verify 全通过；`test/drivers/sqlite.test.ts` 12/12。

**G6 死代码与过时文档清理**

- `tsconfig.json` 启用 `noUnusedLocals: true` 作为永久门禁；清理全仓 34 处未使用导入/局部变量，其中包含真实死代码：`ConnectionService` 未使用的 `#config` 字段及构造参数（Kernel 调用同步更新）、`resolveSecrets` 中只写不读的 `source` 变量、`shared/schemas/base.ts` 未使用的 `id/nonEmpty` 辅助；其余为 Client/Host/驱动/SDK/测试中的无效类型与值导入。
- 删除过时 v1/v0.2 架构与设计文档（保留现行规范 `架构改造方案` / `vNext 改造实施计划` / `支持矩阵-v2` / `v2-四项能力恢复设计` / `DETAIL` 与历史验证记录 `M0–M4` / `S0` / `v0.3复核` / `开工前修正验收`）：`数据库管理插件-总体设计.md`、`数据库管理插件-架构评审-v0.3.md`、`数据库管理插件-问题分析.md`、`数据库管理插件-支持矩阵.md`、`数据库管理插件-DBeaver对照.md`、`数据库管理插件-M4设计.md`、`数据库工作台草图.drawio`。
- 同步清理过时描述：`README.md` 架构图与运行时（`SessionRuntime`/`RuntimeScheduler`/Driver SDK v2 显式 facets/导出 v3/终态 outbox/拆包预算/traceId）；`v2-四项能力恢复设计.md` 的 SQLite planner、Client `watchControl` 无轮询刷新与 `ConnectionSessions` 命名；`支持矩阵-v2` 头部去除已删除文档链接。
- 验证：350 测试中 344 通过、6 真库跳过；verify 全通过（含 `noUnusedLocals`）。

**G7 Oracle / OceanBase-Oracle 估计计划路径统一（OB-Oracle 按 Oracle 模式启用）**

- 决策：OceanBase-Oracle 暂无真租户验证环境，按用户要求先按 Oracle 模式启用估计计划；真库可用后再用 `DC_OB_ORACLE_URL` 复核。
- `OracleProfile` 删除 `plannerEstimated` 这个两个产品已无差异的开关；manifest 两个产品统一声明 `planner.estimated: { available: true }`；`OracleSession.probe()` 对两个产品都执行 `SELECT 1 AS ok FROM plan_table WHERE ROWNUM = 1`，不可读时按错误分类为 `unavailable(privilege)` / `unavailable(probe-failed)`；`createPlannerFacet` 删除产品分支，两个产品共用 `EXPLAIN PLAN SET STATEMENT_ID = … FOR <sql>` + `DBMS_XPLAN.DISPLAY(NULL, id, 'BASIC +ROWS +COST +PREDICATE')` + 清理自身 `PLAN_TABLE` 行的路径；`planner.analyze` 在两个产品仍以 `unsupported(featureId=planner.analyze)` 拒绝。
- `test/drivers/oracle.test.ts`：manifest 断言 OceanBase-Oracle 的 `planner.estimated.available === true`；contract suite 对两个产品都实际 exercise `planner.estimated`；新增三例——两产品走同一 EXPLAIN/DBMS_XPLAN 路径且清理绑定同一 statement id、`PLAN_TABLE` 不可读时两个产品都降级为 `privilege`、`planner.analyze` 在两个产品都以携带 featureId 的 `unsupported` 拒绝（替代原来用 OceanBase-Oracle 断言 `planner.estimated` 不可用的用例）。
- 同步 `docs/数据库管理插件-支持矩阵-v2.md` 的 OceanBase-Oracle `planner.estimated` 一格与说明，以及 `docs/v2-四项能力恢复设计.md` 的 Oracle 驱动所有权条目：明确写“按 Oracle 模式启用、待真库复核”，不把无环境的产品写成已验证。
- 验证：352 测试中 346 通过、6 真库跳过；verify 全通过；`test/drivers/oracle.test.ts` 23/23。

**G8 PostgreSQL 服务端游标续取（`pg-cursor` 命名 portal，替换 offset 重查）**

- `packages/driver-postgres` 新增 `pg-cursor@^2.22.1`（10 KB，peer `pg ^8`；DriverPack 仍由 esbuild 全量打包）。新增 `src/cursor.ts` `createPgCursor`：`pg.Client.query(cursor)` 提交 Submittable，Parse/Bind/Describe 打开命名 portal，`read(n)` 在同一 portal 上按批 `Execute`，CommandComplete 或 `close()` 发送 Close + Sync，列元数据取自结果 `fields`。`client.ts` 新增 `PostgresCursorLike` / `PostgresCursorFactory` 注入缝（`PostgresSessionOptions.createCursor`，默认 `createPgCursor`），`pg.d.ts` 声明 `pg-cursor`。
- `PostgresSession` 彻底删除 offset 续取（`PaginationState`、offset 递增、列漂移 `DC_CONTINUATION_COLUMNS` 校验）：`execute` 对所有首关键字为 `SELECT` / `VALUES` / `TABLE` 的语句（现在包含带 `$n` 参数的语句）打开 portal，`read(maxRows + 1)` 前瞻；`hasMore && continuable` 时保存 `pending` 行并返回 `continuation: true`；`fetch` 以 `[pending, ...read(limit)]` 计算下一页，不均页（limit=1 等）也不漏行、不多取、不重查。非续取读、游标耗尽、`continuation.close()`、新 `execute`、事务控制与 `probe` 都显式 `close()` portal 并 `refreshTransaction()`；游标活跃时 `#rawQuery` 对任何其他 SQL 抛 `protocol/DC_CURSOR_ACTIVE`，不让目录 / 计划 / 探测语句排进 pg 客户端单 activeQuery 队列造成死锁。`#active` 在 `read` 期间登记 portal 的原始 SQL，取消仍按 `pg_stat_activity.query` 对照 + `pg_cancel_backend` 确认；autocommit 下 portal 悬挂时 pg 的 `getTransactionStatus()` 仍为 `I`，显式事务内照常为 `T`。
- `dialect.ts` 删除 `paginateRead` 与 `nonNegativeInteger`，`isWrappableRead` 更名为 `isCursorRead`，`postgresDialect` 不再暴露 `paginateRead`（与 SDK「cursor 产品不提供 offset 分页钩子」一致）；manifest `result.continue` 改为 `{ available: true, limits: { mode: 'cursor' } }`。
- 测试：`test/drivers/postgres-session.test.ts` 新增 `fakeCursorFactory`（首次 read 执行一次、之后内存切片、记录 read/close）并重写/新增 4 例（portal 一次执行多批续取；逐批 `maxRows` + 不均页前瞻 + `offset` 不重写 SQL；带参 SELECT 走同一 portal 并可续取；非续取/新执行/事务控制关闭 portal、游标活跃时旁路 SQL 被 `DC_CURSOR_ACTIVE` 拒绝）；新增 1 例协议级适配器测试，用 EventEmitter 假连接驱动真实 `pg-cursor` 库，验证 Parse/Bind 只一次、同一 portal 多次 Execute、CommandComplete 自动 Close+Sync、提前 close 与重复 close 幂等。取消 3 例改断言 `pg_stat_activity.query` 为原始 SQL。`test/drivers/postgres-driver.test.ts` 更新 manifest 与 dialect 断言；`test/integration/driver-matrix.integration.test.ts` 对 PostgreSQL 真库（`DC_PG14_URL` / `DC_PG17_URL` 门控）新增 `generate_series(1, 5)` 3 批续取 + 耗尽后同会话 `SELECT 2` 复用验证。
- 文档：支持矩阵 `result.continue` 行与 §1.1 PostgreSQL 续取说明、README 真库矩阵说明同步。
- 验证：355 测试中 349 通过、6 真库跳过；verify 全通过；`postgres-session` 15/15、`postgres-driver` 16/16；PG 14/17 真库游标用例因环境变量未设置保持显式 skip（待有环境时设置 `DC_PG14_URL` / `DC_PG17_URL` 复跑）。

**G9 浏览器 E2E（真实无头 Chromium + 生产构建产物）**

- 新增 `test/e2e/browser-e2e.ts` 与独立脚本 `npm run test:e2e:browser`（先 `npm run build`；不并入默认 `npm test`）。不引入 Playwright/Puppeteer：Node 24 内置 `WebSocket` 直连本机 Chrome/Edge 的 DevTools Protocol（`--headless=new --remote-debugging-port=0`，从 stderr 解析 DevTools URL，`PUT /json/new` 打开页面，轮询 `Runtime.evaluate` 读取 `window.__dshE2e`）。浏览器自动探测 `DC_E2E_BROWSER` / `CHROME_PATH` / 常见 Chrome、Edge 路径；都缺失时用例显式 skip。结束时关闭 page socket、终止浏览器、关闭 HTTP server，并清理 `mkdtemp` 临时目录（含浏览器 profile 与 harness bundle）。
- 新增 `test/e2e/browser-harness.tsx`（esbuild 以 IIFE 打进临时目录，`react` / `react/jsx-runtime` / `react-dom` 由 harness 通过 ModuleLoader 的 `require` 提供）：只模拟 DSH 的 `__ModuleLoader__.load`、Cordis `ctx`（`get/effect/inject`、`slots.inject/register`、`locale`、`remoteAccess.whenAccess`）与 `remote.database`（bootstrap / listConnections / listConnectionSessions / listTransactions / listTasks / watchControl / watchTransactions），其余全部是真实生产代码；本地静态 HTTP server 只服务真实 `lib/client.js` 与 `lib/client-chunks/*.js`。
- 断言：shell 以 `/plugins/dsh-data-center/lib/client.js?hash=e2e-abc` 被请求；`i18n-en`（`apply` 前）、`workbench`（MainEntry 挂载）、`editor`（点击“+ 新建 SQL 标签”后 CodeMirror 挂载）都经 `document.currentScript.src` 推导为 `/plugins/dsh-data-center/lib/client-chunks/<name>.js?hash=e2e-abc`（query 保留）；`exporters` 块不被提前请求；页面 `errors` 为空（非法 `require` 外部模块、未处理异常均会进入 errors）；真实 Workbench 渲染 `[data-dc-page]`、CodeMirror 渲染 `.cm-editor`；`watchControl` 首次游标 0，收到 `{ kind: 'connection' }` 后刷新 `listConnections`，随后 fake stream 抛出 `database/events-resync-required`（`details.minSeq = 5`）触发 resync（`listConnections` 第二次、`listTasks` ≥ 1）并以游标 4 重连；无 `unexpected:` Remote 调用。
- 文档：README「测试与限制」新增浏览器 E2E 条目。
- 验证：`npm run test:e2e:browser` 通过（真实 Chrome headless，1/1，测试本体约 1.2s）；`npm run verify` 仍为 355 测试 349 通过 + 6 真库跳过；运行后无残留 chrome 进程。

**G10 内存 / 并发 / 配额长测（修复三处无界增长）**

- 长测审查发现并修复三处会随使用时长/连接数/任务数无界增长的状态：
  - **`WorkScheduler.#groups`**：`SessionRuntime` 以 `connection:<id>` 作为队列组，旧实现为每个名字永久保留 `QueueGroup`（即使为空）。现在 `submit` 先 `#tryStart`，立即启动的工作不建组；排队被拒绝、`cancel`、`#timeout`、`#pump` 均调用 `#pruneEmptyGroups()` 删除空组，需要时再按名字重建。`WorkSchedulerMetrics` 新增 `groupCount` 供诊断与门禁观测（`groups` 仍只列非空组）。
  - **`TaskCenter.#tasks` 与 `tasks` 持久表**：旧实现从不回收终态任务，连同每个任务的 `EventJournal` 永久驻留内存并持久化。现在 `TaskCenter.sweep(now)` 先清理过期 artifact 并摘除任务引用，再对 `isTerminal && finishedAt` 且 `now - finishedAt > max(query.eventLogTtlMs, tasks.artifactTtlMs)`、`artifacts.length === 0` 的任务：等待末次 `persist`（防止迟到的 `put` 覆盖删除）→ `taskRepo.delete(id)` → 从 `#tasks` 删除；仍有存活 artifact 的终态任务保留。保留窗口与 `ExecutionSupervisor` 的 run 保留期一致，超期后 `get/watch` 返回 `database/task-not-found`，重启恢复也不再加载。
  - **`ConnectionSessions.#epochs`**：旧实现为每个被 invalidate 过的 `connectionId` 永久保留 epoch。现在只在存在 pin 或进行中的 dial 时递增 epoch，`#pruneEpoch` 在既无 pin 又无 connecting 时删除条目（旧 dial 在被 invalidate 从 `#connecting` 摘除后，仍由其 `finally` 兜底清理）；新增 `ConnectionSessions.metrics()` 返回 `{ pins, connecting, epochs }` 以便诊断与测试。
- 新增 `test/runtime-longrun.test.ts` 6 例（约 1.6s）：
  - WorkScheduler：2,000 个唯一 `connection:*` 组的即时任务 → `groupCount/ledger/pending timer` 全 0 且 id 可复用；单容量被 blocker 占用时 300 个唯一组排队（每 3 个取消 1 个 = 100 cancelled，其余 200 在虚拟时间 100ms 超时）→ 取消后 `groupCount` 立即降到 200、超时后归 0，释放 blocker 后 `running/queued/ledger/pending` 全 0。
  - ArtifactStore：24 轮 × 12 并发 writer，每个写 300 KiB 争 2 MiB 配额，按固定模式 abort，每轮删到 4 个存活、每 6 轮推进时钟触发 TTL → 每轮 `committed + reserved <= limit`、`reserved = 0`、`committed` 等于存活 artifact 之和、账本计数等于磁盘 `.artifact` 文件数且无 `.tmp`；最终全部过期后 `count/committed` 为 0、目录为空。
  - ResultStore：140 个结果 × 10 KiB 对 1 MiB 全局预算 → 后续 append 被 `total-bytes` 截断，`totalBytes` 始终等于各结果 `byteCount` 之和且 `<= 1 MiB`；删除 60 个后补 30 个仍不超卖；虚拟时间推进后批量 TTL 清零；第二代 50 个结果逐条删除后 `size/totalBytes` 为 0。
  - Kernel：20 连接 × 10 轮 = 200 个 `SELECT MANY` run，一半耗尽游标、一半 `releaseResult` → 每轮 `openSessions = 0` 且 `workScheduler.groupCount = 0`；全部结束后 fake driver 所有 session 已关闭，100 个 drained 结果在 TTL 内可读；`sweep(now + retention)` 后 `ResultStore` 与 supervisor 运行记录归零。
  - 连接 churn：80 次 save → connect → disconnect → delete → `connectionSessions.metrics()` 为 `{ pins: 0, connecting: 0, epochs: 0 }`、`openSessions = 0`、`groupCount = 0`、所有 driver session 关闭。
  - 任务保留期：12 个导出任务全部成功后，在 `finishedAt + 500ms`（保留期 1s 内）任务列表与 `tasksRepo` 仍各 12 条；`finishedAt + 5000ms` 后 artifact 计数/字节归 0、任务列表与持久记录均 0、`get` 报 `database/task-not-found`。
- 验证：361 测试中 355 通过、6 真库跳过；verify 全通过；`runtime-longrun` 6/6（约 1.6s）。

**G11 DSH 原生包内 chunk 加载（修复真实客户端工作台资源加载失败）**

- 真实 DSH 把多个插件 Client 合并到 `/plugins/??<id>/client.js,...&rev=<combo revision>`；`document.currentScript.src` 指向这个 combo URL，不包含插件目录，且其中的 `rev` 是组合 revision。F5 按脚本相对路径推导 chunk 会错误请求 `/plugins/client-chunks/workbench.js??...`。
- 删除插件自制的 URL 推导、script 注入、全局 factory 表和旁路缓存。主入口与可选块统一注册为 DSH ModuleLoader 模块：入口 `lib/client.js`，包内 chunk 为 `lib/client.{workbench,editor,i18n-en,exporters}.js`；入口 factory 保存 scoped `require`，`chunk-loader.ts` 只调用 `require.async("./client.<name>.js")`。DSH 从 `window.__DSH_BOOT__` 的包条目取得 artifact revision，实际请求 `/plugins/dsh-data-center/client.<name>.js?rev=<artifact revision>`，并负责缓存、并发去重、HMR 替换与失败重试。
- `scripts/build.mjs` / `check-manifest.mjs` 校验 DSH 注册格式、包内文件名、Host-only 依赖隔离与分项预算；`test/client-chunks.test.ts` 验证 scoped `require.async` 委派与构建产物注册；浏览器 E2E 改为真实 combo URL + 包内 chunk 路由，并断言不会请求旧 `/plugins/client-chunks/*` 或 `/lib/client.*` 错路径。
- 验证：全量校验与真实无头 Chromium E2E 通过；重新 stage 后在 DSH Desktop 中打开数据库工作台，确认 Workbench、CodeMirror 与懒加载块均正常。

**步骤 G 收尾状态**：G1–G11 全部完成；公开社区版可运行的五类真库矩阵（MySQL、PostgreSQL 14/17、Oracle、OceanBase CE MySQL）均已实测通过，仅 OceanBase Oracle 兼容模式仍须商业企业版租户复核。未设置 `DC_OB_ORACLE_URL` 时该用例显式 skip，其计划路径按 Oracle 模式启用，不能用主 Oracle 结果冒充。

**步骤 H 审核整改收口（已完成代码与自动验证）**

- 凭据原子切换：`ConnectionRecord.credentialKeys` 保存 Host-only 当前 key；control 域新增持久化 `credentialIntents`。保存先登记 intent，再写新 key，连接记录提交时同一次 UoW 写切换引用并移除 intent，旧 key 由提交后的 outbox GC。记录提交失败不再删除或覆盖旧连接仍引用的凭据；启动与周期 sweep 清理崩溃遗留 key。
- 任务终态单写：`TaskCenter` 创建前先持久化 queued 快照，写失败不留幽灵任务；终态先写完整 `TaskView` 到持久 outbox，`TerminalProcessor` handler 再重试落盘 tasks 域并写审计，消除“产物已发布但终态记录丢失”。
- Outbox 自愈：handler 失败、ack 失败或失败元数据写入失败都不会让 lane 停摆；统一按调度器退避重试，handler 具有硬 deadline，后者超时后重试幂等交付。
- 审批最终门禁：`AgentExecutionGuard` 在 Query/Explain 进入运行时前再次核对当前 session binding role、policy revision 与完整 credential/options/namespace generation；consume 到 start 之间的漂移返回 `approval-stale`。
- 运行时环境贯通：catalog、session admin、edit、explain、capability、connection、binding、query、agent manifest 均使用注入 clock/random/scheduler；新增 R20 门禁禁止 Host 应用/运行时直接使用 `AbortSignal.timeout`、`Date.now` 或原生 `setTimeout/setInterval`（`DeadlineScheduler` 与仓储隔离构造默认值白名单除外）。
- 有界资源：编辑预览不再持有明文 `ResolvedConnection`，保留字段仅为最小目标坐标，并接入周期 sweep 与数量上限；删除连接清除 catalog epoch；transaction journal owner 随事件淘汰递减；zombie 句柄保留上限 64，诊断仍报告累计数；续取 chunk 校验行宽，违规按 `protocol` 销毁会话；`RuntimeKernel.open` 半初始化失败走完整 shutdown 回滚。
- 真库矩阵从浅层 connect/SELECT 扩展为每个目标验证三批续取与同会话复用、对象/结构、probe 可用的 plan/routines/search/sessions，以及事务 commit/rollback。2026-12-23 在本机 Docker 上实测通过 MySQL 8.4.13、PostgreSQL 14.25、PostgreSQL 17.12、Oracle AI Database 26ai Free 23.26.3.0.0、OceanBase CE 4.4.2.1 MySQL 模式；OceanBase Oracle 模式因公开社区版不提供该租户能力，保持 `DC_OB_ORACLE_URL` 显式 skip，待商业企业版环境复核。
- 本批验证：带 5 个真实数据库环境变量运行 `npm run verify`，371 个测试中 370 通过 / 1 真库 skip（仅 OceanBase Oracle），build、strict typecheck、R1–R20 架构门禁、manifest/分项预算全部通过；专项覆盖凭据提交失败与崩溃恢复、任务初次/终态写失败、outbox fail 元数据写失败、handler 悬挂、consume 后目标漂移、虚拟时钟应用 deadline、journal eviction 等失败模式。
