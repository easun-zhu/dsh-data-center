# 安全与信任边界

本页说明 dsh-data-center 把什么当作可信、秘密存在哪里、谁能调用什么、Agent 的写操作要经过哪些门，以及 JDBC jar 与本地 DriverPack 这两种「任意代码」怎样被引入。运行时细节见[受管运行时与会话](./runtime-and-sessions.md)，审计记录的形态见 [RPC、审计与事件流](./rpc-and-events.md#审计)，工具契约见[Agent 工具与预设](./agent-tools-and-preset.md)。

## 目录

- [信任模型一句话](#信任模型一句话)
- [凭据](#凭据)
- [Remote 只接受 owner 与审计](#remote-只接受-owner-与审计)
- [审批门与 fail-closed 策略](#审批门与-fail-closed-策略)
- [只读强制与对比连接](#只读强制与对比连接)
- [结果有界](#结果有界)
- [JDBC jar 的信任链](#jdbc-jar-的信任链)
- [本地 DriverPack 导入](#本地-driverpack-导入)
- [磁盘上的数据](#磁盘上的数据)
- [明确不做的事](#明确不做的事)
- [相关页面](#相关页面)

## 信任模型一句话

只有 owner（工作台的浏览器 peer）能直接调 Remote；Agent 只能经四个 `db_*` 工具，每次写都过「策略 → 冻结清单 → DSH 审批卡 → 一次性消费 → 运行时前守卫」这一条链；秘密只存在于 DSH 的凭据服务，任何数据库返回的内容都是数据而非指令；任何会在 Host 上执行代码的东西（JDBC jar、本地 DriverPack）都要经 owner 明确信任并走一次性 ticket。

## 凭据

秘密值从不进入连接记录、options、日志或审计。连接记录上每个秘密槽只有 `SecretBinding`：`{ kind: 'record' }`（值在 DSH 凭据服务里）或 `{ kind: 'env', ref }`（显式环境变量引用，经 `readReference(ref)` 读取，在工作台只读）。`host/storage/credentials.ts` 定义窄端口 `CredentialStorePort`，生产适配器 `DshCredentialStoreAdapter` 只用 `ctx.get('credentials')` 的记录 API（`readRecord` / `modifyRecord` / `deleteRecord`），缺任一方法即 `database/credentials-api-incompatible`，fail-closed，从不改名引用。

记录键遵循 DSH 的 `<scope>/<id>` 文法：`dsh-data-center/c<sha256(connectionId)[:32]>-<slot>`，只由不可变的连接 id 与槽名派生。轮换秘密时先写到带 nonce 的暂存键 `dsh-data-center/c<sha256(connectionId)[:20]>-<slot>-<nonce>`，再发布新的连接记录原子地切换 `credentialKeys[slot]`，提交后经 outbox 删除旧记录；早于暂存键的记录仍用稳定键（`credentialKeyFor` 回退）。解析时 `resolveSecrets` 把值放进内存只用于建立连接，并算 `secretFingerprint` 供 generation 比对；Agent 工具的清单里 `definition.secrets` 冻结为空，明文从不等待审批。域与聚合的写法见[存储域](./storage-domains.md#凭据)。

## Remote 只接受 owner 与审计

`DatabaseRemoteBase.caller()` 要求 `invocation.peer.principal.kind === 'owner'`，否则 `database/permission-denied`（「Agents use the database tools」）；返回的 actor 是 `{ kind: 'user', id: 'owner' }`。每次 RPC 生成 `traceId`，经 `AsyncLocalStorage` 贯穿 run / task / 事务事件、审计与日志，并随错误 `details.traceId` 回到 Client。

`shared/api.ts` 的 `ROUTES` 里 29 条声明了 `audit`（驱动加载 / 卸载、连接增删改测与导入导出、会话 kill、事务提交 / 回滚 / savepoint、explain、表编辑应用、运行时限额、脚本写入、AI 策略、会话绑定、导出任务与产物），Remote 层在成功、失败、拒绝、取消时各写一条记录：actor、action、outcome、耗时、错误类别、有界 detail。detail 只保留标识符、标签与毫秒限额（键名匹配 `id` / `Id` / `Ms` / name / kind / role / format / analyze / action / path / digest / version），从不进入 `sql` / `options` / `secrets` / `secretBindings` / `clearSecrets`，深度 4 层、最多 32 个字段、单值截断。审计日志是 append-only JSONL，位于 DSH home 下的 `storages/dsh_data_center_tasks/audit.jsonl`，64 MiB 轮转；写入失败只记 warn，不影响请求。

## 审批门与 fail-closed 策略

四个工具的完整契约见[审批门](./agent-tools-and-preset.md#审批门)；这里只列安全性质：

- 目标只来自 Host 为会话记录的绑定：模型只能按名字选已绑定的连接，命名空间来自绑定记录，未绑定或没绑定时 `permission-denied`；actor 必须是 Host 持有的 agent 身份。
- 策略在审批之前判断，关着的类别直接 `policy-denied`；`unknown` 与 `transaction` 都映射到默认关的 `allowOther`，映射表里没有的类别同样被拒，没有任何「默认允许」路径。
- 审批 = `tools/pre-execute` 冻结的清单（目标、绑定、策略版本、SQL 切片、`maxRows`、digest），工具体按 `agentId + callId` 一次性消费并重新 prepare 比对 digest；任何漂移 `approval-stale`，没有清单 `approval-required`。工具体不读原始参数，只执行冻结的 SQL。
- `ask` 交回 DSH 的标准审批；无论 DSH 怎么裁决，工具体没有把拒绝当成批准的路径，会话审批策略 `never` 的会话同样只能得到拒绝。
- `AgentExecutionGuard` 在进入运行时前再核一次绑定角色、策略 revision 与 generation。
- 对比绑定（comparison）解析为 `access: 'read-only'`，`db_execute` 对它直接拒绝；对比绑定要升为主绑定必须先解绑再显式重绑（`host/application/bindings.ts`）。

## 只读强制与对比连接

`ConnectionResolver` 把 `record.readOnly || bindingRole === 'comparison'` 解析成 `scope.access = 'read-only'`。只读在三层生效：

| 层 | 做什么 |
|---|---|
| Host 策略层 | `query.startRun` 对 `read-only` 目标调用 `assertReadOnlyAllowed(slices)`；表编辑（`edit.ts`）与 `session.kill` 直接拒绝 |
| 驱动 probe 事实 | `readOnlyEnforcement: 'server'` 或 `'policy-only'`：MySQL `SET SESSION TRANSACTION READ ONLY` 并回读 `@@session.transaction_read_only`；PostgreSQL 读 `transaction_read_only`；SQLite 以只读方式打开；JDBC 中 Connector/J 等服务端强制预设的只读访问为 `server`，Oracle JDBC 因 `Connection.setReadOnly` 只是提示而为 `policy-only`；原生 Oracle 恒为 `policy-only`，只靠 Host 策略层 |
| 物理会话 | 每个 `read-only` 对比绑定有自己的物理会话，与主连接的会话并存 |

`session.kill` 还拒绝结束工作台自己的会话（`candidate.self === true`），只读连接不能结束任何会话。任务与产物的读取、取消、下载经 `assertOwner` 限定在该任务的 owner。

## 结果有界

`db_read` 每个结果集 ≤ `maxRows`（硬上限 500，默认 200，模型只能往下调）；`clipCellForTool` 把单元格限制在 2,048 字符：文本截断加省略号，bytes / json / array 超限变成带尺寸的 opaque 摘要，`-0` 归一为 `0` 以保持无损 JSON；每条语句最多 100 条诊断给模型。这些上限低于工作台自己的用户偏好（`fetchSize` / `maxRows` / `maxMb`），目的是不让一张宽表或一个长 TEXT 列撑爆上下文。`db_inspect` 的对象列表 ≤ 2000。

## JDBC jar 的信任链

JDBC 驱动 jar 是任意代码：一旦被 JVM 加载就以用户权限运行。`host/application/jdbc-drivers.ts` 的 `JdbcRegistry` 与 `driver-jdbc` 的 `jar-inspect.ts` 把引入分成几步，每一步都以上一步的产物为输入：

| 步骤 | 做什么 | 不做什么 |
|---|---|---|
| 识别 `inspectJdbcDriver` | 对每个 jar 算 SHA-256，读 `META-INF/services/java.sql.Driver` 与 `META-INF/MANIFEST.MF`，列出预设期望的驱动类与版本；把结果复制到 ticket 私有的暂存目录 | 不加载任何类 |
| 信任 | owner 在驱动弹框里看到候选后确认 | 没有确认就没有后续 |
| 试加载 `testJdbcDriver` | 在一次性 JVM 里加载所选驱动类；ticket 对随后的保存仍有效 | 不碰持久配置 |
| 保存 `saveJdbcDriver` | 消费 ticket，把 jar 复制到内容寻址的快照目录并重算哈希，持久化配置到 `controlState.drivers`，再注册为 `source.kind === 'jdbc'` 的外部包 | 从不再读用户可变路径 |

ticket 一次有效、60 秒过期、绑定 JAR digest 与驱动类、绑定发起的 owner（`sameOwner`）；消费发生在第一个 `await` 之前，所以即使保存失败也不能重放。快照复制写到临时文件、重新哈希、原子改名；已存在的文件重新哈希而不是按大小信任。运行时只打开持久化的可信快照，从不回到用户可变的源路径。重启时重放 `controlState.drivers`：jar 变化（digest 不符）的配置标为「需要重新确认」并保持未注册，直到重新识别与保存；快照缺失或损坏的配置同样不自动修复。不再被引用的快照目录在下次保存时清理。一个 JVM 内每个驱动类只加载一次。

Java 运行时探测（`driver-jdbc` 的 `java-detect.ts`）按「用户指定目录 → `JAVA_HOME` → `PATH` 上的 `java` → 平台常见安装目录」的顺序找 `bin/java`，要求 `java -version` 报 11 或更高；命令无 shell 运行（`execFile`）并带超时，不缓存，每次按需重验。sidecar 设计见 [JDBC 桥接](../drivers/jdbc-bridge.md#信任链)。

## 本地 DriverPack 导入

从目录导入的 `node-pack` DriverPack 是任意 Node 代码，且以插件权限运行；这是明确的信任决定，不是沙箱。`host/application/connections.ts` 的流程：

1. 「检查」`inspectExternalDriver(path)`：只读地读目录的 `package.json`，要求有纯 JSON 的 manifest（`dshDataCenter.manifest` 内联，或 `dshDataCenter.manifestFile` 指向根目录下的文件），算内容 digest，发一张 ticket（`EXTERNAL_DRIVER_TICKET_TTL_MS` 60 秒，绑定 owner）。没有静态 manifest 的旧式包在检查阶段就被拒绝，没有回退。
2. 「加载」`loadExternalDriver`：消费 ticket（第一个 `await` 之前删除，不可重放），核对过期、owner、规范化路径与重算的内容 digest；把包复制到内容寻址目录后再 `import()`，所以修过的文件与卸载 / 重载不会复用旧的 ESM 模块 URL；导出的 contribution 必须与 manifest 一致，再 `catalog.registerExternal(contribution, { kind: 'node-pack', path, digest })`。

没有 ticket 就没有代码执行（`approval-required`）。两条路由都声明审计（`driver.inspect` / `driver.load`）。卸载 `unloadExternalDriver` 只针对 `node-pack`，由内核的驱逐处理器关闭其会话。驱动包的总览见[驱动](../drivers/README.md)。

## 磁盘上的数据

插件在 DSH home 下写入的东西如下；存储域的记录形态见[存储域](./storage-domains.md#磁盘上的文件)。

| 内容 | 位置 | 保留 |
|---|---|---|
| 四个存储域（控制面 / 工作区 / 历史 / 任务） | `storages/dsh_data_center_control` · `_workspace` · `_history` · `_tasks` | 随 profile；连接记录不含秘密，历史与任务按各自限额清理 |
| 导出产物 | `storages/dsh_data_center_tasks/artifacts/` | TTL `tasks.artifactTtlMs`，总量受 `tasks.artifactTotalMb` 约束 |
| JDBC 可信 jar 快照 | `storages/dsh_data_center_jdbc/<digest>/<name>` | 被配置引用期间保留；卸载驱动时随记录删除，不再引用的目录在下次保存时清理 |
| 审计日志 | `storages/dsh_data_center_tasks/audit.jsonl` | append-only，64 MiB 轮转 |
| 秘密 | DSH 凭据服务，不在插件目录里 | 由 DSH 管理；轮换后旧记录经 outbox 删除 |

## 明确不做的事

- 不做通用连接池：一次租约一条专用物理会话。
- 不做不受信第三方 DriverPack 的沙箱：本地导入的包以插件权限运行，信任决定由你做；只导入你自己或可信来源的包。
- 不做「影响行数超过 N 就停」的保护：无 WHERE 的 `UPDATE` 靠审批卡摘要让你看清，批准后就会全跑。
- 不做会话审批策略的绕过：`never` 就是拒绝，插件不提供「视为已批准」的路径。

## 相关页面

- [架构概览](./README.md)
- [Agent 工具与预设](./agent-tools-and-preset.md)
- [RPC、审计与事件流](./rpc-and-events.md)
- [存储域](./storage-domains.md)
- [JDBC 桥接](../drivers/jdbc-bridge.md)
- [连接管理](../user/connections.md)
