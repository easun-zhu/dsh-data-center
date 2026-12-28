> **历史记录** · 原文件 `docs/v3-审查问题修复与收口方案-2026-12-25.md`（驱动 v3 审查问题修复与最终收口方案）· 首次提交 2026-12-25 · 状态：已实施；冻结 v3 契约——与驱动改造方案冲突时以此为准
> 本文冻结，不再更新；当前契约见 [受管运行时与会话](../architecture/runtime-and-sessions.md)。索引：[设计记录](README.md) · [验证记录](../verification/README.md)。

# 驱动 v3 审查问题修复与最终收口方案

> 日期：2026-12-25  
> 基线：`origin/main..de04b50`（本地未推送的 20 个提交，217 个文件）  
> 依据：对上述改动的全量只读审查，以及 `docs/驱动优化改造方案-2026-12-24.md` 的原始目标  
> 定位：这不是逐条打补丁的清单，而是一次把 v3 契约、Host 状态机、四个驱动和 Client 同时收口到最终形状的实施方案。

## 0. 决策与完成标准

### 0.1 总决策

- **开发期不做兼容。** v3 尚未发布，直接修改现有 v3 的类型、schema、RPC 和持久化结构，不增加 v4、旧字段别名、双读双写或适配层。
- **不以现有测试全绿作为完成标准。** 当前 607 个通过用例中，有假驱动、假 harness 和错误断言制造的绿灯。先让审查发现的真实失败变成红灯，再修到红灯消失。
- **单一事实源。** 服务器实际状态 > 驱动会话事实 > Host 推导 > Client 缓存。删除会与事实源冲突的布尔镜像、可选字段和静态猜测。
- **无法确认就失败关闭。** SQL 无法可靠切分/分类、事务是否提交无法确认、驱动状态损坏、外部驱动来源无法确认时，一律拒绝或销毁租约，不猜测成功。
- **一次改完整。** 每个横切改造在同一批变更中改完类型、Host、四个驱动、Client、测试和文档；不留下 TODO、“暂不支持”或仅 fake 实现的选项。

### 0.2 最终必须同时满足的结果

1. 任意会话设置下，SQL 切分、风险分类、只读连接门禁、AI 策略、隐式提交提示使用同一套且与实际服务器语义一致的规则；不安全或无法确定的输入不能通过。
2. 一条语句的全部结果集（含 `next()` 动态发现的）都能被发现、分页、关闭和重放；关闭一个标签不破坏兄弟结果；在途 fetch 与 release/TTL/失联/关停不会互相等待。
3. 事务视图严格等于服务器事实。实际回滚不能报成提交，实际仍打开不能报成已结束；每条语句成功后、失败后都经过同一套状态核对。
4. 每驱动只在真正实现并测试后声明能力。`maxRows`、`maxCellBytes`、渲染预算、请求级超时、取消确认、错误分类、编辑、计划、目录均在正式调用链生效。
5. 五份 README、接入指南、支持矩阵、DETAIL/根 README 与代码一致；方案状态不再把“有类型”写成“已完成”。
6. 默认 CI 跑真实的单元/状态机/浏览器测试；真库门禁在缺少任一必需数据库时**失败而不是跳过**。没有真实环境结果的项不能标完成。

### 0.3 本轮不做

- 不保留旧连接文件、旧工作区、旧任务记录或旧插件构建的兼容读取。持久化 schema 统一加一版，开发机旧数据直接丢弃并给出原因，不写迁移器。
- `driver-jdbc` 仍按原方案只做设计预留；**设置页只承诺并展示已交付的 `node-pack` 导入**，不得把未实现的 JDBC/jar 表单或“测试加载”计作 v3 完成。若以后实现，作为独立交付验收。
- 不用 JDBC 替换现有四个驱动，也不为通过测试增加更多“可选能力”分支。能声明为可选的能力，一旦驱动声明支持，合约就必须实际执行并断言。

## 1. 根因归纳：为什么不能逐条补

| 根因 | 本次暴露的问题 | 统一处置 |
|---|---|---|
| 静态 manifest 被当作会话事实 | MySQL `sql_mode`、PostgreSQL `standard_conforming_strings` 与扫描器不一致；关键字规则散落在多个函数 | 新增**会话有效词法事实**，扫描/切分/分类只消费同一份有效事实 |
| 一个“事实”多处维护 | `hasMore`、事务 `open/aborted`、warnings、结束事务关键字、结果是否结束分别由 driver/Host/Client 推导 | 每类事实只保留一个权威定义，其余都是派生的只读投影 |
| 状态机在“工作内部”回调关闭自身 | `#endFromWork → #finish` 与外部 `#finish` 互相等待；release 只关当前 result id 却共享一个游标 | 重写为组级结果源 + 单向命令/事件循环，不再允许可重入 finalize |
| 可选字段与可选测试互相掩护 | `buildBatch?` 只有 fake 有；cancel/kill/analyze/describe 不执行也通过；`warnings?` 可省略 | 删除半成品可选能力；合约以能力矩阵驱动，声明即强制 |
| Host/Client 只按终态一次性快照设计 | terminal 后动态产生的结果无消费者；后续页追加到兄弟结果但不通知 Client | 引入带 revision 的组级结果流；终态和结果生命周期解耦 |
| Driver 只覆盖正常路径 | MySQL TEXT/参数化分页/死锁，SQLite 截断/触发器/OR ROLLBACK，Oracle ALTER SESSION/END label，PG cancel/notice | 每驱动按下列修复表逐项补真实样本、故障注入和真库对照 |
| UI 与测试用替身代替真实链路 | 设置页从未读过 `runtime.settings`；E2E harness 把设置伪造成数值 limits；结果 harness 绕过真实 store | E2E 只允许替换最外层 RPC/流传输，必须运行真实 store、reducer 和命令 |

## 2. 先冻结最终契约

这一节必须先于驱动和 UI 实现。名称是目标设计，不要求与当前未完成实现同形；重要的是把歧义消掉。

### 2.1 SQL：静态 profile 只做编辑提示，不能做安全门禁

- `manifest.authoring` 保留为“编辑器能力/默认方言”的静态描述；不再把其中的转义、注释、锁关键词直接用于风险结论。
- Driver session 增加只读的**有效 SQL 上下文**，至少包含：有效转义规则、字符串/标识符引号、行/块/可执行注释、批分隔符、锁读与写读规则、事务终止规则，以及一个单调的 `revision`/fingerprint。
- **执行前门禁**：Host 在取得租约后、执行每条语句前读取有效上下文，重新切分和分类。若与准备/审批时不同，一律使该次准备失效并重新走审批；只读连接/只读 AI 工具只要存在任一可能解释为写风险的切法就直接拒绝。
- **取得租约前的预检**：只允许使用驱动根据 manifest 计算的保守规则集（所有可能模式的并集/最坏风险），用于 UI 启用态和明显非法输入的早拒绝，不能作为唯一安全门禁。
- **会话变更后刷新**：任何可能改变词法状态的语句（MySQL `SET sql_mode` 多赋值/CALL/PREPARE，PostgreSQL `SET standard_conforming_strings` 等）返回前必须刷新有效上下文。无法确认上下文时，该会话标 broken，不能用旧配置继续。

因此，`SqlAuthoringProfile`/扫描器要成为一个共享内核，而不是 Host 与驱动各写一套正则。

### 2.2 事务：用可判别联合取代 `open/aborted` 布尔镜像

```ts
type TransactionEnded =
  | { state: 'ended'; disposition: 'committed' | 'implicit-commit' | 'rolled-back' | 'error-rollback' }
  | { state: 'ended'; disposition: 'unknown'; reason: string }

type TransactionStatus =
  | { state: 'none' }
  | { state: 'open'; aborted: boolean; isolation: IsolationLevel; readOnly: boolean | null }
  | TransactionEnded
```

- `status()` 每次必须反映会话当前事实；不再把“没有事务”和“已结束但不知道结果”混成一个 `open:false`。
- 只有 `committed` / `implicit-commit` 可以令 Host 记为成功结束；`rolled-back` / `error-rollback` 必须进入已回滚终态；`unknown` 立即使事务 lost 并销毁租约，不能继续宣称可提交。
- 删除 Host 根据 `implicitCommitKeywords` 直接改事务状态的逻辑。词法规则最多用于执行前提示，结束与否只认 `status()`。
- 每条语句**成功后和失败后**都核对状态；`execute()` 返回错误也不能跳过。驱动在失败后不得继续使用上一次成功 OK/EOF 缓存的 `serverStatus`。
- `commit()` 返回 `COMMIT|ROLLBACK` 只是服务器对显式提交的回答；`EditService`、事务面板和任何自动化只有在状态为 disposed 且 disposition 为提交类时才能报成功。

### 2.3 结果：从“结果 id 各自为政”改为组级结果源

当前一个 statement 的多个结果共用一个游标，却用每个结果 id 独立分页/释放，这是丢页、误关兄弟结果和死锁的共同根因。目标模型：

```ts
type ResultSetPhase = 'queued' | 'active' | 'complete' | 'budget-cut' | 'closed' | 'expired'

interface ResultSourceView {
  readonly sourceId: string
  readonly runId: RunId
  readonly statementIndex: number
  readonly revision: number
  readonly phase: 'open' | 'closing' | 'closed' | 'expired' | 'detached'
  readonly activeResultId?: ResultId
  readonly results: readonly { resultId: ResultId; ordinal: number; phase: ResultSetPhase; info: ResultSetInfo }[]
}

interface ResultFeedDelta {
  readonly source: ResultSourceView
  readonly changed: readonly {
    readonly resultId: ResultId
    readonly info: ResultSetInfo
    /** 只传新增页：offset 从原行数开始，Client 不重拉整组。 */
    readonly append?: { readonly offset: number; readonly rows: readonly (readonly CellValue[])[] }
    readonly diagnostics?: readonly Diagnostic[]
  }[]
}
```

- **唯一 `activeResultId`**。只有当前 active 且游标仍可取的 set 才能 `hasMore:true`；`queued` 是独立状态，不得用 `hasMore:false` 冒充“服务器没有更多行”。
- `hasMore` 回到原方案的含义：**true ⇔ 现在就能调用 continuation 取到更多**。`continuable:false` 的数据事实另用 `phase:'budget-cut'`/截断原因表达，不能声称可续取。
- `fetchMore` 只接收 `sourceId`，不接收一个可与 active 不一致的 result id；取的是 active set 的下一页。若 active 已耗尽，Host 内部推进到下个 set，并在**同一个 delta** 中返回所有受影响 set 的 `info/append/phase`；非 active 的请求直接拒绝。
- 每次变更递增 `revision` 并写入 source 自己的有界事件日志。新增 `getResultSource(sourceId)` 与 `watchResultSource(sourceId, afterRevision)`（或等价的长轮询/流）。`run/terminal` 只带 `sourceIds` 和最终 statement 摘要，不再拷贝一个会过时的 `resultIds`。
- `next()` 动态发现新 set 时，在同一 delta/流中创建 `resultId`、ordinal 和首批 rows。Client 在 run terminal 之后仍可通过 source feed 看到它；重连从 afterRevision 重放。
- 关闭单个标签只是本地隐藏/取消显示，不关闭共享 source；只有删除该语句的全部结果、TTL、连接失效或关闭整个 run 才调用 `releaseResultSource(sourceId)`。Host 在 source 关闭时用一次 delta 将全部 children 标为 closed/expired。
- TTL 清理、显式释放、目标失效和 shutdown 都走组级关闭；不再存在“只从 map 删掉 active+queue 中剩余 id，漏掉已跳过 id”的情况。

### 2.4 驱动执行接口的最终形状

在现有 v3 草稿上直接改成以下契约，不保留旧字段兼容：

- `ExecuteRequest` / `ContinueRequest`：正式加入 `maxBytes`（单页结果预算）和 `timeoutMs`/共同 deadline。`maxCellBytes` 仍为单格上限。Host 必须传，驱动必须消费，测试不得靠类型强转。
- `ContinuationFacet.fetch(request)`、`next(signal)`、`close(signal?)` 全部有明确取消入口；Host 把 lease 取消、用户取消、release 宽限和请求 deadline 合并后传入。`next`/`close` 不再存在“接口上没信号却要求驱动尊重信号”的悖论。
- `RowsChunk.warnings` 改回必填（无消息写 `[]`）；没有 continuation 游标时调用 `fetch` 必须抛明确的 `unsupported/DC_NO_ACTIVE_CURSOR`，不能返回假空页，更不允许 `rows:[] && hasMore:true`。
- 计数结果：
  - 普通 DML/DDL 的 `affectedRows` 是语句本身的直接行数，不含触发器内部写入；`changedRows`、`insertId` 语义固定。
  - `RETURNING` 的 rows 结果增加正式完成计数（或返回同语句的伴随 status 结果，二者择一后四个驱动统一）。SQLite 的 `WITH … RETURNING` 不能再丢 `affectedRows`，`commandTag` 不能是 `WITH`。
- 诊断统一归属：`StatementOutcome` 有语句级 `diagnostics`，`RowsChunk` 有该次 fetch 的诊断；驱动不得把同一条 warning 复制进多个 result set。Host 按 `(runId, statementIndex, sourceRevision/resultId)` 持久化，Client 输出只做同一 event id 的幂等消费。
- `ExplainRequest` 必须能携带 `params`，`ExplainOptions` 的 `verbose/buffers/costs/timeoutMs` 全链路透传；不能支持的能力在 probe 中诚实不可用，不能静默忽略参数。
- `EditFacet.buildBatch`：能多行插入的产品必须实现并声明 `batchInsert:true`；`buildBatch` 的每个 plan 带结构化 `placeholderCount` 或同等可验证事实，合约必须验证 SQL 占位符与 params 一一对应，而不只数数组长度。
- `bytes.length` 与 base64 解码长度严格相等、空/截断规则、`changedRows` 非负整数、诊断 code/sqlState 类型等基础不变量进入同一严格 schema；Host 和合约共用同一 validator，不在运行时再写一个更宽松的手写版本。

### 2.5 持久化与生成物

- SDK `apiVersion` 仍写 3：这些提交从未发布，直接把草稿修到最终形状，不升 v4、不保留 old/legacy 字段。
- 结果信息、statement summary、transaction view、history error、task error 的持久化 schema 统一升到新版本；不写迁移，旧开发数据不兼容。
- `npm run generate` 重新生成 RPC 绑定；任何手改生成物都删除。
- 版本与 README 中的开发期版本后缀、旧 Driver API 代际称谓一并清理，发布版本统一为 `0.3.0`。

## 3. 工作包与实施顺序

### 3.0 顺序总览

```
WP0 回归与测试地基
  ↓
WP1 最终契约/严格 schema
  ├─ WP2 SQL 词法与门禁
  ├─ WP3 结果源状态机 + Host/Client
  └─ WP4 事务状态机 + UI/Edit
         ↓（WP1–WP4 冻结后并行）
  WP5 SDK 值/诊断/合约      WP6 SQLite
  WP7 PostgreSQL            WP8 MySQL
  WP9 Oracle                WP10 Host 领域（导出/编辑/外置驱动）
         ↓
WP11 Client 完整收口        WP12 文档/真库/发布门禁
```

跨层契约必须同一分支内完成；允许提交拆分，但不能长时间保留半套新类型、半套旧实现。

### WP0：先建立会失败的回归地基（所有修复的前置）

1. 把审查中的每个复现固化为最低成本回归：纯函数单测、Host 虚拟时钟/状态机测试、driver fake runner 测试、真库集成测试各归其层。修复前必须是红灯；禁止用重写断言来迎合现状。
2. 新增真实传输层的 Client 测试：真实 `createRunStore`/`createResultStore`/`createTransactionStore`/commands，只替换 `DatabaseApi` 或流来源；禁止 `.store.update` 注入完成态。
3. 浏览器 E2E 的 settings/result harness 改为真实 store + 真正 `RuntimeLimitsView` 形状；任何测试专用假字段不得出现在产品类型中。
4. 测试结束后统一断言 `openSessions === 0`、结果源/租约/定时器/监听器归零；给死锁场景加测试级 deadline，挂死即失败。
5. 建立分层命令（名称可调整）：`test:unit`、`test:contract`、`test:integration:mysql|postgres|oracle|sqlite`、`test:e2e`、`verify:release`。`verify:release` 在必需真库环境缺失时直接非零退出，不再 skip 后报全绿。

**验收**：新增回归用例能精确复现审查中的安全绕过、死锁、丢页、事务误报；修复前全部失败，修复后全部通过且不增加宽松断言。

### WP1：冻结 SDK v3 最终契约（见第 2 节）

1. 重写 wire/runtime 类型：事务判别联合、结果源/组 revision、请求预算/超时/信号、诊断归属、必需 warnings、RAW/bytes 不变量、计数伴随结构、Explain params。
2. 所有对象 schema 使用严格校验（未知字段拒绝）；`validateManifest` 强制：
   - 每个 namespace key 有对应 `database/service` 字段且类型/可见性合法；
   - 每种 capability 的 limits 都有严格 schema，未知字段、未知限制直接拒绝；
   - 正则必须编译且作用于规定 skeleton，必需能力齐全。
3. `checkStatementInvariants`/`checkedStatementOutcome`/Host validator 共用同一实现；递归检查 arrays、outParams、continuation chunks 和 bytes/base64。`runContractSuite` 不再有只检查 facet 存在就通过的路径。
4. 合约 v3 行为矩阵：对每个声明为 supported 的能力必须有样本并实际调用。至少覆盖 `describe`、真实 cancel 打断、continue 到耗尽、next 结果集、outParams、warnings、三态事务、savepoint 往返、两种 kill、analyze、双模式 EXPLAIN、buildBatch 占位符、错误样本、词法样本。未提供必需样本视为驱动不合规。
5. 改所有消费者到新类型，删除旧字段、可选兼容分支和只有 fake 才走的分支。

**验收**：一个空 cancel、假 status、缺 describe 或错占位符的驱动会被合约直接判失败；第三方 tarball 类型和运行时测试仍通过。`npm run generate -- --check` 无差异。

### WP2：统一 SQL 词法、有效会话上下文与门禁

1. `sql-boundaries.ts`/`sql.ts` 合成一个 token 流引擎：一次扫描产生带原始区间的 tokens、可执行注释展开视图、括号/块归约；切分、skeleton、WITH/DML 结构、分页剥尾注都从同一结果派生，不再各自 regex。
2. 支持规则一次补齐：
   - 可执行注释进入首关键字、结构 token 与风险 skeleton；独立 `/*! DDL */` 也是可执行切片，版本前缀、内部字符串/分号、注释混排有样本。
   - `E`/`e` 等前缀按 ASCII 大小写不敏感并校验词边界；PostgreSQL profile 不再依赖单一大写。
   - 注释空格要求按标记配置：MySQL `--` 需空白，`#` 不需要；`#` 内分号/引号不再影响切分。
   - Oracle `WITH FUNCTION/PROCEDURE … END [label];` 保持完整块；PL/SQL 带名 END、引号名、嵌套块、尾注释由同一结构解析，不靠补正则。
   - SQLite 同时支持 `"x"`、`` `x` ``、`[x]` 标识符及真实块（BEGIN/CASE），不把 `loop`/`repeat` 当 SQLite 块关键字。
   - 批分隔符大小写不敏感；尾随分号+注释先按 token 剥离再分页，不能再回退成无上限执行。
3. 有效词法上下文：
   - MySQL 读取实际 `@@SESSION.sql_mode`（含 NO_BACKSLASH_ESCAPES/ANSI_QUOTES 等）产生有效 profile；任何语句后若模式可能变化，重新读取并递增 revision。多赋值、CALL、PREPARE EXECUTE、存储过程改 mode 都有测试。
   - PostgreSQL 连接时明确规范化并验证 `standard_conforming_strings=on`；若选择不修改则从实际 GUC 派生会话 profile，并让切分、literal、风险判断全部消费它。两种方案只能选一种，全局一致。
   - SQLite/Oracle 的产品静态规则也经同一有效上下文接口返回。
4. Host `classifySql`/policy/`assertReadOnlyAllowed`/ai `db_read`/explain/export 全部改用有效上下文；`unknown` 及“一种模式读、一种模式写”的歧义均拒绝。导出/编辑字面量也用同一会话 escape 规则。
5. 清掉静态 profile 上的风险兜底和已失效的 `endsTransaction` 死字段；若保留给 UI 的预提示，只由有效上下文生成并明确不参与状态迁移。
6. 建安全语料：MySQL 两种 sql_mode/可执行注释/`#`/锁读/OUTFILE，PG 小写 e/FOR KEY SHARE/四种锁读/字符串，Oracle q-quote/块/WITH FUNCTION，SQLite 多引号/触发器；再加差分 fuzz 与超长嵌套输入的性能上限测试。

**验收**：审查里的每个绕过样本都得到 `write`/`unknown` 并拒绝；所有合法样本分类/切片正确；没有单一产品关键词正则留在 Host 核心。真库对照 MySQL/PostgreSQL 的服务器行为。

### WP3：重写结果源生命周期与结果消费链路

1. 按 §2.3 实现组级 `ResultSourceManager`：
   - 一个 source 管全部 children；状态只有 `open → closing → closed|expired|detached`，active index 单调推进。
   - `closeSource()` 是外部命令：标记 `closing`、记录目标终态、通知所有 children，然后等待/取消唯一在途工作；在途工作完成只投递结果，绝不反向 await 自己所属的 close promise。取消先发有效 signal，宽限到点销毁租约，整个 release 在 `cancelGraceMs + closeTimeoutMs` 内有界。
   - 每个 child 在任何退出路径（完成、预算截断、next 失败、协议错、release、TTL、失效、shutdown）都由同一个 projector 更新 info/phase；source 关闭时遍历完整 children 集合，而非 active+queue。
   - `fetchMore(sourceId)` 仅对 active；非 active 抛 `database/result-not-active`，不调用 driver 的 `next()`。`next()` 的 deadline/cancel signal 真实送到 driver；`next()` 返回 status 结果时也保存为可展示的完成/诊断 delta（或明确合并规则），不能只留 warnings 后丢弃计数。
2. Host：statement 完成只产生 `ResultSource` 元数据和初始 delta；terminal 载荷带 sourceId/revision，动态 child 走 source feed。`getResultSource` 支持刷新/resync。
3. Client：
   - 用 group reducer 取代 `byRun` 上独立的 result page；所有 load/fetch/resync 都应用 `ResultFeedDelta`，未知 revision 时重拉 snapshot。
   - 建标签按 `ordinal`；queued 标签显示“等待上一结果”，成为 active 后一次性获得全部新增行与可 fetch 状态；发现新 child 时自动注册。
   - 关闭标签只隐藏；显式删除/重跑/关 tab 才释放整组。source 关闭事件同步全部兄弟标签，绝不留下幽灵 `hasMore:true`。
   - `fetchAll` 变成按 delta 驱动直到 active 全部耗尽；停止/失败仍保留已取数据和真实状态。
4. 回归：末页/失败/`next()` 在途 + release/TTL/失效/shutdown；两个 rows set 都 `hasMore:true`；终态后 spawn；非 active fetch；关闭一个兄弟标签；resync 后继续取；全部以虚拟时间测试并加真实 store 集成。

**验收**：不再存在任何挂死路径；同语句每个 rows/status child 都能被 Client 看见、翻完、关闭或明确标截断；测试结束 source/lease 归零。

### WP4：事务事实源、状态机与所有 UI 入口

1. 按 §2.2 改 SDK `TransactionFacet.status/commit`、Host `TransactionManager`/`TransactionView` 和事件。删除 `open/aborted` 猜测和“任何 `!open` 都算 implicit commit”。
2. 每驱动改造（详细验收见 WP6–WP9）：MySQL 失败/死锁后主动刷新协议状态；SQLite 识别语句触发的整事务回滚；Oracle 以 `transactionInProgress` 为唯一事实并同步 `#managed`，`ALTER SESSION` 不算提交；PostgreSQL隔离级别/notice/aborted 均更新。
3. 复核规则：
   - 每条语句返回后（成功或失败）都调用一次 status；失败语句不增加 statementCount。
   - `status()` 自身失败且错误不致命时，不继续猜测：事务标 lost、销毁租约、发布原因。
   - savepoint/rollbackTo 也走同一核对；失败命令后仍要读 status。rollbackTo 成功清除 aborted，后续再次失败要重新发 aborted 事件。
   - SAVEPOINT/ROLLBACK TO 的 target 必须等于事务所属 target/generation；能力门禁以事务自己的有效 capabilities 为准。使用请求 target 做前置定位只能用于校验一致，不能用于放行别的连接。
4. 编辑：`EditService.applyEdit` 只有 `commitOutcome === 'COMMIT'` 才返回 applied；`ROLLBACK` 返回失败/冲突并重读数据。批处理/多语句出错后的统一回滚路径与事务状态一致。
5. Client：
   - 提交确认收口到共享命令 `commitTransaction(tabId, intent)`；Toolbar、关闭标签“提交并关闭”、快捷键、任何其他入口都走它。aborted 时强制显示回滚警告。
   - 事务条/列表只认新 view；readOnly 不由请求值冒充，未知时不显示已只读。
   - 目标重绑立即清除该 tab 的 BEGIN options；运行时按当前 capabilities 过滤；不能把旧连接的 isolation/readOnly 发给新连接。
   - aborted 通知状态按 transactionId 维护并在恢复/处置时清除，有界清理。

**验收**：死锁、`OR ROLLBACK`、Oracle `ALTER SESSION`、DDL 隐式提交、手写 COMMIT/ROLLBACK、savepoint 失败/恢复全部有 Host 端到端断言；任何实际回滚都不会出现“已提交/applied:true”。

### WP5：SDK 值、诊断、sidecar 与合约补齐

1. **decimal**：用符号 + 规范化有效数字 + 十进制指数比较，不展开指数；所有值为零的形式（`-0`、`-0e1`、`-000e10`）归零；任意合法长度/指数输入都不能按指数大小分配内存或抛 RangeError。解析超限走显式 invalid 错误，编辑器显示校验提示。
2. **截断值**：增加统一 `isIncomplete(cell)`（opaque 或 `truncated:true`）。编辑 expected 自动跳过任何不完整值，只保留身份键；复制/查看器明确显示截断而非当完整值处理。Driver 截断 text 时必须 UTF-8 边界安全并带 `truncated:true`。
3. **literal**：`literal(cell) → string | undefined`，数组递归，任一元素不可渲染则 undefined；非有限 number 返回 undefined；不再抛 TypeError/DriverFault。`buildBatchInsert` 按占位符数、参数顺序、类型编码校验；Host 按 driver 暴露的 `maxParams/maxRows` 分批，不能生成超限单句。
4. **manifest/schema/sidecar**：严格 object、必要 limits schema、namespace 字段对应；sidecar 请求/应答保留字段由客户端最后写入、拒绝调用方覆盖，spawn 失败 `start()` 必须 reject disconnect，死亡实例不能再次 start 成功；每个 pending 有 id、超时、取消、最大帧边界测试。
5. **诊断与计数**：chunk warnings 必填；原语结果和 outParams 一并递归验证；合约自动调用完整不变量。诊断统一归属后，Host/Client 只按事件 id 去重，不能靠文案去重或重复复制。测试 `bytes.length` 错包必须被 schema/Host/合约同时拒绝。
6. **值/元数据逐驱动修正清单**并入 WP6–WP9，不在 SDK 留“驱动可能给坏值所以处处 `??`”的宽松层。

**验收**：`-0e1`、巨大指数、大文本截断编辑、opaque 数组 literal、id 覆盖、假 start、坏 bytes 长度、空 cancel 合约全部有回归；大输入测试有内存/时间上限。

### WP6：SQLite 驱动收口

| 修复项 | 必须达到的结果 |
|---|---|
| 单语句检测 | 使用严格 SQLite 词法器；任何边界错误、尾随第二语句、触发器体均 fail closed，整段不执行；`#` 不适用。禁止 `catch → return sql` |
| 请求级 deadline 与预算 | `timeoutMs` 从 execute 起算贯穿 fetch，跨 IPC 不重置；`maxBytes` 正式进入 SDK/runner 请求并在物化前执行；测试不得强转隐藏字段 |
| 行计数 | 用 SQLite 直接变更数（`changes()` 语义，不含触发器），RETURNING 执行到结束也返回正确计数；DML/DDL/CTE commandTag 正确（`WITH` 解析主语句） |
| 事务 | OR ROLLBACK/RAISE(ROLLBACK) 结束报 `error-rollback`，不能假报提交；status 每次反映真实 inTransaction；实现 savepoint/rollbackTo，manifest 声明可用并进合约 |
| DDL/catalog | 仅列内 `INTEGER PRIMARY KEY DESC` 取消 rowid 别名，表级 DESC 保持别名；解析所有列级/表级/生成列 CHECK；索引用 `pragma_index_xinfo` 保留序号/DESC/表达式；kinds 下推或先过滤再限额 |
| 值与字面量 | 越界 int64 literal 返回 undefined 或显式错误，不渲染为浮点；正确保留默认值/精度；截断文本可显示不可误用于并发谓词 |
| 文档/真库 | README 不再把错误行为写成设计；加入真实 node:sqlite 版本样本、WAL/kill 恢复、边界/性能用例 |

### WP7：PostgreSQL 驱动收口

| 修复项 | 必须达到的结果 |
|---|---|
| 词法与 GUC | 小写 e、FOR KEY SHARE 由 WP2 修；会话有效转义/编码规则与实际服务器一致，`standard_conforming_strings=off` 不再生成错 literal |
| 预算/类型 | `maxCellBytes` 在首读和 fetch 生效（UTF-8 字节边界）；typmod 负 scale 正确；首次分页遇未知 OID 通过独立元数据连接预解析，剩余页不固化 opaque；domain 数组等保留基类型 |
| 取消 | 未获确认 `cancel()` 抛 `disconnect`，后续调用也是 disconnect；只有 MD5 相等或真正被 `track_activity_query_size` 截断时才允许前缀匹配；prefer 回退后 killer 使用实际明文参数 |
| 事务/诊断 | 事务控制不吞 notice；需要返回则进明确结果；`status().isolation` 每次从服务器/已失效缓存刷新，不沿用上个事务；25P03 归 disconnect |
| 目录 | kinds 在 SQL 内过滤再做 LIMIT；外部表 DDL 带 SERVER/OPTIONS，分区表/约束/索引/注释完整或明确 unsupported；`ref.kind` 参与 lookup；multirange/用户类型按承诺完整 |
| 计划 | 参数化 EXPLAIN 实际绑定并返回；verbose/buffers/costs/timeoutMs 生效；所有行结果（包括 SHOW/EXPLAIN）遵守 maxRows |
| 其他 | 含 opaque 数组/非有限 number 的 literal 返回 undefined；游标同步异常恢复 statement_timeout；source 查找失败不缓存空表；temporal 统一 ISO 输出（规范 DateStyle/IntervalStyle 或格式化）；sslCa/sslCert/sslKey 在所有非 disabled 模式可按能力配置（不能只在 verify-full 显示） |

### WP8：MySQL 驱动收口

| 修复项 | 必须达到的结果 |
|---|---|
| 会话词法与注释 | 有效 sql_mode 每次变更刷新；`#` 无空白要求、`--` 有要求；可执行注释参与 split/风险；`SET a=…, sql_mode=…`/CALL/PREPARE 修改 mode 后 dialect 与扫描器同步 |
| 类型/值/预算 | 249–252 根据 charset 判 TEXT 而非一律 BLOB；非 binary 返回 text；`maxCellBytes` 首读/fetch 都截断；无符号 decimal precision 正确；特殊浮点/JSON 按规范 |
| 分页/读取上限 | 参数化 SELECT、WITH … SELECT ?、尾随注释+分号都必须有界；不能包装就明确 unsupported，不能回退整表；每页/每块都有界 |
| 事务 | 错误/死锁后不能信旧 `serverStatus`；status 主动向服务器求证，1213 自动回滚必须被发现并关闭事务；`changedRows` 与 affectedRows 语义保持 |
| 取消/kill | 文本协议实际执行 SQL（含实参加载）作为取消身份；不按 100 字符前缀误杀；并发按 entry/identity 取消；确认失败抛 disconnect 并销毁；TLS prefer 的会话复用明文 secondary 参数 |
| 计划/错误/目录 | 参数化 EXPLAIN；3940→not-found、errno 表一致；MariaDB SEQUENCE 用 `CYCLE_OPTION` 且不重复成 other；trigger/sequence 可 describe/ddl 或按能力明确不可用；search kinds 先过滤 |
| 诊断/其他 | CALL warnings 只归语句一次；TLS 文件/配对校验；init 致命错误不返回 broken 会话；OUT VARBINARY 正确 decoding；IP 字面量 verify-full 要么自校验要么降低 declared capability |

### WP9：Oracle 驱动收口

| 修复项 | 必须达到的结果 |
|---|---|
| 事务 | `ALTER SESSION` 不结束事务；以 `transactionInProgress` 为唯一事实；DDL 真隐式结束、手写 COMMIT/ROLLBACK、隐式结束后 `#managed` 清除，后续同租约语句自动提交规则与 Host 一致 |
| PL/SQL 文本 | 具名 `END label`、引号 label、尾注释、嵌套块、`WITH FUNCTION` 全部保留必要分号并整句发送；Host 与驱动共用边界结果，禁止驱动正则猜；真实 CREATE PROCEDURE/PACKAGE/TRIGGER 通过 |
| 错误 | NJS-500 等改写错误优先于旧 errorNum；断连/内部 fatal 正确分类并标 broken；NJS-045 非重试 unsupported；`retryableByKind` 统一；所有样本来自真实 oracledb 转换 |
| 类型/值 | NUMBER 保留负 scale 与 s>p；INTERVAL 整数纳秒精确进位；IEEE NaN/Inf literal 用合法常量或 undefined；LOB 纳入在途/cancel 并 finally await close；temporal 精度限制写清 |
| 目录/诊断 | MV describe 优先作为 materialized-view；search kinds 下推再 ROWNUM；CHECK 只过滤自动单列非空约束；约束缓存按 owner+schema；quoted schema 编译诊断；DDL 对声明对象真实可执行 |
| 计划/取消 | 参数化 EXPLAIN 实际传 binds（或明确 unsupported 并标能力不可用）；timeoutMs 逐请求生效；异步 break 与自然完成竞态通过等待/确认状态机消除；NLS 超时不吞 |
| 方言 | placeholder 统一 1-based；OB NLS 仅忽略明确 unsupported 语法，不吞 timeout/disconnect |

### WP10：Host 领域（导出、编辑、外置驱动、迁移清理）

1. **导出**
   - 保留 JSON `raw` 原文，绝不 parse→number→stringify；JSONL/JSON 输出是合法 JSON 且大整数逐字保持。
   - CSV：表头、数据、配置的 NULL 标记统一走公式防护；覆盖 `= + - @ Tab CR LF` 与可被表格忽略的前导空白；开关关闭时只关防护，不关 CSV 转义。明确 null marker 的歧义规则并测试（建议非空 marker 与同文本字面值采用可逆转义，不能输出两列相同却无法区分）。NULL 与字面 `"NULL"` 必须可区分。
   - 重名列先保留所有原始列名，再为后续冲突分配最小未占用后缀；`[id,id,id_2]` 得 `[id,id_3,id_2]` 或等价的保留原名方案，不能擅改本来唯一的列。
   - INSERT：不可渲染值写 NULL 并按列计数/日志/尾注；literal 抛错也按不能渲染处理而不是让整个任务崩。多结果导出规则明确（只导第一组则返回可见的 statement 级 warning，不得只写日志）。
   - 设置界面完成后，导出菜单 tooltip 与实际写入配置使用同一快照；测试真实 config → writer → artifact。
2. **编辑**
   - `EditService` 检查 COMMIT outcome；截断值不进 expected predicates；保留 driverCode/sqlState/details；批量分批上述 WP5 约束。
   - 四驱动实现 `buildBatch` 并声明 `batchInsert:true`；无能力的外部驱动才可逐条，但明确在 capability/诊断中显示 fallback，不假装批量。
3. **外置驱动**
   - 交付边界只保留 `node-pack`。采用两步确认：Host 先只读包元数据/纯 JSON manifest 并返回规范化路径、版本、包内容摘要、校验问题；用户确认的是一次性 loadTicket（绑定 owner、摘要、过期）；Host 只接受与 ticket 一致的路径加载。manifest 校验发生在模块执行前。
   - `node-pack` 必须有纯 JSON manifest 和 `contribution` 入口；不再靠执行 JS 后才发现 manifest 错。无效包清理所有 ticket/注册状态。
   - 内容寻址加载：包目录快照到按摘要命名的版本目录再 import，修复/卸载后再次加载同路径能拿到新内容，不受 Node ESM URL 缓存影响；未引用快照按策略清理。卸载先逐出相关会话/租约，再反注册。
   - 加载/卸载成功广播 driver catalog 失效，工作台 `drivers` 重新读取；产品表单/连接视图立即一致。面板 placeholder 与实际入口/顺序一致，信任文案明确“确认后导入会执行任意 Node 代码”。
   - 外部 Remote 调用也不能无 ticket 直接 import；对非 owner 的现有门禁不放松，审计记录 load/unload 的来源、路径、摘要。
4. **目录/对象**
   - Host 和四驱动的 kinds 过滤统一为“先过滤再 LIMIT”；MaybeMore 基于过滤后结果。
   - 同义词搜索路径解析到真实目标；`describe` 返回的真实 kind/ref 驱动标签、数据页与 SQL 骨架。
   - Oracle ROWID/其他 identity 列由 Client 显式选择列，不用 `SELECT *`；表编辑列头复用 `columnFactLines`。
5. **持久化/旧路径**：更新 schemaVersion，删除旧 v2 命名/旧版本读取分支；清掉未消费字段、错误注释和文档承诺。

### WP11：Client 体验与错误展示完整收口

1. **结果/事务**：完成 WP3/WP4 的 group reducer、真实 feed 重放、按钮禁用态；动态结果与兄弟分页用真实 store 浏览器 E2E 覆盖。
   - resync 时用 snapshot 回填此前未送达的诊断到“输出”，仍走幂等 event id；mid-run resync 后 `statementFacts` 不得被旧 snapshot 冻结，terminal/后到事件优先于旧快照，新 completed 的命令标签/OUT/摘要即时出现。
2. **JSON 无损**
   - 复制为 JSON 对合法 raw 原文直接内嵌，不经过 JS number；格式校验只 `JSON.parse` 检语法，不回写。
   - 查看器需要树时使用 lossless JSON parser（大整数保留 token/字符串表示，不转 Number），“原始 JSON”显示原串；复制/筛选/搜索同样保持大整数；测试 `9007199254740993`、超长整数、非法 JSON 回退原文。
3. **设置页**
   - 新增强类型 `RuntimeSettingsView`（boolean/text enum）与 `runtime.limits/ranges` 分离；渲染 CSV 公式防护 checkbox、NULL 文本输入（32 字符、空值合法）、保存/重置/错误反馈；不能加入数值 limits 或伪造 ranges。
   - E2E 使用真实 view/settings 字段，断言修改后 Host 配置、导出菜单显示、导出文件行为一致；补 i18n。
4. **错误信息全表面**
   - 定义统一 `ErrorInfo`（kind、driverCode、sqlState、message、details、retryable、traceId）。HistoryRecord、Task error、Transaction error、Ai result、Ui notice 全部能持久化并携带它。
   - HistoryPanel/TasksPanel/StatusBar/通知中心/TableDataEditor/ResultPane 全用同一 `ErrorCard`（compact 模式保留关键事实）；覆盖约束/表/列/hint/位置和 data 与 constraint 同级样式，不丢厂商码。
5. **对象/工具卡**
   - 同义词搜索结果跳转；ROWID 数据编辑；数据网格列提示；对象 kind 过滤顺序与空态；AI 卡命令标签/OUT/诊断去重。
   - 设置驱动列表/工作台目录同步，不出现“已卸载但仍可选”。
6. **重新核算预算**：拆分不影响功能；i18n 覆盖测试必须覆盖所有新增源 key（含动态构造前的固定 key），chunk 硬预算只在实际产物体积重新确认后调整并记录。

### WP12：文档、真库矩阵和发布门禁

1. 五份 README 全部按最终契约重写（含 SDK README，不保留旧代际 API 声明）；接入指南只写已验证路径；支持矩阵由实际 manifest/probe/路由生成或逐格校对；DETAIL/根 README 的功能/设置块与测试描述以可重复门禁结果为准，不写会漂移的硬编码计数。删除与实现相反的保证。
2. 文档增加“已知限制”只允许是产品/驱动不可消除的限制（如 SQLite cancel=杀进程、Oracle Thin 微秒/原时区保真限制），并注明是否有真库证据；不能拿它掩盖未实现的 v3 项。
3. 真库矩阵：
   - MySQL：TEXT/MEDIUMTEXT/LONGTEXT、参数化 SELECT/CALL/EXPLAIN、sql_mode 多赋值、warnings、死锁后 status、TLS prefer 回退取消、maxCellBytes、锁读/OUTFILE 门禁。
   - PostgreSQL：小写 e、FOR KEY SHARE、enum/money 类型分页、notice 跨事务、status/isolation、cancel 确认/截断匹配、prefer 取消、maxCellBytes、literal/DDL。
   - Oracle：ALTER SESSION+DDL+手写 COMMIT 的 managed 状态、具名 END 真实 CREATE、ROWID 更新删除、MV describe、NJS 真转换错误、NUMBER/INTERVAL/LOB/参数 EXPLAIN。
   - SQLite：真实 node:sqlite 多语句/触发器边界、OR ROLLBACK、RETURNING、savepoint、catalog、WAL/kill 恢复。
4. `verify:release` 顺序：生成物一致性 → 构建 → strict typecheck → 单元/合约/架构/manifest → 四驱动真库矩阵（缺环境失败）→ 浏览器 E2E → 文档链接/声称检查 → chunk 预算。任一步失败不得 push/发布。
5. 原生发布前删掉临时探针/一次性修复脚本（如 ACL recovery 不属于仓库）；只保留可重复的测试。

## 4. 发布执行批次

| 批次 | 包含 | 退出条件 |
|---|---|---|
| 0. 红灯与技术决策 | WP0，冻结 §2 类型、状态图、RPC 形状 | 所有复现已自动化；团队确认不再改字段语义；`hasMore`、事务 disposition、结果源 delta 三个决策落成代码类型 |
| 1. 契约与安全底座 | WP1、WP2、WP5 | SDK strict/合约/词法安全样本全绿；任何静态绕过样本被拒绝；Host 核心无产品正则 |
| 2. 两个状态机 | WP3、WP4（先 Host/SDK，后 Client reducer） | 虚拟时间下无死锁/丢页；事务所有误报场景由真实 store 测试证明；发布 API 单版 |
| 3. 四驱动收口 | WP6–WP9，可并行，但共享契约版本固定 | 每驱动单元+合约+真库矩阵全绿；不再有 prod-only 的 hidden cast/fake-only 能力 |
| 4. 领域与体验 | WP10、WP11 | 设置/导出/错误/JSON/ROWID/外置驱动真实链路 E2E 全绿；所有 UI 开关读写有效 |
| 5. 文档与门禁 | WP12 | `verify:release` 全绿且无必需 skip；文档逐条与代码一致；旧兼容代码/半成品字段清零 |

## 5. 最终验收清单（逐项打勾才能称完成）

- [x] P0 SQL 词法/门禁绕过全部有回归并被拒绝；Host 取租约后用实时 `session.authoring` 重切整段脚本，边界、条数或风险变化即拒绝；MySQL 词法状态刷新失败会作废会话。
- [x] 安全/只读/AI 策略只有一个门禁入口，使用会话有效上下文；无法确定时拒绝。四驱动无绕路。
- [x] ResultSource 状态机在虚拟时间/故障注入/真实 DB 下：末页 release 不挂；TTL/失效/shutdown 有界；无幽灵 hasMore、无兄弟结果丢失、非 active 不会推进；`next()` 的动态 status 也作为正式结果保留。
- [x] Host→Client 全链路：所有结果集（预先/动态）可见；两个都分页时都能取完；关闭一个标签不破坏另一个；reconnect/resync 不丢行不丢诊断；浏览器真实 result/output store 场景通过稳定 event id 去重。
- [x] 事务：MySQL 死锁、SQLite OR ROLLBACK、Oracle ALTER SESSION/DDL/手写 COMMIT、PG aborted/savepoint 全部状态正确；`TransactionStatus` 是可判别联合，不出现假提交/applied:true；未知 disposition 或状态读取失败会销毁会话并标 lost。
- [x] 每驱动声明支持的能力都有可执行合约与真库证据：cancel/kill/continue/next/outParams/warnings/status/savepoint/describe/kill modes/buildBatch/错误/词法（OceanBase 两个可选商用/预览 URL 除外）。
- [x] `maxRows`、`maxBytes`、`maxCellBytes`、`timeoutMs` 在首读与续取都进入正式 SDK 请求并由 Host 透传；SQLite、MySQL、PostgreSQL、Oracle 的页字节预算均有边界回归，无界返回路径已消除。
- [x] 类型/值：TEXT 文本、decimal 负零/巨大指数、NUMBER/INTERVAL、bytes 长度、截断文本/LOB、JSON 大整数（复制/查看/导出）、opaque literal 全部正确。
- [x] 导出：CSV 公式防护覆盖表头和所有值/标记；NULL 与同文本可区分；重名保留原名且唯一；JSON raw 不重写；INSERT 失败值有计数。
- [x] 编辑/对象：四驱动 buildBatch 真实可用并按参数预算分批；截断值不参与 WHERE；Oracle ROWID 可读写；同义词搜索和列头提示完整。
- [x] 设置页用强类型 `RuntimeSettingsView` 实际修改并持久化 CSV 防护/NULL 文本；错误卡覆盖历史/通知/任务/状态栏/结果/AI；外置驱动加载/卸载全链路刷新、owner-bound ticket、摘要版本和快照清理一致。
- [x] 当前文档无旧版本/旧字段/硬编码漂移数字；`check:docs` 校验链接、版本、历史迁移说明与发布门禁描述。
- [ ] **待提交后复跑**：当前工作区包含用户未提交改动，`verify:release` 已在完整改动上连续两遍通过；形成 clean checkout 后按同一命令再跑一次即可完成最终的仓库洁净性确认。

## 6. 不应再采用的修补方式

- 不在 Host 给某个产品的非法行为加“兜底 if”：例如扫描失败回退原 SQL、`!open` 一律报 implicit commit、`hasMore` 与游标分开猜、resultStore 只 reload 单个 id。
- 不把风险规则做成更多可选字段再由 fake 驱动证明；不把关键断言降级成“方法存在”。
- 不在 Client 用轮询掩盖缺失的 source feed；不把旧 `terminal.resultIds` 再扫描一次当作动态结果方案；不通过只要“能取到某页”就宣称多结果完成。
- 不对旧协议加兼容适配；先冻结并改完整新契约，再一次切换生成物、Host、Client、驱动、测试和文档。

## 7. 2026-12-25 实施落地记录

### 7.1 已完成并验证

- **SDK / 词法 / 门禁**：严格 manifest/schema、bytes/decimal/截断/literal 不变量、sidecar、buildBatch 合约检查均已落地。`DriverSession.authoring` 必填；Host 取租约后按实时 profile 重切整段脚本并比较条数/边界/风险，旧的预切分绕过被封死。MySQL 在 `sql_mode` 变更后必须成功回读，失败即标 broken。`maxBytes` 与 `timeoutMs` 已进入正式 `ExecuteRequest` / `ContinueRequest`。
- **结果源与多结果**：`ResultSourceManager` 用成员集合 + 两阶段关闭，动态 `next()` 的 rows 与 status 都成为正式 child；`fetchMore` 的 `related` 同包返回新 child、追加页与归属诊断。Host 为每条诊断分配稳定 `eventId`，Client OutputStore 仅按 event id 幂等消费，不再复制 `next()` warning 到主/兄弟两页。
- **事务**：`TransactionStatus` 为 `none | open | ended(disposition)` 判别联合；MySQL 死锁报 `error-rollback`、SQLite `OR ROLLBACK` 报 `error-rollback`、PG aborted COMMIT 报 `rolled-back`、Oracle 按 `transactionInProgress` 报明确结束态。每条语句成功/失败后都复核；status 读取失败或 disposition unknown 立即销毁会话并标 lost。编辑成功也只认提交类 disposition。
- **四驱动**：SQLite 截断 fail-closed、请求 deadline、RETURNING/savepoint/目录；PostgreSQL portal + pending 队列的 maxBytes/maxCellBytes、辅助类型解析、cancel/TLS、notice/isolation、EXPLAIN options；MySQL TEXT/maxCellBytes/maxBytes、参数化分页/EXPLAIN、死锁刷新/TLS/sql_mode、目录/warnings；Oracle LOB/值、cursor pending 队列 maxBytes、ALTER SESSION/managed、PL/SQL 编译、ROWID、planner options。PostgreSQL 完整支持 EXPLAIN verbose/buffers/costs/timeoutMs；MySQL/Oracle 对无对应语法的选项明确 `unsupported`，不静默忽略。
- **Host 领域与 Client**：CSV/INSERT/JSON 无损、EditService COMMIT 校验和分批、HistoryRecord v2 且 history domain 升级 v2 + `backup-and-skip`、强类型 `RuntimeSettingsView`、统一 ErrorCard、Explain options 全链路、外置驱动静态 manifest 预检 + 内容快照 + 60s 一次性且绑定 owner 的 ticket + 卸载删除快照/过期 GC + 审计 path/digest、对象同义词/ROWID/列头与 resync 语句事实均已落地。
- **发布门禁**：`check:release-env` 强制四个社区数据库 URL；`check:docs` 校验当前文档链接/版本/迁移与门禁陈述；`verify:release` 连续两轮执行 build、strict typecheck、746 项测试、架构/体积检查、文档检查和 6 项 Chromium E2E。最新两轮均为 744 通过 / 2 个可选 OceanBase skip / 0 失败，浏览器 6/6；四驱动真库矩阵（MySQL 8.4.13、PostgreSQL 14.25/17.12、Oracle 26ai Free 23.26.3.0.0）通过。核心 shell 实际 123,094 字节，warning 重新基线到 124 KiB，hard 保持 136 KiB。

### 7.2 经确认保留的设计取舍

- 组级结果变更使用 `fetchMore.related` 的显式增量并同步注册真实 Client store，而不是增加独立 watch RPC；终态后的变化只发生在一次明确 fetch 中，响应携带完整 child info/rows/diagnostics，重放可幂等应用。
- MySQL 的 `mysql2` 可能先收齐单次服务器响应；驱动保证交给 Host 的规范 CellValue 页面遵守 `maxCellBytes` 与 `maxBytes`，不声称能限制网络库内部缓冲。这是库层边界，不影响 Host 实际存储与 UI 可见预算。

### 7.3 剩余的验证边界

- 所有本地代码改造项已完成，没有已知未实现审计项。仅 OceanBase MySQL 预览矩阵与 OceanBase Oracle 商业租户仍需各自真机/租户复核；它们是可选 URL，不阻塞社区发布门禁。
- 用户未要求提交代码，因此当前验证是在包含全部未提交改动的真实工作区完成；提交形成 clean checkout 后按清单最后一项复跑 `verify:release`。
