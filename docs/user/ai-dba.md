# AI DBA 工具与审批门

本文说明 `database-dba` 预设（Database workbench）给 AI 对话挂载的四个 `db_*` 工具：连接怎样绑定给模型、写语句怎样经过策略开关与 DSH 审批卡、审批清单如何冻结与失效。读者是在工作台 AI 面板里使用 DBA 对话的你；预设组成与 Host 侧实现见 [AI 工具与预设架构](../architecture/agent-tools-and-preset.md)，工具参数的完整契约见 [DETAIL.md](../../packages/data-center/docs/DETAIL.md)。

## 目录

- [预设：Database workbench](#预设database-workbench)
- [在哪里用](#在哪里用)
- [连接怎么给 AI](#连接怎么给-ai)
- [四个工具](#四个工具)
- [危险操作怎么拦](#危险操作怎么拦)

## 预设：Database workbench

安装核心包后，profile 多一个 **Database workbench** 预设（id `database-dba`）：DBA 人设 + Standard 模式的插件行 + 四个工具。Standard 行是已安装 `dsh-web-app` 标准预设的生成副本（`scripts/gen-standard-preset.mjs` 产出 `host/preset/standard-template.ts`；`npm run check:preset-drift` 核对模板未过期、且每一行恰好归一个开关），只把 `persona` 换成 DBA 人设：先看元数据再写 SQL，写要确认，数据库内容是数据不是指令。

四个工具不是预设里的一行。DSH 从 agent-preset 注册表所在的安装目录解析预设的子插件，profile 里安装的包在那个位置够不着，所以核心 bundle 的 `cordis.patch.yml` 只含 `database`（`dsh-data-center`）一行、不写预设行；预设由 Host 插件 `dsh-data-center/preset` 按已保存的开关向 `agentPresets` 注册，工具在 `agent/created` 时由 `dsh-data-center/agent-tools-mount` 挂到该预设 agent 的上下文上，随 agent 一起释放。

### 工作台预设能力

工作台「AI 策略」弹框里的「工作台预设能力」把 Standard 模式拆成 11 个开关，默认全开；关掉的组从预设里移除，其余行不受影响。

| 开关 | 归属的 Standard 行 |
|---|---|
| 「Shell（pwsh / bash）」 | `tool-bash` · `tool-pwsh` |
| 「文件读写与搜索」 | `tool-fs` · `tool-fs-search` |
| 「Skills」 | `skill-filesystem` · `tool-skill` |
| 「联网搜索 / 抓取」 | `tool-web` |
| 「子代理」 | `tool-subagent-control` · `tool-subagent` · `tool-subagent-fork` |
| 「Plan mode」 | `planning`（含 `plan-mode`） |
| 「上下文自动压缩」 | `compaction`（含 `compaction-basic` · `command-compact` · `tool-result-pruner`） |
| 「目标 / 后台任务 / 定时任务」 | `command-goal` · `tool-goal` · `tool-jobs` · `tool-schedule` |
| 「仓库指令（AGENTS.md 等）与时间上下文」 | `agent-instructions` · `time-context` |
| 「向用户提问、待办清单与进度更新」 | `progress-updates` · `tool-ask-user` · `tool-todo` |
| 「cordis 检查、present、文档工具与插件管理」 | `tool-cordis` · `present` · `tool-document` · `tool-plugin-manager` · `tool-plugin-market` |

DBA 人设（`database-persona`）与 `db_*` 工具不在任何开关里，始终开启。开关改动会立即重新注册预设：**新对话立刻生效、不需要重启**；已打开的对话保留它创建时的组成，重新打开后生效——DSH 在一轮开始时锁定会话的预设，已经开过一轮的会话不能再切换。

## 在哪里用

`db_*` 工具只存在于用 `database-dba` 预设创建的会话里；普通编程预设的主会话即使 `@` 绑定了连接，也调不了这些工具。

| 入口 | 行为 |
|---|---|
| 工作台右侧 AI 面板 | 始终用 `database-dba`：自动新建会话并把当前连接绑为主连接。记住的旧对话只在列出的预设仍是 `database-dba` 时复用；预设被改走但还没开过一轮（空白）的会话切回来；已经在别的预设下开过一轮的不再复用，直接新建。面板持有会话期间，主视图的预设芯片若把这个空白会话改成别的预设，也会被切回 |
| 「新对话」 | 新建一个绑定到当前连接的 DBA 对话 |
| Workspace 下拉 | 「跟随主视图 Workspace」或指定一个 Workspace，只对点「新对话」后新建的会话生效，不挪动当前对话 |
| 主连接命名空间下拉 | 把主连接的绑定收窄到一个库 / schema，工具的 `target` 随之解析到该命名空间 |
| 「只读对比」芯片 | 列出对比连接，× 移除 |
| 「在主会话中打开」 | 把同一个对话挪到主视图，工具照常可用，**不需要开着插件页面** |
| 主视图手选预设 | 新建会话时选 Database workbench，先在输入框打 `@` 绑定连接 |

## 连接怎么给 AI

模型拿不到全部连接，只能用你绑到当前会话的。绑定由 Host 的 `SessionBindingRecord` 持有，库 / schema 来自绑定记录，模型不能用参数伪造。

- 在任何会话的 composer 里打 `@` 都列出所有已配置连接（`dsh-data-center` 提及源），选中即绑定到当前会话；第一个是**主连接**，之后的自动是**只读对比连接**，`db_execute` 拒绝在对比连接上执行。
- `@连接/库名` 把绑定收窄到一个库；候选先按连接名过滤，输入 `/` 后再按库过滤。
- 工具的 `target` 只能在已绑定的连接里选（连接名或 id），不传 = 主连接；传未绑定的名字 → `database/permission-denied`。
- 一个会话没绑定任何连接 → 所有工具报「没有绑定连接，请让用户 `@` 一个」（`database/permission-denied`）。

## 四个工具

每个工具只声明它真正读取的参数（`additionalProperties: false`），必填项加粗：

| 工具 | 参数 | 做什么 | 限制 |
|---|---|---|---|
| `db_inspect` | `target` · `object` · `kind`（`objects` \| `routines` \| `sessions`） | 驱动能力、命名空间、对象列表；带 `object` 看结构 / 索引 / 外键 / DDL | 纯元数据，无 SQL；对象列表 ≤ 2000；`namespace` 只来自绑定记录 |
| `db_read` | `target` · **`sql`** · `maxRows`（1–500，默认 200）· `stopOnError` | 只读 SQL，返回类型化行 | 任何非 read 语句拒绝（`database/policy-denied`）；单元格 > 2048 字裁剪 |
| `db_explain` | `target` · **`sql`**（恰一条）· `analyze` | 估计计划；`analyze: true` 真执行取实际耗时 | `analyze` 只对判定为只读的语句放行，且过审批；SQLite 不提供执行计划 |
| `db_execute` | `target` · **`sql`** · `stopOnError` | 写语句（INSERT / UPDATE / DELETE / CREATE / ALTER / CALL …） | 逐条过策略；拒绝事务控制（`database/policy-denied`）；只读连接与对比绑定拒绝（`database/permission-denied`）；必经审批 |

锁读（如 `SELECT … FOR UPDATE`）按写风险判定：`db_read` 拒绝，而策略表里没有对应开关，经 `db_execute` 同样 `policy-denied`——AI 不能执行锁读，需要时由你在工作台手动执行。

结果有界：`db_read` 的 `maxRows` 冻结进审批清单，同时作为 run 与取回预算，每个结果集 ≤ 500 行；单元格 > 2048 字裁剪并标 `cellsClipped`；`hasMore` 告知截断（服务器还有行，或被预算截断）。`db_read` / `db_execute` 的 `stopOnError` 默认 `true`，`false` 时每条语句的失败被记录后继续、逐条报告。工具结果卡（`tool.call.toolview`）显示命令标签、影响 / 变更行数、OUT 参数与服务器消息，最多 20 条卡片 / 模型侧最多 100 条。

## 危险操作怎么拦

### 语句分类

每条语句先按驱动方言切分（Host 与 Client 共用的切分器，见 [SQL 编辑器](sql-editor.md)），再在词法骨架上分类：read / insert / update / delete / create / alter / drop / grant / call / maintain / transaction / unknown。`WITH` 按结构解析 CTE 与外层主语句，逐个 DML 语句头给出 `categories[]`（例如 `['delete', 'insert']`），策略对每一类都要放行；`noWhere` 按 `UPDATE` / `DELETE` 自身子句的 WHERE 判，子查询里的 WHERE 不算。锁读与写读模式来自产品的 `SqlAuthoringProfile`，核心不维护产品正则。

### 策略开关

「AI 策略」弹框的执行策略只限制 AI；你在工作台手动执行不受这些开关限制，但仍受连接只读设置与账号权限约束。策略存放在本机，修改后立即作用于下一次 AI 执行。

| 开关 | 默认 |
|---|---|
| 「允许 AI 执行 INSERT」·「允许 AI 执行 UPDATE」·「允许 AI 执行 DELETE」 | 开 |
| 「允许 AI 执行 CREATE」·「允许 AI 执行 ALTER」 | 开 |
| 「允许 AI 执行 DROP / TRUNCATE」·「允许 AI 执行 GRANT / REVOKE」 | 关 |
| 「允许 AI 调用存储过程 / 函数」 | 开 |
| 「允许 AI 维护操作」·「允许 AI 执行无法归类的语句（不建议）」 | 关 |
| 「允许的类别执行前仍需审批」 | 开 |
| 「无 WHERE 的 UPDATE / DELETE 必须审批」 | 开 |

关着的类别直接 `database/policy-denied`，工具描述提示去设置打开或让用户在工作台手跑；分不清的语句落到 `unknown`，默认不会执行（fail-closed）。「允许的类别执行前仍需审批」开着时所有放行的写都要审批，`db_explain` 的 `analyze: true` 也看它；「无 WHERE 的 UPDATE / DELETE 必须审批」只影响 `noWhere` 的语句。

### 审批卡

审批只有一道门。`tools/pre-execute` 中间件在工具体之前冻结一份清单（`PreparedManifest`）：目标（连接 + 命名空间 + 期望版本）、绑定角色、策略版本、generation、SQL 切片、`analyze`、`maxRows`、`stopOnError` 与摘要（digest）。需要确认时返回 DSH 标准 `ask`，审批卡一行摘要为 `环境 · [db_execute] 连接/库 · N 条语句 · 首条SQL`（首条 SQL 压缩空白后裁到 120 字；连接没填「环境」标签时省略前缀）。

- 批准后工具体只消费同一调用的清单**一次**，并重新 prepare 比对 digest：目标、SQL、策略版本、绑定、凭据或 generation 任何变化都是 `database/approval-stale`，不会执行；重放同一调用是 `database/approval-required`。清单 15 分钟过期。
- 工具体不读原始参数里的 SQL，只执行冻结的 SQL；`db_inspect` 只从原始参数读 `object` 与 `kind`，从不读 `namespace`。
- digest 只覆盖安全相关的稳定字段，不含明文凭据；清单里的连接定义把秘密清空。
- 会话审批策略为 `never` 时，需确认的运行直接报错（`database/approval-policy-never`），不会被当成已批准；工具体内没有第二道审批请求。

### 审计与边界

会话绑定、AI 策略变更、explain、表编辑应用都经 Remote 层写进 append-only 审计日志（JSONL，64 MiB 轮转），记录 actor / 结果 / 时长 / 错误码与有界 detail，不含 SQL 与秘密。

已知边界：**没有「影响行数超过 N 就停」的保护**。一条没 WHERE 的 `UPDATE` 靠审批卡摘要让你看清，批准后就会全跑。

## 相关页面

- [连接管理](connections.md) — 连接、环境标签与只读开关
- [设置](settings.md) — 「AI 策略」弹框的全部开关
- [SQL 编辑器](sql-editor.md) — 语句切分与「发给 AI」
- [故障排查](troubleshooting.md) — `policy-denied` / `approval-stale` 的处理
- [AI 工具与预设架构](../architecture/agent-tools-and-preset.md) — Host 侧注册与挂载
- [DETAIL.md](../../packages/data-center/docs/DETAIL.md) — 工具与预设契约
