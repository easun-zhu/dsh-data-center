# 故障排查

本页按「症状 → 原因 → 处理」整理使用 dsh-data-center 时会遇到的报错与卡点，只描述当前行为：安装与加载、连接、Java 与 JDBC、查询与结果、事务、数据编辑、导出与任务、AI DBA、构建与检查，以及几条常被问到的设计边界。每张表最后一列「详见」指向把原理讲清的页面，本页不复述。带日期的历史验证结论不在本页，见 [验证记录索引](../verification/README.md)。

## 目录

- [安装与加载](#安装与加载)
- [连接](#连接)
- [Java 与 JDBC](#java-与-jdbc)
- [查询与结果](#查询与结果)
- [事务](#事务)
- [数据编辑](#数据编辑)
- [导出与任务](#导出与任务)
- [AI DBA](#ai-dba)
- [构建与检查](#构建与检查)
- [设计边界问答](#设计边界问答)
- [相关页面](#相关页面)

## 安装与加载

| 症状 | 原因 | 处理 | 详见 |
|---|---|---|---|
| 安装核心包被拒：`incompatible-version`，附 `runtimeVersion` | 运行中的 DSH 低于包里声明的 `engines.dsh`（`>=0.4.0-rc.1`）；DSH 只检查这一个字段，核心与六个驱动包声明相同 | 升级 DSH 到 `0.4.0-rc.1` 或更高，再重新安装 | [安装](install.md)、[DSH 版本兼容](../development/compatibility.md) |
| 核心包被拒后，驱动包一直没有就位 | 驱动包是各自独立的 bundle，依赖核心；核心被拒或未激活时它们不会生效 | 先修核心，再逐个重新启用驱动包并重启 dsh | [安装](install.md)、[驱动与数据库](../drivers/README.md) |
| 侧栏没有「数据库」面板 | bundle 没有注册进 profile（`package.json` 的 `dsh.profile.bundles` 与 `link:` 依赖），或在 DSH 插件列表里被停用；核心那一行在 bundle 自带的 `cordis.patch.yml` 里，不在 profile 的用户 `cordis.patch.yml` 里 | 重新执行 `dsh plugin … add`，在 DSH 插件列表里确认已启用，然后重启 dsh | [安装](install.md) |
| 跑完 `npm run stage`，界面没有变化 | 本地安装是链接（junction），产物原地更新；但 Host 半边只在加载时读一次，已打开的页面还拿着旧的 client | Host 侧改动重启 dsh，重启后再把打开的页面刷新一次；纯 Client 改动只需刷新页面 | [安装](install.md) |
| 重启后 dsh 报 bundle 目录不存在 | junction 记录的是绝对路径，仓库目录被移动或改名后链接失效 | 用新路径重新执行 `dsh plugin … add` | [安装](install.md) |
| 「驱动」或「诊断」弹框显示「没有已安装的驱动」，连接行显示「需安装驱动」 | 一个驱动包都没装；核心不打包任何数据库库，没有驱动也能启动，连接列表照常可读 | 装对应驱动包（DriverPack）并重启 | [安装](install.md)、[驱动与数据库](../drivers/README.md) |
| 全家桶 `dsh-data-center-all` 与单装的核心 / 驱动同时装了 | DSH 对同一个行 id 只挂一个实例、以最后装的层为准，所以不会出两个核心；但同一组行在两个 bundle 下各列一遍，更新也要做两次 | 卸掉其中一种（`dsh plugin … remove`）后重启 dsh | [安装](install.md#装进-profile) |
| 从 npm 安装时报 `ERR_PNPM_IGNORED_BUILDS: oracledb@6.10.0` | pnpm 默认拦下未审批的依赖构建脚本；`oracledb` 的 install 脚本准备可选的 Thick 模式原生库（工作台用 Thin 模式），但被拦时整条 `add` 以退出码 1 结束、bundle 未被选中 | 在 Plugins 页 / Discover 安装时点「允许这些脚本并重试」；命令行则在该 profile 的 `pnpm-workspace.yaml` 加 `allowBuilds: { oracledb: true }`，再 `dsh plugin … remove` 后重新 `add`（直接重跑 `add` 只会说 Already up to date，不会选中 bundle） | [安装](install.md#从-npm-安装) |

## 连接

| 症状 | 原因 | 处理 | 详见 |
|---|---|---|---|
| 显式启用 TLS 校验后，「测试连接」报证书链或主机名校验失败 | MySQL 原生新建连接默认 `prefer`（不校验证书），其他内置产品默认 `disabled`；选择 `verify-full` 后会校验证书链与主机名，自签证书、证书主机名与填写不符或用私网 IP 直连都会被拒 | 在「CA 证书」（`sslCa`）填签发服务器证书的 PEM（留空用系统信任库），证书里的主机名要与填的主机一致；MySQL / OceanBase 可降到 `verify-ca`（只校验链不校验主机名），或 `require`（只加密不校验）；`disabled` 会明文发送凭据，生产或不可信网络不要使用 | [连接管理](connections.md)、[连接字段与 TLS](../drivers/README.md#连接字段与-tls) |
| 某个连接行显示「需安装驱动」 | 该连接的产品来自未安装（或已卸载）的驱动包；Host 对这类目标返回 `database/driver-unavailable`，驱动缺失时连接选项与秘密都不能改 | 装回对应驱动包并重启 | [连接管理](connections.md) |
| MySQL 连接的 `database` 留空，工具栏状态停在「选择库…」，执行 / 计划 / 导出不可用 | MySQL 的 `database` 层级标为 `required`：物理连接以该库打开，没有库就无法确定目标 | 在工具栏的库下拉选一个库；SQL 标签继承这个显式目标 | [SQL 编辑器](sql-editor.md)、[连接管理](connections.md) |
| 保存或连接时报 `database/secret-missing`（`Secret slot "password" is not configured`） | 密码槽留空且没有显式绑定环境变量；记录绑定不会去猜环境变量名，引用的变量在 Host 进程环境里不存在也算未配置 | 在表单填密码（进 DSH credentials，不落连接记录），或绑定一个 Host 确实能读到的环境变量名 | [连接管理](connections.md)、[安全与信任](../architecture/security-and-trust.md) |
| 改了连接 / 凭据 / 驱动后，旧 SQL 标签提示「目标已变更（rev N），请重绑」，执行报 `database/target-stale` | 任何改动都会作废目标的旧代（generation），旧审批、旧预览、旧续取一并失效；标签持有显式目标（连接 + 库 + 版本），过期后只保留文本 | 按提示重绑到当前连接；不会自动回退到默认连接 | [SQL 编辑器](sql-editor.md)、[Generation 与目标失效](../architecture/runtime-and-sessions.md#generation-与目标失效) |
| 只读连接执行写语句报 `database/permission-denied`（This connection is read-only） | 连接记录勾了「只读」：MySQL / PostgreSQL / SQLite 在驱动层强制，Oracle 只做策略层限制 | 取消「只读」或换一个连接 | [连接管理](connections.md) |
| 新建表单一点「测试」就 Access denied | 表单默认 `localhost` 加产品默认端口（MySQL 3306、PostgreSQL 5432、Oracle 1521），可能打到了本机另一个实例或另一个账号 | 核对主机、端口与账号 | [连接管理](connections.md) |

## Java 与 JDBC

| 症状 | 原因 | 处理 | 详见 |
|---|---|---|---|
| 「驱动」弹框里 Java 运行时显示未找到、`no-java-binary` 或 `too-old` | 探测顺序：「驱动」弹框里指定的目录 → `JAVA_HOME` → `PATH` → 平台常见安装目录；候选目录必须有 `bin/java[.exe]`，且 `java -version` 主版本 ≥ 11 | 在「驱动」弹框里指定 Java 目录（优先级最高），或设置 `JAVA_HOME`，或把 JDK 的 `bin` 加进 `PATH`，然后点「测试」 | [设置](settings.md)、[JDBC 桥内部](../drivers/jdbc-bridge.md) |
| 手动指定的 Java 目录无效时标红，却没有自动换成探测到的 JDK | 显式设置无效只会标红，不会被静默替换——你指定的就是运行时实际会用的 | 修正目录，或切回自动探测 | [设置](settings.md) |
| 用 JDBC 驱动的连接执行时报 `unsupported`（`DC_JDBC_JAVA_MISSING`） | 没有可用 Java 时驱动仍出现在产品列表，但连接时才失败 | 先修 Java 运行时，再重连 | [JDBC 桥内部](../drivers/jdbc-bridge.md) |
| 识别 jar 报 `database/driver-load-failed`（No JDBC driver class was found） | jar 不是 JDBC 驱动：没有 `java.sql.Driver` 实现，或填的不是普通文件名 | 换成厂商驱动 jar（如 mysql-connector-j、pgjdbc、ojdbc11） | [JDBC 桥内部](../drivers/jdbc-bridge.md) |
| 「测试加载」失败 | 测试加载在一个用完即弃的 JVM 里实例化 Driver；jar 损坏、驱动类与兼容模式不匹配、或 Java 不可用都会失败 | 重新识别，选对驱动类与兼容模式；确认 Java 运行时可用 | [JDBC 桥内部](../drivers/jdbc-bridge.md) |
| 重启后某条 JDBC 驱动显示「需要重新确认」 | jar 文件在信任之后变了（摘要不同）；Host 不会沿用旧快照，也不回退到你的原路径 | 重新识别并确认；运行的是数据目录里的内容寻址快照 | [JDBC 桥内部](../drivers/jdbc-bridge.md) |
| 识别或保存 JDBC 驱动报 `database/approval-stale` / `database/approval-required` | 识别票据 60 秒内有效、绑定 owner 与 jar 摘要；jar 变了、换了兼容模式、票据过期，或没先识别就直接保存，都会被拒 | 重新识别，再在 60 秒内保存 | [JDBC 桥内部](../drivers/jdbc-bridge.md)、[安全与信任](../architecture/security-and-trust.md) |
| 在 MySQL 上点「停止」后，会话显示 `disconnect`，要重连 | Connector/J 开启服务器端游标（预设默认 `useCursorFetch=true`）时 `Statement.cancel()` 会关闭连接；PostgreSQL 与 Oracle 上会话可以继续用 | 点「连接」重连 | [JDBC 桥内部](../drivers/jdbc-bridge.md)、[通过 JDBC 接入](../drivers/README.md#通过-jdbc-接入) |
| 远程 Web 页面里没有「浏览…」按钮 | 目录 / 文件选择桥只在桌面版的 preload 里暴露 | 手动输入绝对路径 | [设置](settings.md) |
| Oracle JDBC 的 OUT 参数是文本 | 标量 OUT 参数按文本渲染 | 接受的边界；需要类型时改用原生 Oracle 驱动 | [通过 JDBC 接入](../drivers/README.md#通过-jdbc-接入) |

## 查询与结果

| 症状 | 原因 | 处理 | 详见 |
|---|---|---|---|
| 语句跑了一会报 `database/timeout` | 单条语句默认 60 s（`query.statementTimeoutMs`），整个 run 默认 300 s（`query.runTimeoutMs`）；同一个超时值还交给服务器兜底（MySQL `max_execution_time`、PostgreSQL `statement_timeout`、Oracle `callTimeout`、SQLite runner 自带计时），取消命令没送达语句也会自己结束 | 「高级」设置里调两项（100 ms–3600 s）；大结果改用导出任务，它用独立租约从头重跑，不受结果预算限制 | [SQL 编辑器](sql-editor.md)、[结果与导出](results-and-export.md)、[设置](settings.md) |
| 点「停止」后要等几秒才到终态 | 取消先发给驱动，驱动确认或超过宽限（`query.cancelGraceMs`，默认 5 s）后才销毁会话；SQLite 的取消是杀 runner 子进程再重开 | 等待；`node:sqlite` 只能这样取消 | [SQL 编辑器](sql-editor.md)、[受管运行时与会话](../architecture/runtime-and-sessions.md) |
| 结果底部提示已截断，「下一页」不再可用 | 单结果预算到了：行数上限、字节上限（`maxMb`，含单单元格上限）或全局总量；结果信息里的 `truncated` 列出原因（`row-limit`、`byte-limit`、`total-bytes`、`statement-limit`、`not-continuable`、`projection`） | 「常规」设置里提高单结果行数（1,000–1,000,000）与大小（8–4096 MB），Host 按部署上限 clamp；要整表用导出 | [结果与导出](results-and-export.md)、[设置](settings.md) |
| 「下一页」报 `database/result-source-closed`（结果源已关闭） | 只有 run 的最后一条自动提交语句留下可续取的游标；结果源闲置 5 分钟（`results.sourceIdleMs`）或结果过 30 分钟（`results.ttlMs`）后释放，读已缓冲的页不延长 TTL | 重新执行查询；用「查看全部」一次取到预算上限 | [结果与导出](results-and-export.md)、[受管运行时与会话](../architecture/runtime-and-sessions.md) |
| 状态栏或日志提示 `database/events-resync-required` | run / 事务 / 任务 / 控制面的带 seq 事件日志被淘汰（条数或 TTL 上限），从旧 seq 续读会漏事件 | 客户端自动从 `minSeq - 1` 重放对账；界面没有恢复时刷新页面 | [受管运行时与会话](../architecture/runtime-and-sessions.md) |
| 「执行计划」按钮是灰的 | 它默认请求预估执行计划，要求驱动支持 `planner.estimated`；SQLite 不提供，目标失效、正在运行或能力探测未完成也会禁用。Oracle 预估计划使用 `EXPLAIN PLAN` 和 `PLAN_TABLE`（Oracle 自动提供指向会话级全局临时表的公共同义词）；OceanBase Oracle 直接走 `EXPLAIN <SQL>`，不要求 `PLAN_TABLE`。目录查询固定访问 `SYS.ALL_*`、`SYS.DBMS_*` 等系统对象；OceanBase Oracle 的 `SYS.V$SESSION` / `SYS.V$SQL` 也显式限定，不随业务 `CURRENT_SCHEMA` 解析成 `GAPS.V$SESSION` | 看按钮悬停提示；Oracle 授权或创建可用的 `PLAN_TABLE`，OceanBase Oracle 检查账号是否能执行 `EXPLAIN` 并重新连接刷新能力探针 | [事务与执行计划](transactions-and-plans.md)、[支持矩阵](../drivers/support-matrix.md) |
| 计划页「查看实际执行计划」是灰的 | 实际计划会真实执行（仅限只读语句），要求 `planner.analyze`：MySQL ≥ 8.0.18、OceanBase MySQL 按探针、PostgreSQL ≥ 12、原生 Oracle 需 `V$` 目录可读、OceanBase Oracle 需 `SYS.DBMS_XPLAN.DISPLAY_CURSOR()` 可执行；无权限或版本不支持时探针会标记不可用 | 鼠标悬停看具体原因；换有权限的账号，或只看预估计划 | [事务与执行计划](transactions-and-plans.md)、[支持矩阵](../drivers/support-matrix.md) |
| 执行报 `database/bad-request`，带 `position` | 切分器失败即关闭（fail-closed）：有未闭合的注释或字面量，或用了全角 `；` | 按位置修正脚本 | [SQL 编辑器](sql-editor.md) |
| 后面的语句都标 `skipped` | 默认遇错即停 | 勾「遇错继续」；取消、超时、会话级致命错误仍会终止整个 run | [SQL 编辑器](sql-editor.md) |

## 事务

| 症状 | 原因 | 处理 | 详见 |
|---|---|---|---|
| 提交 / 回滚 / 下一条语句报 `database/tx-busy` | 事务租约是 FIFO 互斥队列：上一条语句还在跑、同一 owner 已在另一个目标上开着事务、事务正在结束或已结束 | 等当前语句结束再操作；一个 owner 同时只持有一个事务，切目标先结束旧的 | [事务与执行计划](transactions-and-plans.md) |
| 事务状态变成 `lost`，提交报 `database/tx-lost` | 取消、超时、断连，或驱动回报的状态与 COMMIT 结果对不上：Host 销毁会话并放弃事务，不从布尔值猜提交 | 重新 BEGIN；先检查连接稳定性 | [事务与执行计划](transactions-and-plans.md)、[受管运行时与会话](../architecture/runtime-and-sessions.md) |
| PostgreSQL 事务红标「只能回滚」，点「提交」提示实际会回滚 | PostgreSQL 在事务内某条语句失败后进入 `aborted`，之后的 COMMIT 只会得到 ROLLBACK | 回滚，或先建保存点、回滚到失败前 | [事务与执行计划](transactions-and-plans.md) |
| 执行一条 DDL 后事务自己结束了 | MySQL / Oracle 的 DDL 隐式提交；Host 只认服务器回报的结束处置，不靠关键字猜 | 需要原子性时把 DDL 挪出事务 | [事务与执行计划](transactions-and-plans.md) |
| 没操作几分钟后事务没了 | 事务空闲 `transactions.idleMs`（默认 5 分钟）自动回滚 | 「高级」设置里调整（30 s–1 h） | [设置](settings.md) |
| 关事务标签时弹出提交 / 回滚确认 | 关闭前必须二选一 | 选其一；「取消」回到标签 | [事务与执行计划](transactions-and-plans.md) |

## 数据编辑

| 症状 | 原因 | 处理 | 详见 |
|---|---|---|---|
| 应用编辑报 `database/edit-conflict`，整批回滚 | 乐观并发：每条 UPDATE / DELETE 把原行的可比列加进 WHERE；零影响行说明那行已被别人改或删，或服务器回滚了提交 | 重新读「数据」标签，再做一次 | [对象浏览与数据编辑](object-browser-and-editing.md) |
| 打开编辑提示选择唯一键，报 `database/row-key-required` | 表没有主键；无主键表必须显式确认一个唯一键，提交前 Host 会重核 | 从候选里选一个全列 NOT NULL 的唯一索引 | [对象浏览与数据编辑](object-browser-and-editing.md) |
| `database/row-key-invalid`：这张表只读 | 没有稳定行身份——无主键且没有可用的唯一键；或你确认的键不在当前候选里 | 用 SQL 直接改，或给表加主键 | [对象浏览与数据编辑](object-browser-and-editing.md) |
| 编辑预览报 `database/approval-required` / `database/approval-stale` | 预览摘要绑定行身份、目标代与语句；预览过期、已被消费、行身份或目标变了都会拒 | 重新预览再应用 | [对象浏览与数据编辑](object-browser-and-editing.md) |
| 有的列改不了 | 未知 / opaque 类型只读；不能无损往返的值不进入比对；PostgreSQL 的 json / xml 与 Oracle 的非 text / bool 列不参与乐观 WHERE | 这些列用 SQL 改 | [对象浏览与数据编辑](object-browser-and-editing.md) |
| 保存 / 删除连接报 `database/revision-conflict` | 记录在别处被改过（expectedRevision CAS） | 刷新列表后重试 | [连接管理](connections.md) |

## 导出与任务

| 症状 | 原因 | 处理 | 详见 |
|---|---|---|---|
| 重启 dsh 后任务变成 `interrupted` | 非终态任务在重启时标记中断，Host 不重放 SQL，避免重复写 | 重新发起导出 | [结果与导出](results-and-export.md) |
| 下载报 `database/artifact-expired` | 产物默认保留 24 h（`tasks.artifactTtlMs`），过期即清理 | 重新导出；「高级」设置里调 TTL（1 min–7 d） | [结果与导出](results-and-export.md)、[设置](settings.md) |
| 导出报 `database/artifact-quota` | 单产物 1 GiB、总量 5 GiB 的配额（`tasks.artifactMaxMb` / `tasks.artifactTotalMb`） | 删掉旧产物，或调配额 | [设置](settings.md) |
| INSERT 导出的任务卡「⚠ N 条警告」 | 方言无法渲染的值（opaque 类型、截断的 LOB、特殊浮点）写成 NULL，任务日志逐列告警计数 | 要保留原值就导 JSON / CSV；或先在 SQL 里 CAST 成可渲染类型 | [结果与导出](results-and-export.md) |
| 导出被拒：Only read statements can be exported（`database/permission-denied`） | 导出只接受只读语句 | 去掉写语句 | [结果与导出](results-and-export.md) |
| Excel 打开导出的 CSV 乱码 | 文件本身是 UTF-8 BOM + CRLF，Excel 直接双击能识别；乱码多发生在「导入向导」里按 ANSI 解析，或文件被别的工具转码 | 直接打开；走导入时选 UTF-8；需要 `.xlsx` 用 Excel 另存 | [结果与导出](results-and-export.md) |
| CSV 里以 `=` `+` `-` `@` 开头的值前面多了一个 `'` | 「CSV 公式注入防护」默认开 | 「高级」设置里关掉 `exports.csvFormulaGuard` | [设置](settings.md) |
| NULL 单元格导出成一段奇怪的文本 | 「NULL 标记」`exports.csvNullText` 被设成了非空值 | 清空该设置 | [设置](settings.md) |

## AI DBA

| 症状 | 原因 | 处理 | 详见 |
|---|---|---|---|
| 普通会话里模型说没有 `db_*` 工具，即使 `@` 绑定了连接 | 四个工具只存在于用 `database-dba`（Database workbench）预设创建的会话：Host 在 `agent/created` 时把它们挂到该预设的 agent 上 | 用工作台右侧 AI 面板，或新建会话时选 Database workbench | [AI DBA](ai-dba.md)、[Agent 工具与预设](../architecture/agent-tools-and-preset.md) |
| 新建 Database workbench 会话失败，预设显示「从未启动」 | 预设里的 Standard 行 `progress-updates`（`@deepseek-ai/dsh-progress-updates`）需要 DSH ≥ `0.4.0-alpha.1`；更旧的 DSH 上这一行起不来 | 升级 DSH（插件本身要求 `>=0.4.0-rc.1`，已高于此） | [DSH 版本兼容](../development/compatibility.md) |
| 工具报 `database/permission-denied`：No database connection is bound to this conversation | 会话没有绑定任何连接 | 在输入框打 `@` 选连接（`@连接/库名` 可收窄到一个库） | [AI DBA](ai-dba.md) |
| 工具报 `database/permission-denied`：target 不在绑定集里 | 模型只能在已绑定的连接里选 `target`，不传 = 主连接 | 多 `@` 一个连接，或让模型改 target | [AI DBA](ai-dba.md) |
| 写语句被拒 `database/policy-denied` | 对应类别开关关着（默认关：DROP / TRUNCATE、GRANT / REVOKE、维护操作、无法归类的语句）；`unknown` 失败即关闭 | 「AI 策略」弹框里打开对应类别，或在工作台手跑 | [AI DBA](ai-dba.md)、[安全与信任](../architecture/security-and-trust.md) |
| 审批卡批准后却报 `database/approval-stale` | 冻结清单之后目标、SQL、策略、绑定或目标代任一变了；清单过期或已被消费一次 | 让模型重新调用工具，重新审批 | [AI DBA](ai-dba.md)、[安全与信任](../architecture/security-and-trust.md) |
| 报 `database/approval-required`：no unconsumed Host-prepared manifest | 工具体找不到这次调用的冻结清单——清单过期，或调用没经过 `tools/pre-execute` | 重新调用工具 | [AI DBA](ai-dba.md) |
| 会话审批策略为 `never`，写语句没弹卡就失败 | DSH 在 `never` 下直接拒绝审批、不弹卡；这是策略设置，不是你否决了这次操作 | 用 `/permission` 改策略，或在工作台手跑 | [AI DBA](ai-dba.md)、[安全与信任](../architecture/security-and-trust.md) |
| 第二个 `@` 的连接上 `db_execute` 被拒 | 第一个连接是主连接，之后的都是只读对比连接 | 写操作走主连接，或调整 `@` 顺序 | [AI DBA](ai-dba.md) |
| `db_read` 返回被裁剪 | 每个结果集 ≤ `maxRows`（1–500，默认 200）行，单元格 > 2048 字裁剪；`hasMore` 告知截断 | 让模型缩小查询或分批读 | [AI DBA](ai-dba.md) |
| 「工作台预设能力」关掉一组后，已打开的对话没变 | DSH 在一轮开始时锁定会话的预设组成 | 新对话立即生效；已打开的重新打开后生效 | [设置](settings.md)、[Agent 工具与预设](../architecture/agent-tools-and-preset.md) |

## 构建与检查

| 症状（输出） | 原因 | 处理 | 详见 |
|---|---|---|---|
| `generate-api: generated source is stale … (run npm run generate)` | 改了 `packages/data-center/src/shared/api.ts`，生成的 Host controller / Client 绑定过期 | `npm run generate`，把生成物一起提交 | [构建与检查](../development/build-and-checks.md) |
| `gen-standard-preset: … is stale`，`check:preset-drift` 失败 | 提交的 Standard 模板必须与 `STANDARD_TEMPLATE_SOURCE` 写明的安装版本（`dsh-web-app@0.4.0-rc.1`）逐字一致；换一个 DSH 版本运行，或某个开关指向模板里没有的行，都会失败 | 设置 `DSH_INSTALL_DIR`（指向 `…/@deepseek-ai/` 下的某个包目录，脚本取它的兄弟 `dsh-web-app`；装在 `app.asar` 里时脚本用 `DSH_NODE_EXECUTABLE` 以 Node 模式重启自己）后运行 `node scripts/gen-standard-preset.mjs` 重新生成并提交；找不到 DSH 安装时脚本直接跳过 | [构建与检查](../development/build-and-checks.md)、[Agent 工具与预设](../architecture/agent-tools-and-preset.md) |
| `npm run check` 在 `build-bridge` 上失败：桥 jar 与源码不一致 | 改了 `Bridge.java` 没有重新编译；`--check` 只比对源码哈希，不需要 JDK | `npm run build:bridge`（需要 JDK，`javac --release 11`），提交 `dc-jdbc-bridge.jar` 与 `SOURCES.sha256` | [构建与检查](../development/build-and-checks.md)、[JDBC 桥内部](../drivers/jdbc-bridge.md) |
| `check-manifest: … is N bytes, over the hard budget` | 某个产物超过硬预算：`client.js` 136 KiB、`client.workbench.js` 384、`client.settings.js` 112、`client.editor.js` 512、`client.i18n-en.js` 128、Host `index.js` 3,200；驱动包在各自 `package.json` 的 `dshDataCenter.budgetBytes` 声明 | 把重依赖移进按需 chunk 或精简；只有看过实际产物后再动基线 | [构建与检查](../development/build-and-checks.md) |
| `check-architecture` 报 R1–R20 某条 | 常见：核心 Host 出现产品 id 或 import 了驱动包；Remote 控制器用了 `#private`；Client import 了 SDK `./runtime`；应用层直接摸 `session.facets` | 按规则改回边界内 | [构建与检查](../development/build-and-checks.md)、[包边界](../architecture/README.md#包边界) |
| 浏览器 E2E 整体跳过：找不到 Chromium 系可执行文件 | 默认找本机无头 Chrome / Edge | 设 `DC_E2E_BROWSER` 指向浏览器可执行文件；`npm run test:e2e:browser` 会先 build | [测试](../development/testing.md) |
| `test/jdbc-bridge.test.ts` 跳过 | 需要 JDK ≥ 11 和网络（首次从 Maven Central 下载 H2 到 `node_modules/.cache`） | 装 JDK；有缓存后离线也能跑 | [测试](../development/testing.md) |
| JDBC 真库矩阵跳过 | 需要 `DC_JDBC_MYSQL_JAR` / `DC_JDBC_PG_JAR` / `DC_JDBC_ORACLE_JAR`（或 `node_modules/.cache/dsh-dc/` 下的同名缓存）加对应的数据库 URL | 设置变量后重跑 | [测试](../development/testing.md) |
| `verify:release` 一开始就退出：`verify:release requires real database URLs: missing …` | 缺 `DC_MYSQL_URL` / `DC_PG14_URL` / `DC_PG17_URL` / `DC_ORACLE_URL`；OceanBase 两项可选 | 起本地 Docker 库并设置变量 | [发布验证流程](../verification/release-verification.md)、[测试](../development/testing.md) |
| 真库用例「全绿」但其实没跑 | 默认 `npm test` 按环境变量逐用例显式 skip，skip 原因写明缺的变量名 | 看输出里的 skip 原因；`verify:release` 缺必需变量直接失败 | [测试](../development/testing.md) |
| `check:docs` 红了 | 当前文档缺失或断链；过期说法（带 `-v2` 开发后缀的旧版本号、Driver API 的 v2 表述、`apiVersion` 为 2 的表述、旧布尔 `TransactionStatus`、`history` 域仍是记录版本 1 的旧说法）；DETAIL 缺 `verify:release` / `twice`；支持矩阵缺 history 版本 2 行；根与核心包版本不一致 | 按提示修。`docs/` 下的当前页会自动纳入门检；移动 `DETAIL.md` 或支持矩阵时要同步改 `scripts/check-docs.mjs` 里硬编码的路径 | [构建与检查](../development/build-and-checks.md)、[发布验证流程](../verification/release-verification.md) |

## 设计边界问答

- **为什么没有连接池？** 一次租约对应一条专用物理会话，会话的打开、使用、结算、销毁全在 `SessionRuntime` 里；点「连接」保留的 `pinned-browse` 会话只服务短元数据读取，不是池。通用连接池需要单独的 ADR 与基准，至今没做。
- **为什么没有 XLSX？** 只提供 `csv / jsonl / json / markdown / html / xml / insert` 七种；CSV 带 UTF-8 BOM + CRLF，Excel 直接识别。
- **为什么没有「影响行数超过 N 就停」的保护？** 一条没有 WHERE 的 UPDATE 靠审批卡摘要让你看清语句与范围，批准后就会全跑；没有行数熔断。
- **为什么任务不用 dsh `ctx.jobs` 式持久重放？** 重启后非终态任务标 `interrupted`，不重放 SQL；运行时状态从不持久化，重放会让写语句重复执行。
- **为什么不信任第三方 DriverPack？** 驱动包是任意 Node 代码，以插件权限在 Host 进程里运行；边界只有进程边界与加载前的信任确认，没有沙箱。API 版本与合约测试是稳定性边界，不是安全边界。
- **为什么 Oracle 的 `session.kill` 需要 `ALTER SYSTEM`？** Oracle 结束会话的语句是 `ALTER SYSTEM KILL SESSION`，权限不够就只能验证到拒绝分支；原生 Oracle 驱动同此。
- **为什么 SQLite 没有执行计划？** 驱动不声明 `planner.*`；「执行计划」与 `db_explain` 在 SQLite 上都不可用。
- **为什么预设不写在 `cordis.patch.yml`？** DSH 从安装目录解析预设的子插件，profile 里的包够不着；而且预设要跟着「AI 策略」弹框的开关走，所以由 Host 读策略后注册，`db_*` 工具在 `agent/created` 时挂载。
- **为什么 Host 改动要重启？** Host 半边只在加载时读一次，只有 `client.js` 走 Client HMR；链接安装让 `npm run stage` 原地更新，但不会触发热加载。

## 相关页面

- [安装](install.md) · [设置](settings.md) — 重启 / 刷新规则、运行限制与导出默认
- [连接管理](connections.md) · [SQL 编辑器](sql-editor.md) — 目标、命名空间、取消与超时
- [结果与导出](results-and-export.md) · [事务与执行计划](transactions-and-plans.md) — 预算、续取、事务状态
- [AI DBA](ai-dba.md) · [安全与信任](../architecture/security-and-trust.md) — 审批门、策略开关、信任边界
- [构建与检查](../development/build-and-checks.md) · [测试](../development/testing.md) — 开发侧门禁
- [支持矩阵](../drivers/support-matrix.md) — 产品 × 能力与已知边界
