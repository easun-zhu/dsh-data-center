# 架构概览

本页给出 dsh-data-center 的分层、贯穿原则与包地图，让你在进入任一细节页之前先建立整体图景。运行时内部机制见[受管运行时与会话](./runtime-and-sessions.md)，持久化见[存储域](./storage-domains.md)，RPC、审计与事件流见[RPC、审计与事件流](./rpc-and-events.md)；规则 R1–R20 的逐条表由[开发指南](../development/README.md#包边界检查器强制)持有，本页只做摘要。

## 目录

- [一张图](#一张图)
- [分层与职责](#分层与职责)
- [几条贯穿原则](#几条贯穿原则)
- [包地图](#包地图)
- [包边界](#包边界)
- [相关页面](#相关页面)

## 一张图

```text
Client（packages/data-center/src/client：manifest 表单、TargetRef SQL 标签、类型化结果网格、任务）
   │  生成的类型化 Remote 描述（唯一来源：packages/data-center/src/shared/api.ts）
Host 生成控制器 → 参数校验 → 声明路由的审计 → 应用服务（host/application/*）
   │  应用层只经 *-runtime-port.ts 看到运行时
ExecutionSupervisor（交互 run 与导出 stream run）─ ResultStore / ResultSourceManager / TransactionManager / TaskCenter
   │
SessionRuntime / GenerationReaper ─ LeaseTable（唯一租约账本）/ RuntimeScheduler（所有定时器）/ CapacityLedger + WorkScheduler
   │
DriverCatalog ── DriverContribution.manifest + 懒加载 ProductRuntime
   │  Driver SDK apiVersion 3
driver-{mysql,oceanbase,postgres,sqlite,oracle,jdbc}（各自独立 bundle）
   │  driver-jdbc：JdbcProvider ──(dataCenterJdbc slot)──▶ Host JdbcRegistry（配置 / ticket / 快照 / 注册）
   ▼  JvmManager：每个驱动组一个 java 进程 ─ JSON lines ─▶ dc-jdbc-bridge.jar ─▶ JDBC 驱动 jar
```

## 分层与职责

| 层 | 拥有 | 不得 |
|---|---|---|
| Client（`src/client/`） | 外壳、工作台视图、store、commands、懒加载 chunk | import Host 代码、Node 内置、SDK `./runtime` / `./contract` 或任何 DriverPack；视图直接调用生成的 API（R4 / R5 / R16） |
| 生成的 Remote（`client/generated-api.ts` ↔ `host/remote/generated-controller.ts`） | 方法签名、参数 / 结果 schema、流描述符、错误码表，全部由 `shared/api.ts` 生成 | 手工编辑；过期（R10） |
| Host 网关（`host/remote/base.ts`、`routes.ts`） | owner 主体校验、每 RPC `traceId`、声明路由审计、错误映射 | 接受非 owner 调用（Agent 走 `db_*` 工具） |
| 应用服务（`host/application/*`） | 目标解析、切分 / 分类 / 策略、run、结果、事务、目录、编辑、explain、绑定、历史、任务、能力、JDBC 注册表 | 点名或 import 具体运行时管理器；触碰 `DriverSession` / facets；使用环境时间（R13 / R17 / R20） |
| 运行时（`host/runtime/*`） | `ExecutionSupervisor`、`ResultStore`、`ResultSourceManager`、`TransactionManager`、`TaskCenter`、`ArtifactStore`、`SessionRuntime`、`ConnectionSessions`、`LeaseTable`、`CapacityLedger` + `WorkScheduler`、`GenerationReaper`、`EventJournal`、`DeadlineScheduler`、驱动输出校验 | 把原始会话 / facets 泄漏到私有适配文件之外（R12 / R18） |
| 特性模块（`host/features/*` + `shared/features.ts` + `shared/schemas/*`） | 每个切片的 `FeatureModule`、limits schema、路由归属、必需 id | 用裸字面量引用能力 id（R15）；没有 schema / Client 消费者而存在（R19） |
| 持久化（`host/storage/*`） | 四个域 spec、带 revision + CAS 的仓储、`StateUnitOfWork`、`DurableOutbox`、凭据适配器 | 读取已退役的 `dsh_data_center` 域（R9）；持久化没有 `schemaVersion` 的表（R8） |
| 目录与驱动（`host/catalog.ts`、`packages/driver-*`） | `DriverCatalog`（list / load / connect / execute / unregister、`registerExternal`）、懒加载 `ProductRuntime`、每驱动各自的 Node 库 | 核心 import 驱动或数据库库（R2）；驱动 import 核心或彼此（R3，一个例外） |
| Driver SDK（`packages/driver-sdk`） | `./wire` DTO / schema、`./cells`、`./runtime` 接口 + `validateManifest`、`./contract` 套件、`./sql` 切分器、`./sidecar` | 依赖 dsh Host / Client 或任何驱动库 |

控制流只有两个入口，共用同一道门：人 / 事务（UI → 应用服务 → `TargetScope` 重建 → 策略 / 能力校验 → 运行时 → `DriverSession`）与 Agent / 任务（`db_*` 工具或 `TaskCenter` → 同样的应用服务 → 同样的门与运行时）。Agent 的目标只来自 Host 会话绑定，任务的目标只来自用户创建的不可变快照。

## 几条贯穿原则

### 权威目标

Client 只发 `TargetRequest`（`connectionId` + `namespace` + `expectedRevision`），Host 用连接记录、凭据指纹与驱动版本重建 `TargetScope` 与 generation；客户端送来的 access、bindingRole、driverId 从不作为授权输入。`namespace` 作用于运行连接本身（MySQL 以该库打开、PG `SET search_path`、Oracle `ALTER SESSION SET CURRENT_SCHEMA`），目录、SQL 标签与 AI 绑定三处解析到同一位置。细节见[Generation 与目标失效](./runtime-and-sessions.md#generation-与目标失效)。

### 受管运行时

一次租约对应一条专用物理会话，没有通用连接池。对会话的每次调用都经 `SessionRuntime.use()` / `execute()`：busy 相位、可用性守卫、驱动输出 schema 校验、错误分类；连接、关闭、游标、事务、探测、关停全部有 deadline，挂起的驱动变成有上限的 zombie 句柄，永远钉不住 run 或卸载。细节见[受管运行时与会话](./runtime-and-sessions.md)。

### 任务只有一条执行路径

导出 SQL 作为 `ExecutionSupervisor` 的 stream run 执行，`TaskCenter` 只管准入、状态、事件与产物；RPC 流和工具只是订阅者，从流返回从不触发资源清理。细节见 [TaskCenter](./runtime-and-sessions.md#taskcenter)。

### 持久化

`dsh_data_center_control` / `_workspace` / `_history` / `_tasks` 四个域，每条记录带 `schemaVersion`；控制面与工作区是单记录聚合，聚合变更与 outbox 行在同一次原子写里落地（revision + CAS），终态先入 outbox 再由可重试的 handler 落盘。细节见[存储域](./storage-domains.md)。

### 可观测

每次 RPC 生成 `traceId`，经 `AsyncLocalStorage` 透传到 run / task / 事务事件、历史、审计、日志（`trace=<id>`）和返回 Client 的错误 `details.traceId`。审计是 append-only JSONL（64 MiB 轮转），Remote 层统一记录声明了 `audit` 的安全相关路由。细节见[RPC、审计与事件流](./rpc-and-events.md)。

### Remote 只接受 owner

`DatabaseRemoteBase.caller()` 要求 `invocation.peer.principal.kind === 'owner'`；Agent 走 `db_*` 工具与审批门，不能直接调 Remote。信任模型的完整说明见[安全与信任](./security-and-trust.md)。

### 核心不认识产品，JDBC 是普通 DriverPack

Host 核心没有产品分支，也没有 `jdbc` 分支：每条产品事实（字段、密钥槽、命名空间、SQL 词法、能力）来自 DriverPack manifest，`FeatureRegistry` 只注册核心有消费者的 13 个能力 id。Java 相关的一切（读 jar、找 Java、起 JVM、会话）都在 `driver-jdbc` bundle 里，核心经 `dataCenterJdbc` slot 在运行时拿到它的 `JdbcProvider`。细节见[JDBC 桥接](../drivers/jdbc-bridge.md)与[驱动总览](../drivers/README.md)。

## 包地图

| 包 | 一行说明 |
|---|---|
| [`packages/driver-sdk`](../../packages/driver-sdk/README.md) | 公开边界：`./wire`、`./cells`、`./runtime`、`./contract`、`./sql`、`./sidecar`；`apiVersion 3` |
| [`packages/database-kit`](../../packages/database-kit/README.md) | MySQL / Oracle 传输无关知识内核；OceanBase 身份路由 |
| [`packages/driver-mysql`](../../packages/driver-mysql/README.md) | MySQL（`mysql2`）；复用 `database-kit/mysql` |
| [`packages/driver-oceanbase`](../../packages/driver-oceanbase/README.md) | OceanBase MySQL（OBServer / ODP）；复用 MySQL 内核与 OceanBase 路由 |
| [`packages/driver-postgres`](../../packages/driver-postgres/README.md) | PostgreSQL（`pg` + `pg-cursor` 命名 portal 续取）；`knowledge.ts` |
| [`packages/driver-sqlite`](../../packages/driver-sqlite/README.md) | SQLite（`node:sqlite`，可杀死的 runner 子进程）；不提供 planner |
| [`packages/driver-oracle`](../../packages/driver-oracle/README.md) | Oracle Thin（`oracledb`）；复用 `database-kit/oracle` |
| [`packages/driver-jdbc`](../drivers/jdbc-bridge.md) | JDBC：`bridge/` Java 桥 + 每驱动组一个 JVM + 预设；唯一允许跨驱动 import 的包 |
| `packages/data-center` · `src/host/kernel.ts` | 组合根 `RuntimeKernel`：构造顺序、失效顺序、关停顺序；`open()` 半初始化失败即整体回滚 |
| `packages/data-center` · `src/host/application/` | 应用服务：query / connections / bindings / catalog / sessions / edit / explain / transactions / query-rules / capabilities / policy / preferences / scripts / audit / tasks / runtime-config / execution-guard / jdbc-drivers，以及 `*-runtime-port.ts` |
| `packages/data-center` · `src/host/runtime/` | 运行时：session-runtime · session-operations · driver-output · execution-supervisor · result-store · result-sources · transactions · task-center · artifact-store · export-writer · connection-sessions · lease-table · capacity-ledger · work-scheduler · generation-reaper · event-journal · deadline · environment · target-identity |
| `packages/data-center` · `src/host/remote/` | `base.ts`（owner、trace、审计）、`routes.ts`（`openRemoteRoutes`）、`audit-extra.ts`、`generated-controller.ts`（生成） |
| `packages/data-center` · `src/host/storage/` | `spec.ts`（四域）、`repositories.ts`、`state-unit-of-work.ts`、`outbox.ts`、`credentials.ts` |
| `packages/data-center` · `src/host/features/` | `FEATURE_MODULES` 与每切片一个模块：query / result / transaction / catalog / planner / sessions / edit |
| `packages/data-center` · `src/host/preset/` | `registrar.ts` 按开关注册 `database-dba` 预设、`capabilities.ts`、`persona.ts`、`standard-template.ts` |
| `packages/data-center` · `src/client/` | `index.tsx` 外壳、`workbench/`、`store/`、`commands/`、懒加载 chunk、`generated-api.ts`（生成）；见 [Client 模块](./client-modules.md) |
| `packages/data-center` · `src/shared/` | `api.ts`（RPC 唯一来源）、`error-codes.ts`、`features.ts`、`types.ts`、`schemas/` |

## 包边界

`scripts/check-architecture.mjs` 用 R1–R20 守住依赖方向：核心不点名产品、核心 Host 不 import 驱动、DriverPack 不 import 核心或彼此、Client 不 import Host / Node 内置 / SDK runtime、只有 `host/runtime/` 触碰 `DriverSession`、`ROUTES` 只在 `host/remote/` 读取、每张持久化表声明 `schemaVersion`、生成物过期即构建失败、cordis Service 不用 `#private`、原始会话与 facets 不出 `SessionRuntime`、应用层只依赖 `*-runtime-port.ts`、终态副作用只走 outbox、能力 id 不用裸字面量、视图不直接调 API、Host 运行时不用环境时钟。驱动之间共享的知识放在工作区包 `@dsh-data-center/database-kit`（构建时编入各自 bundle）；唯一的跨驱动包直接依赖例外是 `driver-jdbc` → `driver-postgres/knowledge`。逐条规则表、正则与例外清单位于[开发指南](../development/README.md#包边界检查器强制)，运行方式见[构建与检查](../development/build-and-checks.md)。

## 相关页面

- [受管运行时与会话](./runtime-and-sessions.md)
- [存储域](./storage-domains.md)
- [RPC、审计与事件流](./rpc-and-events.md)
- [开发指南](../development/README.md)
- [项目 README](../../README.md)
- [DETAIL.md](../../packages/data-center/docs/DETAIL.md)
