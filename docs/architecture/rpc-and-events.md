# RPC、审计与事件流

本页描述 Client 与 Host 之间唯一的通信面：一个类型化的 Remote 命名空间如何从单一来源生成、请求如何被校验与审计、错误如何回到浏览器、事件流如何续传，以及部署配置如何热更新。Host 内部把这些请求落到哪里见[受管运行时与会话](./runtime-and-sessions.md)；Client 侧如何消费见[Client 模块](./client-modules.md)。

## 目录

- [单一来源与生成](#单一来源与生成)
- [路由目录](#路由目录)
- [描述符与线上信封](#描述符与线上信封)
- [只接受 owner](#只接受-owner)
- [错误模型](#错误模型)
- [审计](#审计)
- [traceId 透传](#traceid-透传)
- [事件流](#事件流)
- [Host 日志事件](#host-日志事件)
- [热配置](#热配置)
- [相关页面](#相关页面)

## 单一来源与生成

`packages/data-center/src/shared/api.ts` 是 RPC 的唯一来源：`API_VERSION = 1`、`REMOTE_NAMESPACE = 'database'`、`REMOTE_PACKAGE = 'dsh-data-center'`、`ApiFunctions`（带 zod 参数 / 返回 schema 的类型化签名）、`ROUTES`（每条 `{ key, method, params[{ name, schema }], result, audit?, stream? }`）以及对 `ERROR_CODES` 的再导出。方法名是扁平的，整个插件只有 `database` 一个命名空间。

`scripts/generate-api.mjs` 导入 `api.ts`，生成两份提交到仓库的文件：`host/remote/generated-controller.ts`（`RemoteHandlers` 类型要求 `(caller: OwnerRef, ...wire params)`；`class DatabaseController extends DatabaseRemoteBase`，`static inject = ['storageDomain']`，每条路由一个方法，`@Remote` 或 `@Remote({ mode: 'stream' })`，流方法末尾多一个 `signal: AbortSignal`）与 `client/generated-api.ts`（`ROUTES` 常量、描述符、`DatabaseApi` 类型、`createDatabaseApi(remote)`、`DatabaseClientError`、`isKnownErrorCode`）。`--check` 模式在生成物与源不一致时以非零退出，`check-architecture.mjs` 的 R10 调用它，因此过期即构建失败；R10 还读取已构建的 `lib/index.js`，确认打包器没有改名 wire 参数名（DSH 从打包文本推导 SRC 参数名）。`ROUTES` 的值只允许在 `host/remote/` 下读取（R7）。

## 路由目录

`ROUTES` 共 75 条，其中 5 条是流（`watchRun`、`watchTransactions`、`watchControl`、`watchTask`、`downloadArtifact`），29 条声明了 `audit`。下表按家族分组，只列示例；完整清单以 `api.ts` 为准。

| 家族 | 条数 | 示例方法 |
|---|---|---|
| bootstrap 与外置驱动 | 5 | `bootstrap` `listDrivers` `inspectExternalDriver` `loadExternalDriver` `unloadExternalDriver` |
| JDBC | 7 | `jdbcSettings` `inspectJdbcDriver` `testJdbcDriver` `saveJdbcDriver` `setJavaSettings` |
| 连接 | 9 | `listConnections` `connectConnection` `saveConnection` `importConnections` |
| 目标与能力 | 2 | `getCapabilities` `getTargetSnapshot` |
| 目录与会话管理 | 9 | `listObjects` `getDdl` `searchObjects` `killServerSession` |
| run 与结果 | 8 | `startRun` `watchRun` `runStatus` `fetchMore` `releaseRunResults` |
| 事务 | 7 | `beginTransaction` `savepointTransaction` `commitTransaction` `watchTransactions` |
| 控制面 | 1 | `watchControl` |
| explain 与编辑 | 4 | `explain` `previewEdit` `previewEditBatch` `applyEdit` |
| 偏好、配置、历史、脚本、策略 | 11 | `savePreferences` `updateRuntimeLimits` `listHistory` `writeScript` `updateAiPolicy` |
| 会话绑定 | 3 | `listSessionBindings` `bindSession` `removeSessionBinding` |
| 任务与产物 | 8 | `startExport` `watchTask` `cancelTask` `downloadArtifact` |
| 诊断 | 1 | `diagnostics` |

`host/remote/routes.ts` 的 `openRemoteRoutes(ctx, config)` 打开 `RuntimeKernel` 并返回具体的 handler 表：每个函数只委托给一个应用服务，参数顺序与类型由生成的 `RemoteHandlers` 在编译期核对，没有 cast 残留；表上还挂着 `kernel` 与 `shutdown()`。`diagnostics` 把会话、run、结果源、事务、任务、generation 与各池计数汇成一个视图。

## 描述符与线上信封

Client 描述符由生成器为每条路由产出：`id: 'dsh-data-center/database.<method>'`，`service: 'database'`，`namespace: 'database'`，`method`，流路由多一个 `mode: 'stream'`，`invocation: { kind: 'direct' }`，每个参数是 `{ name, wire: name, source: 'json', codec: { mode: 'strict', typeSymbol: 'dsh-data-center/<name>' } }`，流路由多 `cancellation: { parameter: 'signal' }`，`result: { mode: 'src-json' }`。Client 外壳在 `client/index.tsx` 里用 `remote.$mount(databaseContribution)` 挂载，拿到 `DatabaseApi`；`createDatabaseApi` 检查位置参数个数（流多一个 signal），一元调用把 `RemoteResult<T>` 解包为 `T`，流调用返回 `StreamHandle<unknown>`。

`RemoteResult<T>` 的形状是 `{ ok: boolean; value?: T; error?: { code; message; details? } }`；`StreamHandle<T>` 是 `AsyncIterable<T>` 加可选的 `dispose()`。Host 侧每个一元方法走 `DatabaseRemoteBase.unaryRoute(key, args)`：参数个数与逐个 schema `safeParse`（失败 `database/bad-request` 并指出参数名）→ 解析 owner → 调 handler → 结果 schema `safeParse`（失败 `database/internal`，因为返回值违约是 Host 缺陷）→ 审计 → 返回。流方法走 `streamRoute(key, args, signal)`，逐项校验 yielded 项，`signal` 中止即返回；因为 async generator 的每一步在调用 `.next()` 的上下文里运行，网关把每个迭代步骤都包回同一个 trace 作用域。

## 只接受 owner

`DatabaseRemoteBase.caller()` 读取 `this.ctx.invocation.peer.principal`，`kind !== 'owner'` 即 `database/permission-denied`，放行时返回 `{ kind: 'user', id: 'owner' }` 作为后续所有 owner / scope 校验的 `OwnerRef`。Agent 与任何转发的调用方都必须走 `db_*` 工具及其审批门，见 [Agent 工具与预设](./agent-tools-and-preset.md)与[安全与信任](./security-and-trust.md)。

## 错误模型

所有 Host 失败都是 `DomainError(code, message, details)`，在 `toRemoteError` 里映射为 `RemoteError(code, message, { ...details, traceId })`；非 `DomainError` 的意外失败把堆栈留在 Host 日志，对端只收到 `database/internal` 与消息。`src/shared/error-codes.ts` 故意不依赖 zod，让浏览器包能把它当值 import；Host 只发声明过的码，Client 对来自更新 Host 的未知码仍然显示而不是隐藏。

| 家族 | 错误码（均带 `database/` 前缀） |
|---|---|
| 通用 | `bad-request` `not-found` `permission-denied` `internal` `busy` `timeout` `cancelled` `shutdown` `already-exists` `revision-conflict` `config-rejected` `events-resync-required` |
| 驱动与产品 | `driver` `driver-unavailable` `driver-api-incompatible` `driver-manifest-invalid` `driver-load-failed` `product-not-found` `unsupported` `feature-unavailable` |
| 目标与连接 | `target-stale` `connection-not-found` `invalid-connection` |
| 凭据 | `credentials-api-incompatible` `secret-missing` |
| 审批与策略 | `approval-required` `approval-stale` `policy-denied` |
| 事务 | `tx-busy` `tx-lost` |
| 结果与 run | `result-source-closed` `result-busy` `result-not-found` `run-not-found` |
| 编辑 | `edit-conflict` `row-key-required` `row-key-invalid` |
| 任务与产物 | `task-not-found` `artifact-not-found` `artifact-expired` `artifact-quota` |

`unsupported` 与 `feature-unavailable` 的 `details` 带 `{ featureId, reason }`；`events-resync-required` 的 `details` 带 `minSeq`；`revision-conflict` 带 `expectedRevision` / `currentRevision`。

## 审计

`ROUTES` 里声明了 `audit` 的路由由网关在 handler 调用前后统一记录，于是没有安全相关调用能忘记自己的审计条目。审计动作名是一套与能力 id 不同的词汇（R15 对 `api.ts` 豁免）：`driver.inspect`、`driver.load`、`driver.unload`、`config.update`、`connection.save`、`connection.delete`、`connection.test`、`connection.export`、`connection.import`、`session.kill`、`transaction.savepoint`、`transaction.rollback-to`、`transaction.commit`、`transaction.rollback`、`explain`、`edit.apply`、`script.write`、`policy.update`、`binding.bind`、`binding.remove`、`task.export.start`、`task.cancel`、`artifact.delete`、`artifact.download`。Host 内部还从 outbox handler 写入 `run.execute` / `run.agent-execute`、`task.export`、`credential.record-changed` / `credential.reference-changed`，绑定与策略变更也各有审计。

每条 `AuditRecord`（`host/application/audit.ts`）的字段是 `at`、`traceId`（只有未追踪的后台工作才缺省）、`actor`（`OwnerRef` 或 `{ kind: 'system', id }`）、`action`、可选的 `scope` / `approvalDigest`、`outcome`（`ok | failed | denied | cancelled | observed`）、`durationMs`、可选的 `rows` / `bytes` / `errorKind` / `detail`。`denied` 只给 `permission-denied`、`policy-denied`、`approval-policy-never` 三种码；流路由在终止时记录一次，中止记为 `cancelled`。

`detail` 是一个有界的标识符投影：只收集键名匹配 `id` / `Id` / `Ms` 后缀或 `name`、`kind`、`role`、`format`、`analyze`、`action`、`path`、`contentDigest`、`digest`、`version` 的标量字段，递归至多 4 层、至多 32 个字段，字符串截到 120 字符（顶层参数 200，附加字段 512）。`sql`、`options`、`secrets`、`secretBindings`、`clearSecrets` 这五个容器从不被深入。SQL 文本、选项包与密钥值永远不会进入审计；审计里也没有「清除审计」的 UI，它与用户历史、诊断是三个独立的存储。

审计日志是 `storages/dsh_data_center_tasks/audit.jsonl`，`FileAuditSink` 串行 append，写入前检查大小，达到 64 MiB 时改名为 `audit.jsonl.1`（只保留一代），改名失败只报告不中断，记录照样追加；写入失败 reject 并由调用方记 `db.audit.write-failed`。

## traceId 透传

`host/observability/trace.ts` 为每次 RPC 生成 `tr_<uuid>`（`newTraceId()`），用 `runWithTraceId()` 通过 `AsyncLocalStorage` 建立作用域；`currentTraceId()` 在作用域内读到同一个值。`ExecutionSupervisor`、`TransactionManager`、`TaskCenter` 创建记录时捕获它并盖到每条事件上；`TerminalProcessor` 处理 `run.terminal` / `task.terminal` 时用快照里的 `traceId` 重新建立作用域，于是 outbox handler 写的历史与审计带的是发起调用的 trace；kernel 的 logger 经 `traceAwareLogger` 包装，作用域内每一行以 `trace=<id>` 结尾；`toRemoteError` 把它放进 `details.traceId`，Client 的 `ErrorCard` 据此把一个 UI 错误与 Host 日志、审计条目以及它产生的 run / task 事件对上。trace id 是随机 opaque 值，从不从连接 id 或密钥派生。

## 事件流

| 流 | 事件类型 | 日志与保留 | 订阅者 |
|---|---|---|---|
| `watchRun(runId, afterSeq)` | `RunEvent`：`run/queued` `run/started` `statement/started` `result/created` `statement/completed` `statement/failed` `run/stopping` `run/terminal` | 每 run 一本 `EventJournal`，`query.eventLogEntries` 条、`query.eventLogTtlMs`，终态后 `max(eventLogTtlMs, results.ttlMs)`，`run/terminal` 永不修剪 | 终态后返回；`cancelOnDetach` 的 run 在订阅者断开时自动取消 |
| `watchTransactions(afterSeq)` | `TransactionEvent`（`tx/state`） | 全局一本日志，`query.eventLogEntries` 条 | 按 owner 过滤；`signal` 中止或管理器关停时结束 |
| `watchControl(afterSeq)` | `ControlInvalidationEvent`（`kind: connection | credential | binding | policy | catalog | workspace | run | task`） | `TerminalProcessor` 交付日志，`query.eventLogEntries` 条、TTL 5 min | 处理器关停时结束 |
| `watchTask(req, signal)` | `TaskEvent`：`task/state` `task/log` `task/artifact` `task/terminal` | 每任务一本，`query.eventLogEntries` 条、`tasks.logBytes` 字节、`max(eventLogTtlMs, artifactTtlMs)`，`task/terminal` 永不修剪 | 终态后返回 |
| `downloadArtifact(req, signal)` | `ArtifactChunk`（字节块） | 无日志；`offset` 续传 | 只有任务 owner 可下载，产物过期 `database/artifact-expired` |

所有带日志的流遵守同一套协议：先 `journal.wait(signal)` 订阅再 `read(afterSeq)`，消费者处理 yield 期间到达的追加会唤醒等待者，下一轮总是从游标重读，因此没有丢失的唤醒；每条事件带 `seq`，Client 以 `afterSeq` 续传；`read()` 在 `afterSeq < minSeq - 1` 时返回 `resyncRequired`，流随即抛 `database/events-resync-required` 并带 `{ minSeq }`，Client 刷新快照后从 `minSeq - 1` 恢复。Client 没有轮询：控制面变更全部由 `watchControl` 推送。

## Host 日志事件

Host 以 info 级别输出固定名字的结构化事件（每行在 trace 作用域内以 `trace=<id>` 结尾），便于运维在不读源码的情况下追踪生命周期：

| 事件 | 何时 |
|---|---|
| `db.kernel.open` | `RuntimeKernel.open()` 完成，带域数量与驱动数量 |
| `db.connection.open` | 一份物理租约打开成功，带 connection、lease、kind、driver、namespace、access、`connectMs` |
| `db.run.finish` | run 终态发布，带 run、state、lease disposition、语句数、行数、`durationMs` 与错误码 |
| `db.run.cancel` | 收到取消请求，带 run、reason 与当时的状态 |
| `db.task.transition` | 每条 `task/state`，带 task、kind、state 与 progress |
| `db.shutdown.done` | `shutdown()` 的最后一步 |

warn / error 级别的事件（如 `db.lease.close-timeout`、`db.lease.zombie-retention-full`、`db.outbox.handler-failed`、`db.shutdown.*-failed`）标记的是被有界处理而非吞掉的异常，具体名字以源码为准。

## 热配置

部署 `Config`（`host/config.ts`）只有一个顶层字段 `runtime: Volatile<RuntimeConfig>`，分组为 `connections`、`query`、`browse`、`transactions`、`results`、`catalog`、`tasks`、`exports`；`CONFIG_RANGES` 用 `[min, max, default]` 元组声明每个数值键，用 `{ kind: 'boolean' | 'text' }` 描述导出开关（`exports.csvFormulaGuard` 默认开，`exports.csvNullText` 默认空、至多 32 字符）。运行时通过 `runtimeOf(config)` 在每个操作边界读取当前对象（`Volatile` 暴露 `get()`），因此保存后的变更在下一个操作生效，不需要重挂插件，进行中的调用不受影响。

`updateRuntimeLimits(patch)` 由 `RuntimeConfigService`（`host/application/runtime-config.ts`）处理：`patchRuntimeLimits()` 先按 `CONFIG_RANGES` 校验扁平的 `group.field → value` 补丁（未知键、类型不符、越界都是 `database/bad-request`，并指出键名），然后通过 DSH 的 `configEditor.edit(entry, change)` 写回插件自己 Loader 行的配置；`entry` 来自控制器作用域的 `ctx.fiber.entry`，编辑器来自 `ctx.get('configEditor')`。没有入口或编辑器、或 profile 拒绝写入时是 `database/config-rejected`（更高层可能覆盖了该行）。全部回到默认值时 `runtimeConfigRow()` 删除 `runtime` 覆盖，让编辑器连同该行一起从 profile patch 里移除。`runtimeLimitsView()` 把当前值、范围与导出开关汇成设置弹框显示的 `RuntimeLimitsView`；用户偏好（`fetchSize` / `maxRows` / `maxMb`）属于 workspace 域而不是 Config，并被钳制到 Config 范围。

## 相关页面

- [架构概览](./README.md)
- [受管运行时与会话](./runtime-and-sessions.md)
- [存储域](./storage-domains.md)
- [Client 模块](./client-modules.md)
- [安全与信任](./security-and-trust.md)
- [构建与检查](../development/build-and-checks.md)
