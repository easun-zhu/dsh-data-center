# 事务与执行计划

本页说明 SQL 标签的手动事务（由 Host 持有、绑定到标签）与工具栏「执行计划」按钮：事务怎么开启、提交、回滚与丢失，事务条上能看到什么，驱动如何报告服务器事实，以及各数据库的预估 / 实际执行计划怎么取、怎么读。标签与连接的绑定见 [sql-editor.md](sql-editor.md)，AI 侧的 `db_explain` 见 [ai-dba.md](ai-dba.md)。

## 目录

- [事务由 Host 持有](#事务由-host-持有)
- [互斥、空闲与丢失](#互斥空闲与丢失)
- [事务条](#事务条)
- [驱动怎么报告状态](#驱动怎么报告状态)
- [事件流与重放](#事件流与重放)
- [执行计划](#执行计划)
- [相关页面](#相关页面)

## 事务由 Host 持有

事务由 Host 的 `TransactionManager` 持有，每条事务钉住一条专用会话租约，owner 是 SQL 标签：一个标签同一时刻最多一个事务，而且必须开在它当前的 target generation 上（连接版本、库、访问模式任一不同就是另一个目标，Host 不会悄悄复用）。没有通用连接池，事务租约也不与浏览、结果续取或导出共享。

提交模式是标签级开关。工具栏第二行那个按钮在「自动提交」与「手动提交」之间切换：自动提交下每次运行结束即释放会话；切到「手动提交」后，下一次点「执行当前」或「执行全部」时 Host 先 `beginTransaction`（带上事务条里选好的隔离级别与只读），再把这次 run 挂到该事务上，之后这个标签的每条语句都在事务里跑。标签有活动事务时不能切回自动提交，界面提示「当前标签有未结束的事务，请先提交或回滚」。

「提交」「回滚」结束当前标签的事务；两者在没有活动事务或事务忙（有语句正在执行）时都禁用。提交的结果以服务器回答为准：中止的事务被服务器回滚时，通知写「提交实际被服务器回滚：事务中有语句失败」，而不是「已提交」。

关闭一个仍有活动事务的 SQL 标签会弹「关闭含未提交事务的标签」，让你选「回滚并关闭」或「提交并关闭」；提交或回滚失败时标签保持打开。

## 互斥、空闲与丢失

同一事务租约是一条严格的 FIFO 互斥队列：run 从拿到 permit 到结束一直持有它，后来的 run 按先后顺序排队，被唤醒者直接拿到所有权，不会一拥而上。「提交」「回滚」、建立保存点与回滚到保存点只在没人持有 permit 时接受，否则返回 `database/tx-busy`（「事务忙，等当前操作结束」）。

空闲：事务自最后一次使用起超过 `transactions.idleMs`（默认 300,000 毫秒，即 5 分钟；范围 30 秒–1 小时）没有新语句，Host 的 sweep 以 `idle-rollback` 结束它，事件流里是一条 rollback 事件。

丢失：run 以取消、超时、断连、协议错误或 shutdown 结束（`database/timeout`、`database/cancelled`，或错误 kind 为 `disconnect` / `protocol` / `unknown` / `cancelled` / `timeout`），或语句之后读不到事务状态时，事务进入 `lost`：Host 销毁底层物理会话（服务器会在连接关闭时回滚未提交的块），排队者收到 `database/tx-lost`，事务从列表消失，标签回到「手动：下一次运行时开启事务」。`lost` 的事务从不宣称可提交，你只能开一个新事务。连接被编辑、凭据或驱动变更时，该连接上的活动事务同样标 `lost`（fence reason `target-invalidated`）。

## 事务条

手动提交模式下（无论有没有活动事务）工具栏下方多一行事务条，开头是「本标签事务」。

没有活动事务时，它决定下一次 BEGIN 怎么开：「下一次运行开启事务：」后面的隔离级别下拉只列驱动 `transaction.managed` limits 里 `isolations` 声明的档位（首项「服务器默认」），「只读开始」复选框只在 `readOnlyBegin` 为 true 时出现。所选的值按标签保存，随下一次 run 的 `beginTransaction` 发出；标签重绑到另一连接后，新产品不接受的选项会被自动清掉，不会把旧选择盲发出去。

有活动事务时，它显示服务器回报的事实：隔离级别（如「隔离：读已提交」）、「只读」、语句数（「N 条语句」）、保存点列表。保存点只在 `savepoints` 为 true 的产品显示：「+ 保存点」输入名字（默认 `sp1`、`sp2`…，只接受字母、数字、下划线且以字母或下划线开头，最长 64 字符）后点「建立」；点某个保存点回滚到它（先确认「回滚到此处」：撤销它之后执行的语句，保存点本身保留，之后建立的保存点会被丢弃）。回滚到保存点也会清掉 PostgreSQL 的中止标记。

`aborted`（PostgreSQL 块内某条语句失败后）时事务条以红字提示「⚠ 已中止：本事务有语句失败，后续语句被拒绝，提交实际会回滚；只能回滚」，工具栏的事务状态同样红显。此时「提交」仍可点，但先弹「事务已中止」确认，确认按钮写明「仍要提交（服务器将回滚）」；Host 仍会发 COMMIT，再按 `status()` 的 disposition 如实记为 `ROLLBACK`。

## 驱动怎么报告状态

驱动通过 `transaction` facet 的 `status()` 报告服务器真相。它是一个判别联合，而不是一对布尔值——事务没了的时候，布尔值说不出服务器是提交了、回滚了还是在不可知的点断了连接：

```ts
type TransactionStatus =
  | { state: 'none' }
  | { state: 'open'; aborted: boolean; isolation?: IsolationLevel; readOnly?: boolean }
  | { state: 'ended'; disposition: 'committed' | 'implicit-commit' | 'rolled-back' | 'error-rollback' | 'unknown'; reason?: string }
```

每条语句之后 Host 都读一次 `status()`：`open` 就更新隔离级别、只读与中止标记；`ended` 且 disposition 为 `committed` 或 `implicit-commit`（例如 MySQL / Oracle 的 DDL 隐式提交）按提交处置，并通知「这条语句隐式提交了事务（例如 DDL）；事务已结束，下一条语句在事务外运行」；`rolled-back` / `error-rollback`（SQLite `OR ROLLBACK`、`RAISE(ROLLBACK)` 等）按回滚处置；`none`、`unknown` 或状态读取失败都无法证明结果，事务标 `lost` 并销毁会话。`unknown` 必须带 `reason`。

提交与回滚同样只认服务器事实：`commit()` 之后 `status()` 必须是 `ended`，且 command tag 与 disposition 一致（`COMMIT` 对 `committed`，`ROLLBACK` 对 `rolled-back` / `error-rollback`），否则 `database/tx-lost`。COMMIT / ROLLBACK 超时、被取消或抛错时 Host 不会再发第二条命令，而是直接销毁物理会话，让服务器回滚。Host 绝不从布尔值猜提交。

隔离级别、保存点、只读 BEGIN 都是 `transaction.managed` 这一个能力的 limits（`isolations` / `savepoints` / `readOnlyBegin`），不是独立的能力 id；核心注册的 13 个能力 id 见 `packages/data-center/src/shared/features.ts`。各产品的取值见 [支持矩阵](../drivers/support-matrix.md)。

## 事件流与重放

`watchTransactions(afterSeq)` 以带 `seq` 的 `tx/state` 事件流推送每一次状态变化（`begin` / `aborted` / `implicit-commit` / `rollback` / `idle-rollback` / `lost` / `savepoint` / `rollback-to` / `commit`），每个事件带上当时的 `aborted` 标记，观察者无需自己推断。Host 先订阅再读日志，所以不会丢事件；客户端刷新页面后从 `afterSeq` 重放对账，若该位置已被环形缓冲淘汰则收到 `database/events-resync-required`，客户端用 `listTransactions()` 对账后从 `minSeq - 1` 续读。日志容量由 `query.eventLogEntries`（默认 2,048 条）限制。

界面据此即时通知两类必须看到的事实：块被中止，以及某条语句隐式提交结束了事务。每次事件之后客户端都重新读列表，列表 RPC 才是权威视图。

## 执行计划

工具栏只有一个「执行计划」按钮，点击后默认请求**估计执行计划**（`analyze: false`）：只读取优化器估算，不执行语句，只接受单条 SQL。按钮按驱动的 `planner.estimated` 能力门禁；未声明或 probe 因版本、权限拒绝时禁用并保留驱动给出的悬停提示。

结果区多一个「执行计划」标签（带 × 可关）：标题为「估计执行计划」与生成时间，默认显示归一化的计划树表——「操作」（按深度缩进）、「表」、「索引 / 访问方式」、「估计行」、「成本」，下方「涉及对象」列出各表的估计行与索引。标题行在「查看原始计划」之前提供「查看实际执行计划」按钮；「查看原始计划」切到服务器原文，驱动没有可归一化的算子节点时直接显示原文并提示；「原始执行计划数据」折叠区是驱动的 raw JSON。

预估计划的取法按产品区分：Oracle 使用 `EXPLAIN PLAN` + `SYS.DBMS_XPLAN.DISPLAY`，因此探针要求当前模式可读或可写 `PLAN_TABLE`；OceanBase Oracle 直接执行 `EXPLAIN <SQL>` 并读取返回的 `Query Plan` 文本，探针也执行 `EXPLAIN SELECT 1 FROM dual`，**不依赖 `PLAN_TABLE`**，解析器会识别 OceanBase 的 `OPERATOR / NAME / EST.ROWS / COST / EST.TIME(us)` 计划表。OceanBase MySQL 仍走 `EXPLAIN FORMAT=JSON`（失败回退传统计划表）。目录与状态查询中的静态字典视图（`ALL_OBJECTS`、`ALL_TAB_COLS`、`ALL_USERS`、`PRODUCT_COMPONENT_VERSION` 等）和 `DBMS_METADATA` 显式使用 `SYS.*`，不会跟随 `CURRENT_SCHEMA` 落到业务 schema。性能视图按产品区分：原生 Oracle 的 `V$*` 是公共同义词（指向 `SYS.V_$*`），保留裸名；OceanBase Oracle 的性能视图实体在 `SYS.V$*` / `SYS.GV$*` 下，业务会话的 `CURRENT_SCHEMA=GAPS` 会把裸 `v$session` 解析成 `GAPS.V$SESSION` 并报 ORA-00942，因此驱动对 OceanBase Oracle 统一生成 `SYS.V$SESSION`、`SYS.V$SQL` 等限定名。

点击「查看实际执行计划」会请求实际计划（`analyze: true`）：语句会真实执行，所以 Host 只接受被分类为 `read` 的单条语句，其他语句报 `database/policy-denied`。该按钮按驱动的 `planner.analyze` 能力门禁；驱动只提供估计计划或 probe 因权限、版本拒绝时按钮置灰不可点击，鼠标悬停显示具体原因。取回后计划标题变为「实际执行计划」，计划树增加「实际行」「实际耗时」（ms）列；此时不再显示「查看实际执行计划」按钮，再次点击工具栏的「执行计划」可回到估计计划。「让 AI 分析」把 SQL 与当前这份计划作为引用放进当前连接绑定的 AI 对话草稿，不自动发送。

各数据库实际计划的取法如下：

| 数据库 | 实际计划的取法 | 门禁 |
|---|---|---|
| MySQL / OceanBase-MySQL | `EXPLAIN ANALYZE` 的树形文本或 OceanBase 虚线表，按缩进解析成算子树（估计行 / 成本与实测行 / 耗时）；OceanBase 由真实探针决定 | MySQL ≥ 8.0.18；OceanBase 按探针 |
| PostgreSQL | `EXPLAIN (ANALYZE, FORMAT JSON)` | 最低 12 |
| Oracle（原生） | 把语句包成 `FETCH FIRST 1000 ROWS ONLY` 并加 `GATHER_PLAN_STATISTICS` 提示真跑一遍，再通过 `V$SESSION.PREV_SQL_ID` 定位游标、用 `DBMS_XPLAN.DISPLAY_CURSOR(sql_id, child_number, format)` 读回运行时统计 | `V$` 目录可读，否则按钮禁用并说明 |
| OceanBase Oracle | 把语句包成 `FETCH FIRST 1000 ROWS ONLY` 真跑一遍（不加 Oracle 专用的 `GATHER_PLAN_STATISTICS` 提示），紧接着用 OceanBase 自己的 `SELECT * FROM TABLE(SYS.DBMS_XPLAN.DISPLAY_CURSOR())` 读取会话最近一次执行计划，解析 `REAL.ROWS / REAL.TIME(us)` 作为实际行与实际耗时；不访问 `V$SESSION` / `V$SQL_PLAN` / `PLAN_TABLE` | `DBMS_XPLAN.DISPLAY_CURSOR()` 可执行；探针会完整跑一遍该路径，不可用时按钮禁用并说明 |
| SQLite | 不提供 | — |

界面默认展示估计计划，实际计划通过「查看实际执行计划」显式触发。AI 工具 `db_explain` 默认拿估计计划（不执行语句、不需要审批），`analyze: true` 才走实际计划并过审批，语义见 [ai-dba.md](ai-dba.md)。

## 相关页面

- [sql-editor.md](sql-editor.md)：SQL 标签、执行、取消与超时
- [results-and-export.md](results-and-export.md)：结果区标签条与「发给 AI」
- [ai-dba.md](ai-dba.md)：`db_explain` 与审批门
- [connections.md](connections.md)：只读连接与目标失效
- [../drivers/support-matrix.md](../drivers/support-matrix.md)：各产品的 `transaction.managed` limits 与执行计划能力
- [settings.md](settings.md)：`transactions.idleMs` 等部署限制
