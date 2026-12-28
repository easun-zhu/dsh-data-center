> **历史记录** · 原文件 `docs/数据库管理插件-开工前修正验收.md`（开工前修正验收：六个阻塞项 + 三项已采纳约束 + v0.4 复核修订）· 首次提交 2026-12-18 · 状态：验收记录（已完成）
> 本文冻结，不再更新；当前契约见 [发布验证流程](../release-verification.md)。索引：[设计记录](../../design/README.md) · [验证记录](../README.md)。

> **历史文档（v1 / 0.2.0-m4）**：仅记录当时的架构、功能与验证，不是 v2 的规范或接口依据。v2 以 README.md 与 [架构改造方案](./dsh-data-center-架构改造方案.md) 为准。

# 开工前修正验收：六个阻塞项 + 三项已采纳约束 + v0.4 复核修订

> 日期：2026-12-17（v0.3 原稿）／2026-12-17（v0.4 复核修订）。对应 [架构评审 v0.3](./数据库管理插件-架构评审-v0.3.md) 的六个开工前修正项、随后采纳的 P1/P2/P4，以及 [v0.3 复核](./数据库管理插件-v0.3复核.md) 提出的 P0/P1/P2 修订；与 [总体设计 v0.4](./数据库管理插件-总体设计.md) 一致。
> 本次不安装插件、不改 DSH profile，也不宣称 S0 已通过。这里交付的是**不依赖 DSH 与数据库驱动的领域约束参考实现及自动化测试**，作为 S0/M0 的实现底稿和验收基线。
> **原型隔离**：这些参考实现和测试全部在 `prototype/preflight/`，不属于正式产品源码。仓库根目录只有 `docs/` 与 `prototype/`；是否、何时把其中契约迁入正式 M0，等 S0 通过后另行决定。

## 1. 结果

用 Node `24.22.3` 的 TypeScript 类型剥离和内置 `node:test` 运行，**68 个测试全部通过**（v0.3 原稿 56 个 + 复核修订新增 12 个）：

```powershell
Set-Location prototype/preflight
node --test --experimental-strip-types test/domain/*.test.ts
```

当前环境 PATH 里没有可直接调用的 `node` 时，用安装包附带的 Node（`$env:DSH_NODE_EXECUTABLE`，设 `ELECTRON_RUN_AS_NODE=1`）在 `prototype/preflight` 下执行同一命令。测试不依赖网络、不安装第三方包，也不连接真实数据库。

### 1.1 评审修正项（v0.3 原稿，保留）

| 修正项（评审编号） | 原问题 | 已落地的修正 | 可执行证据 |
|---|---|---|---|
| 1 · R1（调用者） | `origin` 由请求决定；手动不限等于可被冒充 | `authorization.ts`：只有 owner peer 能创建 owner 调用者，工具身份只从 Host 上下文取得；调用者对象用 WeakSet 标记，普通 JSON 伪造无效；禁止工具参数携带 `origin` / `connectionId` / `sessionId` / `agentId` / `txId`；会话绑定后不可改 | [authorization.test.ts](../prototype/preflight/test/domain/authorization.test.ts) |
| 3 · R1（分类边界） | 分类器被当作安全授权 | `sql-risk.ts`：分类仅产出**保守风险标签**；未知语法归 `other`；数据修改型 CTE 不当 SELECT；`SELECT … FOR UPDATE` / `INTO OUTFILE` / `EXPLAIN ANALYZE` / `CALL` 等明确标风险 | [sql-risk.test.ts](../prototype/preflight/test/domain/sql-risk.test.ts) |
| 4 · R3 | 实时 AI 开关放 `Config` | `policy.ts`：`PolicyService` 独立持有不可变策略快照，经注入的 `PolicyRepository` 持久化，每次成功修改递增 revision；仅 owner 能改；持久化失败时不更新内存快照 | [policy.test.ts](../prototype/preflight/test/domain/policy.test.ts) |
| 5 · R4 | 有界返回与任意分页没有内存模型 | `result-store.ts`：Host 有界结果仓同时受单结果行数、单结果字节、全局总字节上限约束；到限就拒绝保留后续行并给 `stop/truncated/reason`；`page` 只能读已缓冲块；TTL 清理并回收总额度 | [result-store.test.ts](../prototype/preflight/test/domain/result-store.test.ts) |
| 6 · R5 | `txId` 持久化、手写 BEGIN 泄漏池连接、AI 共享人工事务 | `tx-leases.ts`：事务是运行期 `TxManager` 租约，绑定 owner + 一条连接；提交/回滚失败或驱动仍报事务未结束时销毁连接而非归池；关 tab/超时/卸载显式回滚；`releaseAfterRun` 在自动提交结束归还前校验并清理未结束事务 | [tx-leases.test.ts](../prototype/preflight/test/domain/tx-leases.test.ts) |
| 7 · P1（`engine + flavor`） | 按商业产品平铺会产生两套近似适配器 | `product-profile.ts`：只定义 `mysql / postgres / sqlite / oracle` 四个引擎适配器；`flavor` 仅选原生或 OceanBase 能力配置 | [product-profile.test.ts](../prototype/preflight/test/domain/product-profile.test.ts) |
| 8 · P2（工具面） | `db_query` 语义既像读又能写；工具允许模型选其它连接 | `tool-surface.ts`：只认 `db_inspect / db_read / db_explain / db_execute`；严格参数白名单；读只能走 `db_read`，写只能走 `db_execute` | [tool-surface.test.ts](../prototype/preflight/test/domain/tool-surface.test.ts) |
| 9 · P4（表数据编辑） | 网格编辑若无稳定行标识，会误改多行或无法安全提交 | `table-edit.ts`：可编辑性判定（主键优先，否则 owner 确认的真实唯一且全非空键）；参数化变更预览；UPDATE/DELETE 以原行全部列做乐观匹配；`applyTableEditPreview` 在一个事务内执行，影响行数不为 1 即整批回滚 | [table-edit.test.ts](../prototype/preflight/test/domain/table-edit.test.ts) |

### 1.2 复核修订项（v0.4）

| 修订项（复核编号） | 原问题 | 已落地的修正 | 可执行证据 |
|---|---|---|---|
| 2 · R2（重写） | `PreparedRunStore` 用 id / TTL / 消费记录模拟跨调用审批，但 DSH 的 `allowed-once` 本就绑定一次工具调用 | `prepared-run.ts` 改为纯函数：`prepareRun` 产出冻结清单 + SHA-256 摘要 + 本地化 `displayReason`（目标连接、每条语句、风险标记）；`requireConfirmable` 处理会话策略 `never`；`settleApproval` 只放行 `allowed-once`；`assertPreparedRunUnchanged` 在执行前比对事实与摘要。**无状态、无 store** | [prepared-run.test.ts](../prototype/preflight/test/domain/prepared-run.test.ts)：冻结快照、伪造清单必败、事实变更即 stale、`never` 策略明确报错、三种非放行结果各自的错误文本 |
| P0-1 字符串转义 | 分词器对所有方言把 `\'` 当转义，标准字符串下的 `SELECT 'C:\'; DROP TABLE t; …` 被判成单条只读 | `sql-risk.ts`：`AnalyzeOptions.stringEscapes` 由连接的 `EffectiveCapabilities` 传入（`backslash / standard / unknown`）；`unknown`（默认）下字符串里出现反斜杠即 `split-error`；PG `E'…'` 始终转义；新增 Oracle q-quote | `sql-risk.test.ts`「P0/string escapes」：同一输入在三种语义下分别为 3 条语句 / 1 条语句 / 拒绝 |
| P1-3 多语句只读脚本 | `db_read` 只收一条、`db_execute` 必须含写，`SET; SELECT`、两条 `SELECT` 无路径 | `tool-surface.ts`：`db_read` 接受 1..N 条，每条必须是普通读（不含锁读）；`db_execute` 接受写或锁读 | `tool-surface.test.ts`「every statement must be a plain read」 |
| P1-4 裸事务控制 | 手动脚本含 `BEGIN…COMMIT` 一律拒绝，挡住最常见的迁移脚本 | `policy.ts` `decideManual` 返回 `requiresScriptLease`；`tx-leases.ts` 新增 `TxManager.runScript`：整段脚本在一条钉住的连接上执行，`releaseAfterRun` 返回 `released / rolled-back / destroyed`；脚本崩溃即销毁连接；Agent 路径仍拒绝裸事务控制 | `policy.test.ts`「routes to a script lease」；`tx-leases.test.ts`「script lease」三条 |
| P1-5 普通会话无法绑定 | 绑定只在工作台发生 | 设计层：新增 `/db <连接名>` 人类命令（D15、§5.2）；S7 验证 | 总体设计 v0.4 §5.2 / §15 |
| D18 锁读 | `FOR UPDATE` 被归入 `update`，需要写开关 | `sql-risk.ts` 打 `locks` 标记且类别仍为 `read`；`policy.ts` 锁读一律 `ask`，只读连接拒绝，不受写开关影响 | `sql-risk.test.ts`、`policy.test.ts`「locking reads」 |
| P2-6 分类细节 | `REPLACE` 归 `update`；`FOR NO KEY UPDATE` 误判；不透明块吞掉后续语句 | `REPLACE` → `['delete','insert']`；`FOR NO KEY UPDATE` 识别为锁子句；不透明块在其最后一个 `END` 结束，后续语句正常分析 | `sql-risk.test.ts` |
| P2-6 租约清理容错 | `shutdown` / `closeOwner` 遇到 busy 租约抛错中断，后面的租约不再回滚 | `tx-leases.ts`：并发等待并处理所有租约，第一个失败最后抛出；`shutdown` 等待在途脚本；`withLease` 同租约上语句串行 | `tx-leases.test.ts`「closeOwner waits…」「shutdown waits for them」「statements on one lease run one after another」 |
| 最低版本可比较 | `'4.x'` 无法比较 | `product-profile.ts`：`minimumVersion` 为可解析数值，`parseVersion / compareVersions / isSupportedVersion` | `product-profile.test.ts`「versions」 |
| D2 OceanBase-Oracle 暂缓 | 无验证环境 | `oracle+oceanbase` 标记 `status: 'deferred'`，`requireProduct` 拒绝并说明原因；`resolveProduct` 仍返回以便 UI 解释；开启只需改一行 | `product-profile.test.ts`「deferred, not removed」 |

## 2. 代码结构

```text
prototype/preflight/
  package.json
  src/host/domain/
    errors.ts             稳定 database/* 错误
    authorization.ts      owner / Agent Caller、会话→连接绑定、Host-only 工具字段禁止表
    sql-risk.ts           保守切分与风险标签（连接级转义语义、q-quote、CTE、锁读、原文区间）
    policy.ts             策略纯函数（含脚本租约判定）+ 实时 PolicyService
    prepared-run.ts       纯函数 prepare → 冻结清单 + 摘要 + displayReason；never 策略；执行前复核
    result-store.ts       Host 有界结果仓与只读分页
    tx-leases.ts          事务租约状态机、脚本租约、自动提交归还保护
    product-profile.ts    四个引擎适配器 × 原生/OceanBase flavor → 六个产品规格（一个 deferred）
    tool-surface.ts       四个规范工具名、严格参数白名单与读写工具分流
    table-edit.ts         可编辑性判定、参数化编辑预览、乐观并发与事务应用
test/domain/
  authorization.test.ts · sql-risk.test.ts · policy.test.ts · prepared-run.test.ts
  result-store.test.ts · tx-leases.test.ts · product-profile.test.ts · tool-surface.test.ts · table-edit.test.ts
```

## 3. 这些修正没有替代 S0

必须保持的边界，避免把"内核测试通过"误读成"产品可用"：

1. **R1 的身份接入与 R3 的策略存储接入仍要在 S0 验证。** `callerFromAuthenticatedPeer` 的输入必须是 DSH 已认证的 `PeerScope`（Remote 方法里读 `this.ctx.invocation.peer.principal`）；控制器必须只把 owner 可调用方法生成到 Client；工具必须传真正的 `ToolRunContext`。`PolicyService` 的 Repository 还要接真实的 `storageDomain`。预检原型还没有接 `@Remote`、slot、工具注册。
2. **R2 的 DSH 审批接入在 S0 已验证一半（见 [S0 验证记录](数据库管理插件-S0验证记录.md)）。** 本实现证明了"给定这些数据，清单与摘要不可篡改、事实变更即失效"。S0 静态核实：DSH 审批卡把 reason 渲染成无 `white-space` 的 `<p>`，**多行会折成一行**，因此 `buildDisplayReason` 已改为**一行摘要**（目标 · 语句数 · 风险标记 · 首条写 · 原因），逐条语句清单改由 `db_execute` 的工具卡展示；`never` 策略文本的工具侧路径仍待用户在 DBA 会话实测一次。
3. **分类安全基线（R1）不是完整 SQL 解析器。** 当前词法防护只覆盖测试语料，且**字符串转义语义必须由适配器探测后传入**（MySQL `@@sql_mode`、PG `standard_conforming_strings`）；在真实适配器阶段换成方言解析器/词法器并扩充用例之前，`unknown` 语义下含反斜杠的语句一律拒绝。即使解析器完成，函数副作用、动态 SQL 也不能只靠解析判断，数据库账号权限仍是最后一道边界。
4. **结果仓（R4）的驱动侧尚待实现。** `ResultStore.append` 的返回约定为准；真正 runner 必须按 `stop` 停止取行、把数据归一为 `ResultCell`、在取消/异常/卸载时 `release`。
5. **事务租约（R5）的连接池与脚本租约的 runner 尚待实现。** `TxConnectionProvider`、`LeasedConnection` 是适配器需实现的接口；`runScript` 由 runner 在 `decideManual` 返回 `requiresScriptLease` 时调用。真实驱动取消、断线、rollback 失败的语义比假实现更复杂；S0 要用真实驱动验证。
6. **未创建正式插件、未接 UI、未装驱动、未改 profile。** 开工后仍按总体设计 v0.4 第 15 节的 S1–S7 决定最终通道、嵌入会话与预设方案，再把这些内核对象接到 DSH Host 服务和 Client stores。
7. **`engine + flavor` 目前是建模与能力配置骨架，不是适配器实现。** 四个引擎的真实连接、元数据、方言 SQL、类型归一、取消与事务实现仍需分别开发；OceanBase-Oracle 保持 `deferred`，有环境后先过 S5 再开启。
8. **工具面契约尚未注册到 DSH。** M2 注册工具时必须只暴露四个规范名字，把 `db_read` 接到读路径、`db_execute` 接到 prepare/审批/执行写路径；`db_inspect/db_read` 描述、schema、`toolview` 仍待实现。会话绑定查目标在 `authorization.ts`，工具层不要回填 `connectionId`。
9. **表编辑目前是规划器 + 假执行器验证的事务应用。** 真实驱动必须准确返回每条 UPDATE/DELETE/INSERT 的受影响行数，并确认 MySQL 的 affectedRows 语义；LOB/二进制/特殊排序规则列的全值 WHERE 需要驱动级归一或显式 rowversion。UI 的"先预览变更集 → 用户确认 → 调用 apply"尚未实现。

## 4. 下一步

按评审顺序进入 S0，而不是继续扩写纯领域代码：

1. 最小包确认 Typert 一元/流、主页面嵌入会话、DBA 预设和同页审批（含 `displayReason` 渲染与 `never` 策略文本）。**2026-12-17 S0 结果**：Typert 一元/流/取消/错误通过（SRC 路径）；main 面板、侧栏入口、预设与子路径工具、`settings.section` + storage 策略不重载、非 owner 被拒均通过；`displayReason` 多行不渲染，已改为一行摘要；同页审批的视觉效果与 `never` 文本待用户确认。
2. 用真实 `PeerScope` / `ToolRunContext` 接到本包的 Caller 工厂和 `prepareRun` 两侧，验证 owner 隔离与审批拿到的正是这份清单。
3. 把 `PolicyService` 的 Repository 接到 `storageDomain`（不是 `Config`），证明改开关不重载 Host。
4. 用 MySQL 8.x 跑一次 SELECT，把驱动结果接到 `ResultStore`，并把 `@@sql_mode` 探测接到切分器的 `stringEscapes`；用真实连接池实现 `TxManager` 的 Provider 与 `runScript`；Oracle Thin 冒烟；OceanBase-MySQL 冒烟。OceanBase-Oracle 等环境。

上述任一项否定当前假设，应先改设计再继续，不能绕过这些边界写一条"方便"的执行路径。
