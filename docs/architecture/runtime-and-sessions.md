# 受管运行时与会话

本页描述 `packages/data-center/src/host/runtime/` 里每条物理会话的生命周期：谁持有它、谁能调用它、什么时候被 fence、什么时候被销毁，以及所有 deadline 与容量上限来自哪些配置键。应用层从不直接接触这些组件，只通过 `host/application/*-runtime-port.ts` 看到它们（规则 R17）；四个存储域的持久化见[存储域](./storage-domains.md)，事件如何到达 Client 见[RPC、审计与事件流](./rpc-and-events.md)。

## 目录

- [LeaseTable 与租约](#leasetable-与租约)
- [SessionRuntime](#sessionruntime)
- [Generation 与目标失效](#generation-与目标失效)
- [ExecutionSupervisor](#executionsupervisor)
- [ResultStore 与 ResultSourceManager](#resultstore-与-resultsourcemanager)
- [TransactionManager](#transactionmanager)
- [TaskCenter](#taskcenter)
- [ConnectionSessions 与 pinned-browse](#connectionsessions-与-pinned-browse)
- [容量、调度与定时器](#容量调度与定时器)
- [清扫与关停](#清扫与关停)
- [限额一览](#限额一览)
- [相关页面](#相关页面)

## LeaseTable 与租约

`LeaseTable`（`runtime/lease-table.ts`）是物理会话的唯一账本：从容量被预留、会话仍在打开的那一刻起，到它关闭为止，每份租约都是账本里的一行；按连接、按 generation、全局的计数都是从账本派生的视图，没有组件维护第二份租约集合。一份租约就是一条专用的 `DriverSession`，只为一个目的存在；没有通用连接池，脏的、状态未知的、取消未确认的会话一律销毁，永不复用。

| `LeaseKind` | 谁申请 | 用途 |
|---|---|---|
| `ephemeral-run` | `ExecutionSupervisor` | 交互式 autocommit run |
| `task-run` | `ExecutionSupervisor`（owner 为 task） | 导出 stream run |
| `transaction` | `TransactionManager` | 受管事务钉住的会话 |
| `result-feed` | `ResultSourceManager` | 结果续取：supervisor 把 run 的租约移交给它 |
| `browse` | `ConnectionSessions.browse()` | 没有 warm pin 可借用时的短元数据读取 |
| `pinned-browse` | `ConnectionSessions.connect()` | 每连接一条 warm 会话 |
| `probe` | `SessionRuntime.probeDefinition()` | 能力探测 |

租约相位 `LeasePhase` 为 `opening → idle ↔ busy → releasing → closed`：`busy` 只由 `SessionRuntime` 在驱动调用期间设置，`releasing` 表示关闭进行中。`FenceReason` 为 `user | timeout | target-invalidated | shutdown | client-disconnected`；被 fence 的租约立即 `abort`，驱动收到 `cancel`，下一次 `use()` 被拒绝。`Generation` 自身的状态是 `active | draining | closed`。

## SessionRuntime

`SessionRuntime`（`runtime/session-runtime.ts`）是唯一打开、持有、使用、结算、销毁 `DriverSession` 的组件。应用层看到的是 `SessionRuntimePort`；原始会话与 `facets` 只在本文件、`session-operations.ts`、`lease-table.ts`、`driver-output.ts` 里出现（R12 / R18）。`dialect` 与 `authoring` 都读自会话而不是 `ProductRuntime`，因为转义与词法取决于 `sql_mode` / `search_path` 之类的会话状态。

`acquire(definition, kind, owner, signal?)` 向 `WorkScheduler` 提交一个 `manualCompletion` 工作项：队列组 `connection:<connectionId>`，等待上限 `query.queueWaitTimeoutMs`，容量需求是全局 `sessions` 池（`query.maxOpenSessions`）与每连接池 `connection:<id>`（`query.maxSessionsPerConnection`）。排队中若 generation 已失效或运行时在关停，工作项被取消并以 `database/target-stale` 或 `database/shutdown` 结束；等待超时是 `database/busy`。拿到容量后以 `connections.connectTimeoutMs` 为 deadline 调用 `ProductRuntime.connect()`；超时、被 fence 或外部取消时，迟到的会话被立即关闭。连接失败经 `classifyDriverError` 用产品的错误表分类后再抛出。成功打开时记录 `db.connection.open` 日志。

`use(lease, operation, { timeoutMs?, signal? })` 是对会话做任何事情的唯一通道。它先检查可用性（被 fence、generation 非 `active`、会话 broken 或已关闭即拒绝），把相位置为 `busy`，把租约自身的 abort 与 `options.signal` 合并后交给操作，并用 `RuntimeScheduler` 设一个 deadline（默认 `query.statementTimeoutMs`）。超时的操作不再等待驱动：租约标记 broken 并立即销毁，调用方得到 `database/timeout`。驱动报 `disconnect` 或 `protocol` 的错误会把租约标记 broken；`DomainError` 原样抛出，其他错误经分类后包成 `database/driver`。相位在 `finally` 里回到 `idle`，除非会话已进入 `releasing` 或 `closed`。

`execute(lease, request)` 是语句执行的专用入口，与 `use()` 的区别在于守卫预算是 `statementTimeoutMs + cancelGraceMs + closeTimeoutMs × 2`，覆盖驱动自己的语句超时、取消宽限与清理；返回值经 `checkedStatementOutcome` 做 schema 校验，不合规的输出是 `database/driver` 且 `details.kind = 'protocol'`，租约随之销毁。`closeContinuation()` 的 deadline 是 `cancelGraceMs`。

`release(lease, disposition)` 的 `session.close()` 以 `connections.closeTimeoutMs` 为界：关不掉的会话被标记 broken、推入 zombie 列表并在诊断里计入 `zombieSessions`，租约本身照样关闭，于是挂起的驱动钉不住 run、容量槽位或关停。zombie 列表最多保留 64 条（`MAX_RETAINED_ZOMBIES`），超出时最旧的一条被放弃并记 `db.lease.zombie-retention-full`；关停时每条再重试一次关闭，仍失败的只记一条 error 日志。`destroy(lease, reason)` 先 fence 再以 `destroyed` 释放。`LeaseDisposition` 取值为 `released | rolled-back | destroyed | held-for-result-feed`。

## Generation 与目标失效

公共 `generationId` 由 `TargetIdentityRegistry`（`runtime/target-identity.ts`）签发：一个随机 opaque id（`g_<uuid>`），相等性保存在进程私有的 HMAC 索引里，输入是 `TargetScope`、options、进程内密钥的 `secretFingerprint`、driverId、productId 与 driverVersion。看到 generationId 推不出选项哈希，也得不到可复用的凭据摘要；连接失效时条目被 retire，再次解析同一目标会得到新 id，所有携带旧 id 的审批与续取随之过期。

`GenerationReaper`（`runtime/generation-reaper.ts`）拥有 generation 的生命周期与排空屏障。`ensureGeneration()` 为解析出的目标返回活着的 generation，并排空同一连接下定义已变的兄弟：`connectionRevision`、driverId、productId、`secretFingerprint` 或 driverVersion 任一不同即 `target-invalidated`；`namespace` 与 `access` 是同一不变定义的两个目标轴，默认命名空间的 browse pin、钉到某个库的 SQL 标签与只读比较绑定各自拥有物理会话并共存。`beginInvalidateConnection()` 先 retire 该连接的全部目标标识（于是第二次保存可以在旧 generation 排空时解析出新目标，而旧审批保持过期），再把 generation 置为 `draining`、取消仍在排队的 acquire、fence 每份租约，然后等待账本清空；`evictDriver()` 对一条驱动的所有连接做同样的事，`invalidateAll('shutdown')` 在关停时一次性 fence 全部。

失效的顺序由 `RuntimeKernel.#settleConnection` 编排并按连接串行化：能力缓存与目录缓存失效 → 编辑预览失效 → pin 退役 → run 取消 → 任务取消 → 事务 `lost` → 结果源 `detached` → 最后 `beginInvalidateConnection`。`disconnectConnection` 走同一条结算路径但只退役 warm 会话，保存的连接记录、凭据与 generation 都保留。

## ExecutionSupervisor

`ExecutionSupervisor`（`runtime/execution-supervisor.ts`）是 SQL 的唯一启动者：交互式 run 把结果放进 `ResultStore`，导出 stream run 把每一批交给任务拥有的 sink，两者的租约、取消、宽限与终态纪律完全相同。worker 由 supervisor 拥有而不是由消费者迭代驱动，RPC 流提前返回时从不运行资源清理。

`startRun(plan)` 先校验计划（至少一条语句；stream run 恰好一条 autocommit 语句且需要 `result.continue`），再以 `runs` 容量池（`query.maxActiveRuns`）、队列组 `runs`、`queueMax = query.maxQueuedRuns`、`waitTimeoutMs = query.queueWaitTimeoutMs` 提交；队列已满立即 `database/busy`，排队超时以 `database/busy` 终态结束。`TaskCenter` 用 `startAdmittedRun(plan)` 启动已经原子预留了 task 与 run 两个池的导出。run 状态为 `queued → running → stopping → completed | failed | cancelled`；`stopping` 只是一个请求，终态在驱动确认取消或宽限期销毁之后才发布一次。

每条语句执行前，supervisor 用租约会话的实时 `authoring` 重新切分与分类（`splitSql` / `classifySql`，切分器是 `@dsh-data-center/driver-sdk/sql`）；脚本被整体重切，任何边界、类别或风险与已批准切片不一致都是 `database/approval-stale`，语句不会被执行。续取只允许 run 的最后一条语句、且不在受管事务内、且产品声明 `result.continue`；满足时租约移交给 `ResultSourceManager`，否则游标在有界关闭后丢弃，run 以 `released` 结束。

取消分两级：`cancel()` 置 `stopping`、发 `run/stopping`、fence 租约并等待 `cancelGraceMs`；驱动未在宽限内结束则 `#forceCancel` 销毁租约并以 `destroyed` 结束。`cancelOnDetach` 的 run 在订阅者断开时自动 `cancel('client-disconnected')`。关停预算是 `cancelGraceMs + closeTimeoutMs × 2`，在同一预算内等待 worker 与终态发布。

终态不是直接写库：`#terminalize` 先把 `RunSnapshot` 发布到 `TerminalProcessor` 的 outbox，`waitForTerminal()` 只在 outbox 记录持久化后才 resolve，存储故障在处理器里重试，关停放弃等待时 promise reject。事件写入带 `seq` 的 `EventJournal`：`run/queued`、`run/started`、`statement/started`、`result/created`、`statement/completed`、`statement/failed`、`run/stopping`、`run/terminal`；`eventLogEntries` 条、`eventLogTtlMs`（终态后为 `max(eventLogTtlMs, results.ttlMs)`）的保留期内 `run/terminal` 永不被修剪，`watchRun(afterSeq)` 先订阅再读日志回放。终态 run 在 `max(eventLogTtlMs, results.ttlMs)` 之后且没有结果残留时被清扫。

## ResultStore 与 ResultSourceManager

`ResultStore`（`runtime/result-store.ts`）为每个结果保存类型化 `CellValue` 的缓冲页，每个结果带 `maxRows` 与 `maxMb` 预算，全局预算是 `results.maxTotalMb`（有效值 `min(maxTotalMb, max(32 MiB, 4 × 单结果 maxMb))`）。TTL 在创建时固定为 `results.ttlMs`，读取缓冲页从不延长它；预算满了不会驱逐其他结果，只会把当前结果截断并记录 `TruncatedReason`（`row-limit | byte-limit | total-bytes | statement-limit | not-continuable | projection`）。

`ResultSourceManager`（`runtime/result-sources.ts`）拥有 supervisor 移交的租约，并以组为单位管理续取：一个 `ResultSource` 对应一条语句，服务它的全部结果集（`CALL`、匿名块），`sourceId` 即活动结果的 `resultId`，之后的结果集在 `attach()` 时带首页入队，续取 facet 的 `next()` 在活动集耗尽时把游标推到下一个集，驱动此刻才揭示的集由 supervisor 提供的 `spawn` 创建。`fetchMore(resultId)` 只接受活动集，一次只允许一个 in-flight（否则 `database/result-busy`），源已关闭是 `database/result-source-closed`；返回的是活动集的一页加上 `related`，后者装着同一次调用里变化的兄弟集（新子集、追加页、诊断）。单次取行默认 200、至多 5000，并受剩余行预算约束。

`hasMore` 只有一个含义：续取现在就能取到更多。不可续取的数据以 `truncated: TruncatedReason[]`（`row-limit` / `byte-limit` / `total-bytes` / `statement-limit` / `not-continuable` / `projection`）表达，而不是 `hasMore`。关闭是两阶段状态机：in-flight 工作发现源已结束只记录 `endRequest` 从不 await 关闭，唯一的 close loop 先等 in-flight（宽限 `cancelGraceMs` 后 abort），再把该语句的每个结果标记关闭，最后以 `cancelGraceMs` 关游标、以 `closeTimeoutMs` 释放租约；外部 release 因此不会与正在自行结束的 fetch 死锁。结束状态为 `closed | detached | expired`，处置为 `released | destroyed | rolled-back`：关闭标签页只是隐藏，`releaseResultSource(sourceId)` 关闭整组，源空闲 `results.sourceIdleMs` 释放会话而缓冲行保留到 TTL，连接失效把源置为 `detached` 并销毁租约但保留可读字节，关停时全部 `destroyed`。失败的 run 永远不保留可续取的源，即使移交已经发生。

## TransactionManager

`TransactionManager`（`runtime/transactions.ts`）持有 Host 侧的受管事务，每条事务钉住一份 `transaction` 租约。一个 owner 至多一条事务，且必须恰好在同一 generation 上：另一个命名空间、access 模式或 revision 都是另一个目标，并发 `begin` 同一目标复用同一 promise，不同目标是 `database/tx-busy`。`begin()` 先按 manifest 的 `transaction.managed` limits 校验隔离级别与只读，再 acquire、`begin`、读 `status()` 确认 `open`；驱动在 BEGIN 之后报告的 isolation / readOnly 覆盖请求值。

租约的使用是严格的 FIFO 互斥：`checkout()` 把 permit 交给一个 run，`finish()` 归还并把 permit 直接交给下一个等待者；`commit` / `rollback` / `savepoint` / `rollbackTo` 只在没有 run 持有 permit 时被接受，否则 `database/tx-busy`。事务状态为 `active | settling | disposed | lost`。

真相是驱动的 `TransactionStatus` 判别联合 `none | open{aborted, isolation, readOnly} | ended{disposition: committed | implicit-commit | rolled-back | error-rollback | unknown, reason}`，在每条语句之后读取（成功与失败都读）：`open` 更新 aborted 标志；`committed` / `implicit-commit` 结束事务并由 run 继续以 autocommit 持有租约；`rolled-back` / `error-rollback` 同样结束；`none` 或 `unknown` 让事务 `lost` 并销毁租约。Host 从不根据 `implicitCommitKeywords` 之类推断结束。显式 `commit()` 即使在 aborted 块上也发送 COMMIT，以 `commandTag` 与 `status()` 互相印证，服务器答 `ROLLBACK` 就报告 `ROLLBACK`，两者不一致是 `database/tx-lost`。任何 settle 失败、`status()` 读取失败都走 `lose()`：事务 `lost`、等待者被拒、租约销毁，让服务器在连接关闭时回滚未提交块。空闲 `transactions.idleMs` 后由清扫以 `idle-rollback` 回滚。事件写入 `EventJournal`，类型 `tx/state`，`action` 为 `begin | aborted | commit | implicit-commit | rollback | idle-rollback | savepoint | rollback-to | lost`，`watchTransactions(afterSeq)` 回放。面向用户的操作说明见[事务与执行计划](../user/transactions-and-plans.md)。

## TaskCenter

`TaskCenter`（`runtime/task-center.ts`）负责长操作（目前只有导出）的准入、状态、事件与产物；SQL 本身作为 supervisor 的 stream run 执行，`cancel` 从不触碰租约而是通过 run。`startExport(plan)` 先把 `queued` 快照以 `schemaVersion: 2` 写入 tasks 域，再以 `tasks` 池（`tasks.maxConcurrent`）加 `runs` 池（`query.maxActiveRuns`）两个需求、队列组 `tasks`、`queueMax = tasks.queueMax`、`waitTimeoutMs = tasks.queueWaitTimeoutMs` 提交；准入失败 `database/busy`，排队超时以 `database/busy` 终态结束。任务状态为 `queued → running → stopping → succeeded | failed | cancelled | interrupted`。

导出 run 不设 run deadline（`NO_RUN_DEADLINE`），语句超时与取消照常生效，`fetchSize` 500，`cancelOnDetach: false`；每批 500 行经 `export-writer` 写进 `ArtifactStore`，字面量由 sink 在首批前拿到的会话 `dialect` 渲染。多结果集只导出第一个并在任务消息里说明。终态先发布到 outbox（`publishTaskTerminal`），`TerminalProcessor` 的 `taskTerminal` handler 再调用 `applyTerminal` 持久化并写审计，因此崩溃或存储中断不会留下内存与磁盘分裂的终态。事件类型为 `task/state | task/log | task/artifact | task/terminal`，日志环受 `tasks.logBytes` 字节限制（超出标记 `lossy`），`task/terminal` 永不修剪，`watchTask(afterSeq)` 回放。启动时 `restore()` 把 `queued` / `running` / `stopping` 的记录标为 `interrupted`，不重放 SQL。没有产物的终态任务在 `max(query.eventLogTtlMs, tasks.artifactTtlMs)` 之后被删除。每次 `task/state` 记录 `db.task.transition` 日志。面向用户的说明见[结果与导出](../user/results-and-export.md)。

## ConnectionSessions 与 pinned-browse

`ConnectionSessions`（`runtime/connection-sessions.ts`）实现 `BrowseSessionPort`，把「连接 / 断开」做成一条 Host 持有的 warm 会话。它刻意不是连接池：每连接至多一份 `pinned-browse` 租约，只被 `browse()` 的短元数据读取借用；SQL run、事务、结果游标与任务都持有各自的专用租约。所有 pin 只在内存里，`browse.idleMs` 无真实使用后过期，随进程消失。busy 状态读自 `SessionRuntime` 的租约相位，这里没有第二个 busy 标志。

`connect(connectionId, expectedRevision?)` 共享进行中的拨号 promise，解析目标后若同 generation 的 idle pin 已存在就刷新 `lastUsedAt` 并返回；否则退役旧 pin、`acquire` 新租约。`#makeRoom()` 按 `lastUsedAt` LRU 退役 idle pin 直到低于 `browse.maxPinned`，busy 的 pin 永不被抢占，全部 busy 时 `database/busy`。`browse()` 在同 generation 的 idle pin 上执行读取，驱动报告会话已失效则退役 pin；否则用一份 owner 为 `catalog` 的 `browse` 短租约并在结束后释放。清扫时若连接上还有其他租约（`leaseCountForConnection > 1`）或 pin 正忙，空闲 deadline 被续期。失效总是以 `target-invalidated` fence warm 会话，并用 epoch 让在途拨号作废。面向用户的说明见[连接管理](../user/connections.md)。

## 容量、调度与定时器

`CapacityLedger`（`runtime/capacity-ledger.ts`）是同步、原子的容量记账：每个物理会话或执行中的 worker 拥有恰好一个命名 claim 直到释放；`reserve()` 要么满足全部需求要么一个也不占，`limit` 取同一池多次需求的最小值。`WorkScheduler`（`runtime/work-scheduler.ts`）是交互 run、导出任务与会话获取共用的唯一准入队列：队列组（`runs`、`tasks`、`connection:<id>`）轮转服务，后台组填满不会饿死交互 run；排队超时、取消与关停丢弃都以 `discard(reason)` 恰好通知一次，`manualCompletion` 的工作项由所有者在资源关闭时 `finish(id)`；空的 `connection:<id>` 组被修剪，长时间运行的 Host 不会累积。`diagnostics` 视图暴露各池使用量、运行与排队数、结果源数、活动事务与 generation 列表。

`RuntimeEnvironment`（`runtime/environment.ts`）注入时钟、id 源、随机、`RuntimeScheduler`、`CapacityLedger` 与 logger；生产用系统实现，测试注入虚拟时间与 id 序列。`DeadlineScheduler`（`runtime/deadline.ts`）是运行时层唯一的原生定时器所有者：定时器 `unref`、`dispose` 时清空，`race()` 在 deadline 触发 `onTimeout` 让持有物理资源的调用方 abort 并销毁而不是只停止等待；Node 会把更长的延迟钳到 1 ms，因此 `MAX_TIMER_MS` 以上的请求等于「不设 deadline」。规则 R20 禁止 Host 应用 / 运行时代码使用 `Date.now`、原生 `setTimeout` / `setInterval` 或 `AbortSignal.timeout`。

## 清扫与关停

`RuntimeKernel` 每秒 `sweep()` 一次，重入调用被跳过，驱动慢关不会在自身后面堆积：凭据 intent 恢复 → pin 空闲过期 → 编辑预览过期 → 结果 TTL 过期（并释放对应源）→ 源空闲释放 → 事务空闲回滚 → run 日志修剪与终态 run 清理 → 过期产物删除与终态任务清理。

`shutdown()` 按固定顺序并且每一步都有界：停止接收新工作 → supervisor 与 taskCenter 取消并等待 worker 与终态发布 → `TerminalProcessor` 排空 outbox → 结果源、事务、pin 关闭 → `SessionRuntime` 排空并销毁剩余租约、重试 zombie、`JdbcRegistry.close()` → 偏好与审计 flush → 取消订阅 → 关闭存储域 → `environment.dispose()` → 记录 `db.shutdown.done`。`open()` 时任一步失败都会对已构造的 kernel 执行同样的关停再抛出。

## 限额一览

下表列出 `host/config.ts` 里 `CONFIG_RANGES` 声明、运行时实际读取的全部键；`[min, max, default]` 的完整表与热配置写入方式见[RPC、审计与事件流](./rpc-and-events.md#热配置)。

| 配置键 | 默认 | 范围 | 运行时用途 |
|---|---|---|---|
| `connections.connectTimeoutMs` | 15 000 ms | 1 000–120 000 | `ProductRuntime.connect()` 的 deadline |
| `connections.closeTimeoutMs` | 3 000 ms | 100–30 000 | `session.close()` 的 deadline；超时即 zombie；参与 execute 守卫与关停预算 |
| `query.statementTimeoutMs` | 60 000 ms | 100–3 600 000 | 单语句 deadline；`use()` 默认 deadline；BEGIN / COMMIT / ROLLBACK / SAVEPOINT 的 deadline |
| `query.runTimeoutMs` | 300 000 ms | 1 000–3 600 000 | 整个 run 的 deadline；导出 run 不设 |
| `query.cancelGraceMs` | 5 000 ms | 100–30 000 | 取消请求到强制销毁的宽限；游标关闭 deadline；源关闭等待 in-flight 的宽限 |
| `query.maxActiveRuns` | 8 | 1–64 | `runs` 容量池 |
| `query.maxQueuedRuns` | 16 | 0–256 | run 队列上限 |
| `query.queueWaitTimeoutMs` | 10 000 ms | 100–120 000 | 等待 run 槽位或会话槽位的上限，超时 `database/busy` |
| `query.maxSessionsPerConnection` | 4 | 1–32 | 每连接会话池 `connection:<id>` |
| `query.maxOpenSessions` | 32 | 1–256 | 全局 `sessions` 池 |
| `query.eventLogEntries` | 2 048 | 128–16 384 | run / 事务 / 任务 / 控制面日志的条数上限 |
| `query.eventLogTtlMs` | 30 min | 1 min–24 h | 日志 TTL；参与 run 与任务的保留期 |
| `browse.idleMs` | 15 min | 1 min–24 h | pinned-browse 空闲过期 |
| `browse.maxPinned` | 4 | 1–16 | 全局 pin 上限，超出按 LRU 退役 |
| `transactions.idleMs` | 5 min | 30 s–1 h | 事务空闲自动回滚 |
| `results.ttlMs` | 30 min | 1 min–24 h | 结果缓冲 TTL，创建时固定 |
| `results.sourceIdleMs` | 5 min | 30 s–1 h | 结果源空闲释放 |
| `results.maxTotalMb` | 16 384 | 32–65 536 | 全局结果字节预算 |
| `tasks.maxConcurrent` | 2 | 1–16 | `tasks` 容量池 |
| `tasks.queueMax` | 16 | 0–256 | 任务队列上限 |
| `tasks.queueWaitTimeoutMs` | 10 000 ms | 100–120 000 | 等待任务槽位的上限，超时 `database/busy` |
| `tasks.logBytes` | 256 KiB | 16 KiB–4 MiB | 任务事件日志字节上限 |
| `tasks.artifactTtlMs` | 24 h | 1 min–7 d | 产物 TTL；参与任务保留期 |
| `tasks.artifactMaxMb` | 1 024 | 1–16 384 | 单个产物上限 |
| `tasks.artifactTotalMb` | 5 120 | 64–65 536 | 产物总量（已提交 + 已预留） |

## 相关页面

- [架构概览](./README.md)
- [存储域](./storage-domains.md)
- [RPC、审计与事件流](./rpc-and-events.md)
- [事务与执行计划](../user/transactions-and-plans.md)
- [结果与导出](../user/results-and-export.md)
- [连接管理](../user/connections.md)
