# 设置与配置

本页说明 dsh-data-center 的全部设置入口与它们落在哪：工作台页头的五个弹框（常规 · AI 策略 · 驱动 · 高级 · 诊断）、每项的含义、默认值与范围，以及部署 Config 在 profile 里的位置与生效时机。插件不往 DSH 设置页注册任何条目，五个弹框随懒加载的 `settings` chunk 按需打开。连接与驱动的安装见 [install.md](install.md) 与 [connections.md](connections.md)。

## 目录

- [常规](#常规)
- [AI 策略](#ai-策略)
- [驱动](#驱动)
- [高级](#高级)
- [诊断](#诊断)
- [部署配置怎么写](#部署配置怎么写)
- [相关页面](#相关页面)

工作台页头右侧一行五个按钮，点一个开对应弹框，再点同一个关闭；同一时刻只开一个。

## 常规

标题「常规设置」，三组：

- 「工作台偏好」：「界面语言」下拉（中文 / English）与 DSH 的语言设置共用，切换调用 `locale.setLocale`，整个 DSH 客户端都随之切换；「关键字大小写」（「大写（SELECT）」/「小写（select）」/「保持原样」）与「缩进」（2 空格 / 4 空格 / Tab）决定工具栏「格式化」的样式，存在本机工作区偏好里。
- 「结果集」：「结果集样式」下拉（网格边框 / 简洁横线 / 紧凑网格，默认网格边框）、「字段对齐」下拉（居左 / 居中 / 居右，默认居中）、「行底色」的「斑马纹」独立开关（默认勾选，可与任意样式叠加；明确取消后保持取消）；三者只影响显示，修改后立即作用于已打开的结果集，不重新查询数据库。「每次取回」`fetchSize`（50 / 100 / 200 / 500 / 1000 / 2000 / 5000 行，默认 200）；「单结果行数上限」1,000–1,000,000（默认 100,000）；「单结果大小上限（MB）」8–4096（默认 64），先到为准。「下一页」「查看全部」受此限制，后台导出不受限。这些值存在 workspace 域，创建 run 时快照并由 Host 按硬上限 clamp（`fetchSize` ≤ 5,000、`maxRows` ≤ 1,000,000、`maxMb` ≤ 4,096），所有结果合计还受部署的 `results.maxTotalMb` 约束。
- 「执行历史」：「记录我手动运行的 SQL」开关（默认开，见 [history-and-tasks.md](history-and-tasks.md)）与「清空历史」（需确认，审计日志不受影响）。

## AI 策略

标题「AI 执行策略」。这些开关只限制 AI：你在工作台手动执行不受限制，但仍受连接只读设置和数据库账号权限约束。策略存放在本机，属于 policy 而非部署 Config，修改后立即作用于下一次 AI 执行，不需要重载插件；弹框里显示当前修订号。每个开关的语义与审批门见 [ai-dba.md](ai-dba.md)。

| 分组 | 开关 | 默认 |
|---|---|---|
| 写入数据 | 允许 AI 执行 INSERT / UPDATE / DELETE | 开 |
| 结构变更 | 允许 AI 执行 CREATE / ALTER | 开 |
| 结构变更 | 允许 AI 执行 DROP / TRUNCATE | 关 |
| 维护与授权 | 允许 AI 执行 GRANT / REVOKE | 关 |
| 维护与授权 | 允许 AI 调用存储过程 / 函数 | 开 |
| 维护与授权 | 允许 AI 维护操作（SET 等） | 关 |
| 维护与授权 | 允许 AI 执行无法归类的语句（不建议） | 关 |
| 审批规则 | 允许的类别执行前仍需审批（`confirmBeforeRun`） | 开 |
| 审批规则 | 无 WHERE 的 UPDATE / DELETE 必须审批（`confirmNoWhere`） | 开 |

「工作台预设能力」决定 Database workbench 预设给 AI 对话挂载哪些 Standard 模式能力；DBA 人设与 `db_*` 工具始终开启，不可关。改动即重新注册预设：对新对话立即生效，已打开的对话重新打开后生效，不需要重启。每一行 Standard 模式的行恰好归一个开关（`npm run check:preset-drift` 核对）。

| 开关 | 归属的 Standard 行 | 默认 |
|---|---|---|
| Shell（pwsh / bash） | `tool-bash` · `tool-pwsh` | 开 |
| 文件读写与搜索 | `tool-fs` · `tool-fs-search` | 开 |
| Skills | `skill-filesystem` · `tool-skill` | 开 |
| 联网搜索 / 抓取 | `tool-web` | 开 |
| 子代理 | `tool-subagent-control` · `tool-subagent` · `tool-subagent-fork` | 开 |
| Plan mode | `planning` | 开 |
| 上下文自动压缩 | `compaction` | 开 |
| 目标 / 后台任务 / 定时任务 | `command-goal` · `tool-goal` · `tool-jobs` · `tool-schedule` | 开 |
| 仓库指令（AGENTS.md 等）与时间上下文 | `agent-instructions` · `time-context` | 开 |
| 向用户提问、待办清单与进度更新 | `progress-updates` · `tool-ask-user` · `tool-todo` | 开 |
| cordis 检查、present、文档工具与插件管理 | `tool-cordis` · `present` · `tool-document` · `tool-plugin-manager` · `tool-plugin-market` | 开 |

## 驱动

标题「驱动管理」，自上而下三组：

- 「Java 运行时」：所有 JDBC 驱动共用的 Java（需要 Java 11 或更高）。显示当前来源与版本（「指定目录」「驱动覆盖」「JAVA_HOME」「PATH」「常见安装目录」或「未找到 Java」），「测试」重新探测，「配置…」打开「Java 运行时」弹框：Java 目录可选「自动检测（推荐）」（按 JAVA_HOME → PATH → 常见安装目录查找）或「指定目录」（桌面版有「浏览…」走系统对话框）；JVM 参数有「最大堆内存（MB）」128–8192（默认 512，每个 JVM 的 `-Xmx` 上限）与「空闲退出（分钟）」1–240（默认 5）；「运行中的 JVM」表列出每个 JVM 的驱动、状态（运行中 / 启动中 / 空闲）、内存与 PID——每个驱动组一个进程，数据库类型、驱动版本、Java 目录、JVM 选项都相同的驱动共用，驱动类只加载一次。未安装 `@dsh-data-center/driver-jdbc` 时这组只显示「安装 JDBC 驱动包后可用」。
- 「JDBC 驱动（按数据库）」：按数据库类型列出可复用的 JDBC 家族（MySQL、PostgreSQL、Oracle、OceanBase MySQL 模式 / Oracle 模式）与自定义类型（达梦、TiDB、Kingbase…，只有 JDBC，选一个兼容模式）。OceanBase MySQL 的原生连接由独立 `driver-oceanbase` 提供；Oracle 模式由 OceanBase Connector/J 提供完整协议与类型支持，不再放在原生 Oracle 包中。每个驱动显示名称、jar 数、兼容模式、状态（就绪 / 已停用 / 需要重新确认 / 快照需要修复 / 未注册 / 缺少 Java）与动作「添加」「编辑」「卸载」；「+ 新建自定义数据库」填显示名（≤ 32 字符）与兼容模式。添加 / 编辑表单：「驱动 jar」每行一个绝对路径或「选择文件…」多选，点「识别」只读读取 jar 的 ServiceLoader 条目与 manifest，多个驱动类时下拉选择；「连接」填 URL 模板（占位符 `{host} {port} {database} {service}`，模板决定连接表单字段）、默认端口、连接属性（每行 `key=value`，兼容模式有允许列表时只列允许的键，通用模式允许任意属性）；「高级」可选「使用全局设置」或「指定目录」的 Java 运行时与逐行 JVM 选项（和全局不同的驱动独立成一个 JVM）。「测试加载」在信任之后、一个用完即弃的 JVM 里实例化驱动；「保存」消费识别时拿到的一次性 ticket，把可信 jar 复制到数据目录快照运行。卸载先断开该驱动的会话、所属 JVM 随之退出，引用它的连接记录保留但标为「驱动已卸载」。OceanBase 连接表单与原生驱动使用同一套显式接入方式：OBServer、ODP 集群、ODP SERVICE 或完整登录名；端口留空时按接入方式使用 2881 / 2883，不再从端口或用户名猜路由。
- 「驱动包」：Host 的驱动目录表（驱动 · 版本 · 产品 · 来源），内置的标「内置」，外置 node-pack 显示来源路径并可「卸载」（先断开使用它的连接的会话，需确认）。下方输入本地驱动包目录的绝对路径（桌面版有「浏览…」）后「加载」：先弹信任确认（驱动包是任意 Node 代码，会以本插件的权限在 Host 进程中运行），确认后 Host 只读校验 `package.json#dshDataCenter.manifest` 指向的纯 JSON manifest 并返回内容摘要与 60 秒一次性 ticket，再凭 ticket 导入；加载后立即出现在连接表单的产品列表里。没有静态 manifest 的旧包不再接受。「刷新」重读目录；页脚显示驱动 API 版本与外置驱动包数。

## 高级

标题「高级设置」。这些上限来自插件的部署 Config，保存在 DSH profile 的 `cordis.patch.yml`；保存后在下一次操作边界生效，不打断已经开始的语句；工作台偏好只能在这个范围内调低。最上面单独列出最常改的「单条语句超时（毫秒）」与「整次运行超时（毫秒）」，「全部限制项（N）」展开完整分组表（限制项 · 生效值 · 最小 · 最大 · 默认；修改后按回车或失焦保存；显示「来源：config」），「全部恢复默认」一键还原；每个原始键以小字保留在名称下方，便于对照 `cordis.patch.yml`。毫秒与 MB 同时以可读形式显示（「15 秒」「1 GB」）。完整清单见下文 [部署配置怎么写](#部署配置怎么写) 的表。

## 诊断

标题「运行状态」。弹框打开且页面可见时每 5 秒轮询 `diagnostics()`，可手动「刷新」；轮询失败时保留上一次快照并提示。内容：

- 指标表（分类 · 指标 · 值）：会话（打开的会话 · 忙碌会话 · 空闲会话 · 僵尸会话）、运行（活动运行 · 排队运行）、资源（结果源 · 活动事务 · 任务队列 · generation 数）。
- 工作台版本；Generation 表（ID · 连接 · 状态 · 租约数）；计数器表按键排序列出各模块累计数（连接、supervisor、事务、任务的计数与结果数）。
- 生效 Config 与来源随同一快照返回（`config.limits` / `ranges` / `settings`），驱动目录与版本列在「驱动」表（ID · 版本 · 名称 · 产品）。

## 部署配置怎么写

部署 Config 只有一个顶层字段 `runtime`，在 schema 里是 volatile 对象：运行时每次操作边界读当前值，所以热字段（超时、并发数、TTL、配额）改了就生效，不用重载插件。Host 通过 `ctx.fiber.entry`（cordis-plugin-loader 从父作用域继承的插件行）定位本插件的 Loader 行，再用 DSH 的 `configEditor.edit(entry, …)` 写回 profile 的 `cordis.patch.yml`——「高级」弹框里的每次保存走的就是这条路，校验失败报 `database/bad-request`（未知键、非整数、越界），profile 拒绝写入报 `database/config-rejected`。全部回到默认时，`runtime` 覆盖会被整个删掉，profile 里不再留这一段。

```yaml
- insert:
    - id: database
      name: dsh-data-center
      config:
        runtime:
          query:
            statementTimeoutMs: 120000
            runTimeoutMs: 600000
          transactions:
            idleMs: 600000
```

下表按 `CONFIG_RANGES`（`packages/data-center/src/host/config.ts`）列出全部 26 项数值限制与 2 项导出设置；单位为毫秒 / MB / 字节的同时给出可读形式。

### 数据库连接

| 名称 | 含义 | 单位 | 默认 | 范围 |
|---|---|---|---|---|
| 建立连接超时 `connections.connectTimeoutMs` | 打开数据库连接时最多等待多久，超过后报连接超时 | 毫秒 | 15 秒（15,000） | 1 秒–2 分钟（1,000–120,000） |
| 关闭连接超时 `connections.closeTimeoutMs` | 关闭连接时最多等待多久，超过后不再等待，由后台再清理 | 毫秒 | 3 秒（3,000） | 100 毫秒–30 秒（100–30,000） |

### 查询执行

| 名称 | 含义 | 单位 | 默认 | 范围 |
|---|---|---|---|---|
| 单条语句超时 `query.statementTimeoutMs` | 一条 SQL 最长允许运行的时间，超过后自动取消并报超时 | 毫秒 | 60 秒（60,000） | 100 毫秒–1 小时（100–3,600,000） |
| 整次运行超时 `query.runTimeoutMs` | 一次执行（可含多条语句）的总时长上限，超过后不再执行后续语句 | 毫秒 | 5 分钟（300,000） | 1 秒–1 小时（1,000–3,600,000） |
| 取消宽限期 `query.cancelGraceMs` | 发出取消或超时后等待数据库确认已停止的时间，超过后强制断开会话 | 毫秒 | 5 秒（5,000） | 100 毫秒–30 秒（100–30,000） |
| 同时执行的运行数 `query.maxActiveRuns` | 最多同时运行多少次执行，超出的进入排队或直接拒绝 | 个 | 8 | 1–64 |
| 等待排队的运行数 `query.maxQueuedRuns` | 超出同时执行数后最多允许多少次执行排队等待，0 表示直接拒绝 | 个 | 16 | 0–256 |
| 排队等待超时 `query.queueWaitTimeoutMs` | 排队中的执行最多等待多久，超过后按「忙」失败 | 毫秒 | 10 秒（10,000） | 100 毫秒–2 分钟（100–120,000） |
| 每个连接的会话数 `query.maxSessionsPerConnection` | 每个连接最多同时打开多少个数据库会话（执行、事务、浏览各占一个） | 个 | 4 | 1–32 |
| 全部连接的会话总数 `query.maxOpenSessions` | 所有连接合计最多同时打开多少个数据库会话 | 个 | 32 | 1–256 |
| 每次执行的事件记录条数 `query.eventLogEntries` | 每次执行最多保留多少条进度事件，超过后淘汰最早的 | 条 | 2,048 | 128–16,384 |
| 事件记录保留时长 `query.eventLogTtlMs` | 执行结束后它的事件记录再保留多久 | 毫秒 | 30 分钟（1,800,000） | 1 分钟–1 天（60,000–86,400,000） |

### 数据浏览

| 名称 | 含义 | 单位 | 默认 | 范围 |
|---|---|---|---|---|
| 浏览会话空闲回收 `browse.idleMs` | 保持连接的浏览会话空闲多久后自动关闭，下次浏览时重新打开 | 毫秒 | 15 分钟（900,000） | 1 分钟–1 天（60,000–86,400,000） |
| 保持连接的浏览会话数 `browse.maxPinned` | 连接页点「连接」保持的浏览会话，所有连接合计最多多少个 | 个 | 4 | 1–16 |

### 事务

| 名称 | 含义 | 单位 | 默认 | 范围 |
|---|---|---|---|---|
| 事务空闲超时 `transactions.idleMs` | 打开的事务空闲多久后自动回滚 | 毫秒 | 5 分钟（300,000） | 30 秒–1 小时（30,000–3,600,000） |

### 结果集

| 名称 | 含义 | 单位 | 默认 | 范围 |
|---|---|---|---|---|
| 结果保留时长 `results.ttlMs` | 查询结果保留多久供翻页和继续取回，过后释放 | 毫秒 | 30 分钟（1,800,000） | 1 分钟–1 天（60,000–86,400,000） |
| 结果数据源空闲超时 `results.sourceIdleMs` | 继续取行用的数据源空闲多久后关闭；已取回的行仍可查看 | 毫秒 | 5 分钟（300,000） | 30 秒–1 小时（30,000–3,600,000） |
| 结果总内存上限 `results.maxTotalMb` | 所有结果合计最多占用多少内存，满了以后新取回的行会被截断 | MB | 16 GB（16,384） | 32 MB–64 GB（32–65,536） |

### 目录缓存

| 名称 | 含义 | 单位 | 默认 | 范围 |
|---|---|---|---|---|
| 库表列表缓存时长 `catalog.listCacheTtlMs` | 库、表、列列表缓存多久后重新读取，0 表示不缓存 | 毫秒 | 30 秒（30,000） | 0–1 小时（0–3,600,000） |

### 后台任务

| 名称 | 含义 | 单位 | 默认 | 范围 |
|---|---|---|---|---|
| 同时运行的任务数 `tasks.maxConcurrent` | 最多同时运行多少个后台任务（如导出），超出的进入排队或直接拒绝 | 个 | 2 | 1–16 |
| 等待排队的任务数 `tasks.queueMax` | 超出同时运行数后最多允许多少个任务排队等待，0 表示直接拒绝 | 个 | 16 | 0–256 |
| 任务排队等待超时 `tasks.queueWaitTimeoutMs` | 排队中的任务最多等待多久，超过后按「忙」失败 | 毫秒 | 10 秒（10,000） | 100 毫秒–2 分钟（100–120,000） |
| 每个任务的日志大小 `tasks.logBytes` | 每个任务最多保留多少日志，超过后最早的日志被淘汰 | 字节 | 256 KiB（262,144） | 16 KiB–4 MiB（16,384–4,194,304） |
| 任务产物保留时长 `tasks.artifactTtlMs` | 导出文件等任务产物生成后保留多久，过期后不能再下载 | 毫秒 | 1 天（86,400,000） | 1 分钟–7 天（60,000–604,800,000） |
| 单个产物大小上限 `tasks.artifactMaxMb` | 单个导出文件最大多少，超过后任务失败并删除半成品 | MB | 1 GB（1,024） | 1 MB–16 GB（1–16,384） |
| 任务产物总容量 `tasks.artifactTotalMb` | 全部任务产物合计最多占用多少磁盘，满了以后拒绝新任务 | MB | 5 GB（5,120） | 64 MB–64 GB（64–65,536） |

### 导出

| 名称 | 含义 | 类型 | 默认 |
|---|---|---|---|
| CSV 公式注入防护 `exports.csvFormulaGuard` | 导出 CSV 时以 =、+、-、@、制表符或回车开头的文本前置单引号，避免表格软件把它当公式执行；数字不受影响 | 布尔 | 开 |
| CSV 的 NULL 标记 `exports.csvNullText` | 导出 CSV / Markdown 时 NULL 单元格写入的文本，留空则保持空单元格 | 文本（≤ 32 字符） | （空） |

## 相关页面

- [README.md](README.md)：工作台总览与界面布局
- [install.md](install.md)：把插件装进 profile
- [connections.md](connections.md)：连接、凭据与只读
- [ai-dba.md](ai-dba.md)：策略开关与预设能力的语义
- [history-and-tasks.md](history-and-tasks.md)：执行历史与任务保留
- [../architecture/runtime-and-sessions.md](../architecture/runtime-and-sessions.md)：运行时如何消费这些限制
