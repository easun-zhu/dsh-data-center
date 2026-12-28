# 存储域

本页描述 Host 持久化的全部内容放在哪里、以什么版本写入、如何保证一致性，以及哪些旧数据被刻意不再读取。运行时状态（run、结果、游标、事务、租约、指标）从不持久化，重启后非终态任务被标为 `interrupted`；这些机制见[受管运行时与会话](./runtime-and-sessions.md)，outbox 终态如何驱动审计见[RPC、审计与事件流](./rpc-and-events.md)。

## 目录

- [四个域](#四个域)
- [打开域](#打开域)
- [聚合、revision 与 outbox](#聚合revision-与-outbox)
- [凭据](#凭据)
- [连接导入导出文件](#连接导入导出文件)
- [controlState.drivers](#controlstatedrivers)
- [磁盘上的文件](#磁盘上的文件)
- [存储边界](#存储边界)
- [相关页面](#相关页面)

## 四个域

四个域都在 `packages/data-center/src/host/storage/spec.ts` 里用 `defineDomain` 声明，版本均为 2，`layout: 'per-record'`，每张表用 `domainTable` 绑定一个声明了 `schemaVersion` 的 zod schema（规则 R8）。

| 域 | `version` | 表 | `invalidRecords` | 里面放什么 |
|---|---|---|---|---|
| `dsh_data_center_control` | 2 | `state`（键 `state`） | 默认（严格） | `ControlStateRecord`：`connections`、`policy`、`bindings`、`credentialIntents`、`drivers`（JDBC 配置与 Java 设置）、`outbox`、`nextOutboxSeq` |
| `dsh_data_center_workspace` | 2 | `state`（键 `state`） | 默认（严格） | `WorkspaceStateRecord`：`document`（标签页 / 目标 / 布局）、`preferences`、`outbox`、`nextOutboxSeq` |
| `dsh_data_center_history` | 2 | `entries` | `'backup-and-skip'` | `HistoryRecord`，带结构化 `ErrorInfo`；可丢弃的展示数据，一条坏的开发期记录被移到一旁而不是阻止 Host 打开 |
| `dsh_data_center_tasks` | 2 | `tasks` | 默认（严格） | `PersistedTaskRecord`（`TaskView` + `schemaVersion: 2`），终态 `error` 可携带驱动的结构化 `details` |

记录的 `schemaVersion` 跟随域版本：control 2、workspace 2、history 2、task 2。
嵌入的 `WorkspaceDocument` 与 `WorkspacePreferences` 以及 `policy`、`drivers`、`SessionBindingSetRecord` 带各自的 `schemaVersion: 1`；outbox 行也是 `schemaVersion: 1`。连接记录只校验产品中性的信封（`driverId / productId / options / secretBindings → credentialKeys / revision / …`），驱动缺失从不阻止 control 域打开。

## 打开域

`RuntimeKernel.open()` 要求 `ctx.storageDomain` 存在，然后调用 `openDataCenterDomains(storageDomain)`，后者按 control → workspace → history → tasks 的顺序对每个 spec 执行 `storageDomain.open(spec)`，得到带 `table(name)` 的 `DataCenterDomain`；`typedTable<V>()` 只是给表访问一个类型，不把表名泄漏到应用代码。任一域打开失败时已打开的域按相反顺序关闭再抛出，kernel 对半初始化状态执行整体关停。`DataCenterStores.close()` 同样按相反顺序关闭并报告第一个失败。

## 聚合、revision 与 outbox

control 与 workspace 各是单记录的版本化聚合：存储域库只提供单键原子写而不提供跨键事务，所以整个域的状态放在一条 `state` 记录里，聚合变更与它发出的 outbox 行在同一次 `put` / `update` 里落地。崩溃只能暴露「都没有」或「都有」，永远不会出现已提交的聚合配一条缺失的事件。`StateUnitOfWork`（`storage/state-unit-of-work.ts`）把每次 `transact()` 串行化在一条 promise 链上，写入前用 schema `parse` 校验结果，提交后通知订阅者，`flush()` 等待链尾。

`DurableOutbox`（`storage/outbox.ts`）是存放在同一条聚合状态里的有序持久 outbox：`append()` 分配 `seq` 并追加，`ack()` 删除，`fail()` 记录 `attempts`、`nextAttemptAt` 与截断到 500 字符的 `lastError`；投递是至少一次，handler 必须幂等，记录只在 handler 成功后移除。`TerminalProcessor`（`host/terminal-processor.ts`）按 control、workspace 两条 lane 依次排空，每个 handler 有 30 s deadline，失败以 50 ms 起步、上限 5 s 的指数退避重试，成功后把一条 `ControlInvalidationEvent` 追加到可回放的日志。终态走的是「先入 outbox」：`publishRunTerminal` / `publishTaskTerminal` / `publishCatalogInvalidated` / `publishCredentialChanged` 只在 outbox 记录持久化后 resolve，写入失败在注入的调度器上重试，关停放弃时 reject，于是调用方永远不会看到一个未被持久记录的终态。

control 域的 outbox 事件为 `connection.saved`、`connection.deleted`、`credential.changed`、`binding.changed`、`policy.changed`、`catalog.invalidated`、`run.terminal`、`task.terminal`；workspace 域只有 `workspace.changed`。它们在 kernel 里绑定的 handler 是：保存 / 删除连接 → 失效该连接的 generation 并删除过时凭据键；凭据变更 → 审计 + 失效引用它的连接；目录失效 → 丢弃目录缓存；run 终态 → 写历史、审计、通知目录；任务终态 → `TaskCenter.applyTerminal` 持久化并审计。

乐观并发靠 revision + CAS：`ConnectionRepository.replace()`、`PolicyRepository.update()`、`BindingRepository.replace()`、`WorkspaceRepository.update()` 都要求 `expectedRevision` 等于当前值，否则 `database/revision-conflict`（`details` 带 `expectedRevision` / `currentRevision`）；新记录必须是 revision 1，替换必须恰好加一；重复创建是 `database/already-exists`。删除连接会级联删除引用它的绑定并在同一次写里为每个变化的 session 追加 `binding.changed`。

仓储全部在 `storage/repositories.ts`：`ConnectionRepository`、`PolicyRepository`、`JdbcRepository`、`BindingRepository` 走 control 单元工作；`WorkspaceRepository` 走 workspace 单元工作；`HistoryRepository` 直接读写 `entries`，追加后按键裁剪到 `HISTORY_LIMIT = 500`，`historyIdForRun()` 让 outbox 重投递时覆盖同一行；`TaskRepository` 直接读写 `tasks`。

## 凭据

密钥值从不进入连接记录、options、日志或审计。Host 只通过 `CredentialStorePort`（`storage/credentials.ts`）接触 DSH 的 credentials 服务：`readRecord` / `modifyRecord` / `deleteRecord` 三个记录 API，加 `resolve(ref)` 读取环境引用；挂载的服务缺少记录 API 时是 `database/credentials-api-incompatible`，从不把 record 绑定改名成引用。

记录键的语法是 `dsh-data-center/c<sha256(connectionId)[:32]>-<slot>`：scope 段固定为 `dsh-data-center`，id 段由不可变的连接 id 与槽名派生，从不来自显示名。槽名被折成小写连字符形式，空槽名用 `secret`。连接记录的 `credentialKeys` 记录每个槽当前指向的键，`credentialKeyFor()` 优先用它，没有则回退到稳定键（staged 键引入之前的记录仍用它）。

替换凭据走一条不会留下半成品的安全链：每个新值先写入一个带 nonce 的 staged 键 `dsh-data-center/c<sha256(connectionId)[:20]>-<slot>-<nonce>`；写外部存储之前先把 `CredentialIntentRecord`（列出新键）持久化到 control 域的 `credentialIntents`；随后一次聚合写发布新的连接记录，原子地把全部槽切换到新键并移除 intent；旧键只由提交后的 outbox 删除（`connection.saved` 事件携带 `obsoleteCredentialKeys`）。进程在任何一步崩溃，下一次启动的 `recoverCredentialIntents()`（`kernel.open()` 与每秒 `sweep()` 都调用）会删除 intent 里从未被引用的键。更改驱动、产品或 options 不会把记录凭据带到另一个端点：只有端点未变且该槽原本就是 record 绑定时才沿用旧键。

`SecretBinding` 只有两种：`{ kind: 'record' }` 与 `{ kind: 'env', ref }`。`resolveSecrets()` 对 record 槽读记录，对 env 槽读 `resolve(ref)`；必需槽缺失是 `database/secret-missing`，`allowMissing` 只在编辑表单等场景使用。记录绑定永不回退到猜测的环境名。进程内 `secretFingerprint()` 用随机密钥的 HMAC 计算，只用于目标相等性与轮换检测，从不作为公共标识。Client 侧的 `planSecrets` / `secretSlotIssues`（`client/workbench/helpers.ts`）决定表单送出哪些槽，未触碰的 env 绑定不会被丢弃。

## 连接导入导出文件

`exportConnections()` 产出 `ConnectionsExport`：`format: 'dsh-data-center/connections'`，`version: 3`，每项只有 `name`、`driverId`、`productId`、`options`、`secretSlots`（槽名列表）、`readOnly`、`environment`、`color`。文件里没有密钥值、record 绑定或环境引用。`importConnections(file, { overwrite })` 返回 `{ imported, skipped }`，每条跳过带 `driver-missing | product-missing | invalid | duplicate-name` 之一的原因；`overwrite` 替换同名连接并提升 revision，旧 generation 随之排空。面向用户的操作见[连接管理](../user/connections.md)。

## controlState.drivers

JDBC 驱动配置与全局 Java 设置持久化在 control 域的 `drivers` 字段（`JdbcDriversState { schemaVersion: 1, java, jdbc: JdbcDriverConfig[] }`），由 `JdbcRepository` 在同一个 control 单元工作里读写；这条记录在 JDBC 设置出现之前写入时按默认值读回，`update()` 不追加 outbox 事件，因为设置弹框在每次变更后重读整份状态。`JdbcRegistry.replay()` 在 `kernel.open()` 末尾按保存的配置重新注册而不启动 JVM，jar 变化或缺失的条目标为「需要重新确认」。JVM 分组键由 `JvmManager` 从配置派生，从不存储。JDBC 的信任链与 sidecar 设计见[JDBC 桥接](../drivers/jdbc-bridge.md)。

## 磁盘上的文件

除存储域外，Host 只在 dsh 数据目录下写三类文件，根路径来自 `ctx.get('dshHomePath')('storages', …)`，拿不到时回退到系统临时目录下的隔离目录。

| 路径 | 内容 | 生命周期 |
|---|---|---|
| `storages/dsh_data_center_tasks/artifacts/` | 导出产物：先写 `*.tmp`，再原子改名为最终文件 | TTL `tasks.artifactTtlMs`；`committed + reserved ≤ tasks.artifactTotalMb`；启动时恢复孤儿 `*.tmp` |
| `storages/dsh_data_center_tasks/audit.jsonl` | append-only 审计日志，每行一条 `AuditRecord` | 达到 64 MiB 时轮转为 `audit.jsonl.1`，只保留一代 |
| `storages/dsh_data_center_jdbc/<digest>/` | 受信 JDBC jar 的内容寻址快照，JVM `-cp` 只引用这里 | 卸载驱动时随记录一起删除；重启只校验快照，从不回退到用户路径 |

## 存储边界

运行时只打开上面四个域。没有读取旧 `dsh_data_center` 域的代码（规则 R9 禁止该字面量），不读 `version` 不是 3 的连接导出文件，不读 `DC_DB_*` 凭据引用；项目政策是不写迁移器，不兼容的变更直接提升域版本或开新域，开发期数据带理由丢弃。安装前请自行移除旧域并手动退役已知的旧凭据。兼容性政策全文见[兼容性](../development/compatibility.md)。

## 相关页面

- [架构概览](./README.md)
- [受管运行时与会话](./runtime-and-sessions.md)
- [RPC、审计与事件流](./rpc-and-events.md)
- [连接管理](../user/connections.md)
- [JDBC 桥接](../drivers/jdbc-bridge.md)
- [DETAIL.md](../../packages/data-center/docs/DETAIL.md)
