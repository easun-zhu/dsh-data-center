# SQL 编辑器

本页说明工作台中央的 SQL 编辑器：标签如何绑定显式目标、命名空间为什么决定执行位置、执行 / 取消 / 超时的规则、语句切分的唯一实现、编辑器能力、格式化、生成 SQL、「发给 AI」、SQL 脚本树与执行历史。结果如何显示与导出见 [results-and-export.md](results-and-export.md)，事务与执行计划见 [transactions-and-plans.md](transactions-and-plans.md)。

## 目录

- [SQL 标签与显式目标](#sql-标签与显式目标)
- [命名空间就是执行位置](#命名空间就是执行位置)
- [执行](#执行)
- [语句怎么切分](#语句怎么切分)
- [编辑器能力](#编辑器能力)
- [格式化](#格式化)
- [生成 SQL](#生成-sql)
- [发给 AI](#发给-ai)
- [SQL 脚本树](#sql-脚本树)
- [取消与超时](#取消与超时)
- [执行历史](#执行历史)
- [相关页面](#相关页面)

## SQL 标签与显式目标

每个 SQL 标签自己持有 `targetRef`：连接 id、命名空间与期望的 revision。左侧连接列表与工具栏连接选择器共用当前工作连接：切换它时，如果该连接已有 SQL 标签，会自动激活它最近使用的那个（同一连接有多个标签时按连接记住上次激活的标签）；如果该连接没有 SQL 标签，当前编辑页保持不变——不新建标签，也不改写任何标签的 `targetRef`。当前工作连接同时决定新建标签继承谁，并驱动右侧 AI 面板的会话绑定。

连接被编辑、删除或 revision 变化后，标签不会悄悄换目标：文本保留，标签提示「目标已变更（rev …），请重绑」或「重绑到当前连接」，由你显式重绑；不重绑就执行会被拒绝（「请先把这个标签显式重绑到当前连接版本」），绝不回退到默认连接。连接一侧的失效规则见 [connections.md](connections.md#目标失效与重绑)。

## 命名空间就是执行位置

标签的命名空间（namespace）是未限定名在执行时的解析位置，不只是目录过滤：

| 数据库 | 选中命名空间后 |
|---|---|
| MySQL | 物理连接直接打开在该数据库上 |
| PostgreSQL | 连接后执行 `SET search_path` |
| Oracle | 执行 `ALTER SESSION SET CURRENT_SCHEMA` |

因此对象目录、SQL 标签与 AI 面板的会话绑定解析到同一处。命名空间层级可以声明为 `required`：需要选库而没选时，下拉显示「选择库…」，执行 / 执行计划 / 导出都会被挡住并给出提示——此时先在工具栏的库下拉里选一个库。MySQL 连接的 `database` 留空时就是这种情况。

## 执行

| 操作 | 行为 |
|---|---|
| `Ctrl/Cmd+Enter` 或 `Alt+Enter` | 执行选中区；没有选中则执行光标所在语句 |
| 「执行全部」 | 按切分结果逐条执行 |

默认遇错即停：某条失败后，后续语句标 `skipped`。勾上工具栏的「遇错继续」（`stopOnError` 为 false，选择会持久化）则每条语句的失败各自记录后继续，逐条报告。无论哪种模式，取消、超时与会话级致命错误都终止整个 run。run 由 Host 持有，没有订阅者时也跑到终态。

运行开始后，工具栏状态、尚无结果时的结果区等待提示和底部状态栏都会显示实时耗时；计时从点击执行开始，包含连接准备与提交给 Host 的时间。运行结束后，状态栏保留终态与语句耗时合计，语句明细仍按单条语句显示耗时。计时会持续到首屏结果页装载完成，因此慢查询期间能直接看出已经等待多久。

## 语句怎么切分

切分只有一份实现：Driver SDK 的产品中立扫描器 `@dsh-data-center/driver-sdk/sql`，由 DriverPack 的 `SqlAuthoringProfile` 驱动，Host 的门禁与客户端的「当前语句」高亮共用它。规则：

- 只在括号深度 0 处按 `;` 切；字符串、带引号的标识符、注释、dollar quote、Oracle q quote 与括号内的 `;` 都不算。
- 语句前的空白与批分隔行（Oracle `/`、SQL Server `GO`）不属于任何语句；声明了 `batchTerminator` 的行结束前一条语句，且自身不是语句。
- 块整体为一条：Oracle 匿名块（`BEGIN/DECLARE … END;`）、用 `BEGIN … END` 嵌套写出的 `CREATE <例程>` 体，在外层 `END` 后的 `;` 处结束；嵌套没闭合的块延伸到文本末尾，而不是在内层 `;` 处被截断。块的开启词来自 profile 的 `blockOpeners`（默认 `BEGIN CASE LOOP IF REPEAT`），`END <word>` 关闭对应层，裸 `END` 关闭最内层。
- PostgreSQL `$$…$$`、Oracle `q'[…]'` 与 `nq'…'` 字面量、Oracle 带嵌套子程序的 `DECLARE` 块、MySQL `REPEAT()` 调用都保持为一条。
- 无法确定解读的文本——未闭合的字面量或注释、全角 `；`——抛 `SqlBoundaryError`，Host 报 `database/bad-request`；绝不退化成按 `;` 硬切。

`WITH` 语句会把每个 DML 语句头都暴露成 `categories[]`（各 CTE 体、嵌套 WITH、外层语句；MERGE 归 update），策略逐个检查；`noWhere` 按每个 DML 子句判定，而不是看整段文本有没有 WHERE。

切分之外还有一道执行门禁。Host 在放行前用静态 manifest 的 `SqlAuthoringProfile` 做保守预检并给编辑器提示；真正决定能否执行的是拿到租约之后，由会话的 `authoring` facet 按实时词法事实重新切分与分类——例如 MySQL `NO_BACKSLASH_ESCAPES`、`ANSI_QUOTES` 会改变转义与引号规则。反斜杠转义的产品如果会话转义模式探测不出来，Host 直接拒绝（`database/bad-request`），而不是猜。

## 编辑器能力

CodeMirror 6，方言由 manifest 选定：语法高亮、关键字 / 表名（schema-aware）补全、当前语句高亮、括号匹配、搜索，外加 `basicSetup` 的编辑原语与和弦快捷键。表名和字段名补全时，普通字母、数字、下划线组成的标识符按数据库大小写折叠规则原样插入；只有包含空格、特殊字符或确实大小写敏感的名称才按方言加标识符引号并转义。表名、schema 和表别名按数据库的标识符折叠规则匹配（如 Oracle / ANSI 大写折叠、PostgreSQL 小写折叠、MySQL / SQLite 大小写不敏感）；字段候选的过滤键单独做 ASCII 小写归一，因此输入任意大小写组合的字段前缀都能匹配目录里的大写字段，弹窗显示和确认插入仍保留字段的真实大小写。补全使用的默认 schema 取自驱动标记的默认命名空间，而不是字母序第一个 schema。字段元数据只预热前 24 个对象，其它表在输入 `表.`、`schema.表.` 或 `别名.` 时按需加载，因此大 schema 不会再静默丢字段。

按住 `Ctrl`（macOS 也可用 `Cmd`）点击 SQL 中的表 / 视图 / 物化视图 / 同义词名，会按当前标签的连接和命名空间在对象目录中解析，并在对象浏览标签的「列」分区打开结构。支持未限定名、`schema.table`、带引号的标识符，以及 `表.列` / `表别名.列` 中通过表限定符回退到表；字符串、注释与 SQL 关键字不会被当作对象。补全目录已加载时，`Ctrl/Cmd` 悬停在可解析对象上会显示手形指针；超出补全对象切片的名称仍可在点击后按需连接并读取对象列表。

## 格式化

工具栏「格式化」按钮：按 80 列折行、子句换行、列表与括号分组、CASE 与注释保真（含 Oracle `/`；含注释的分组不内联）；前缀与数字字面量原样保留；括号不平衡时直接返回原文；幂等，token 不丢。关键字大小写与缩进在「常规」设置里调，见 [settings.md](settings.md#常规)。

## 生成 SQL

对象浏览里按当前对象生成 SELECT / INSERT / UPDATE / DELETE 骨架到新标签，不自动执行。细节见 [object-browser-and-editing.md](object-browser-and-editing.md)。

## 发给 AI

工具栏「发给 AI」把光标所在语句（有选中则用选区）作为引用放进右侧 AI 面板的对话草稿，不自动发送。`@connection[/namespace]` 引用与 AI 工具见 [ai-dba.md](ai-dba.md)。

## SQL 脚本树

连接侧栏下方：选一个本地文件夹，里面的 `.sql` 按树展示，点开进 SQL 标签，`Ctrl+S` 或标签栏按钮保存。SQL 标签按首行生成标题时最多保留 24 个字符，标签本身还有固定宽度并以省略号截断。标签栏允许换行且不出现横向滚动条；最多直接展示 8 个编辑器标签，超出后其余标签收进 `▾` 数量按钮的下拉菜单，点击隐藏项即可切换。`+` 新建 SQL 标签按钮固定在最前，每次新建的标签都插入第一页的首位；「保存」位于「历史」之前。执行快捷键提示显示在「提交 / 回滚」所在工具栏行的末尾。打开或保存过的脚本标签始终显示真实文件名，不再随 SQL 首行变化；文件内容改动后文件名后会出现 `*`，再次保存成功后清除。

## 取消与超时

点 ■「停止」把取消发给驱动；驱动确认、或超过宽限（`query.cancelGraceMs`，默认 5 s）后会话被销毁，run 才进入终态。超时默认单条语句 60 s（`query.statementTimeoutMs`）、整个 run 300 s（`query.runTimeoutMs`），「高级」设置里可改。

同一个语句的超时值还会交给驱动在服务器侧兜底，即使取消命令没能送达，语句也会自己结束：

| 数据库 | 服务器侧机制 |
|---|---|
| MySQL | `max_execution_time` |
| PostgreSQL | `statement_timeout` |
| Oracle | `callTimeout` |
| SQLite | runner 自带计时 |

## 执行历史

手动执行的 SQL 会写入本地执行历史（`historyEnabled`，默认开），在「常规」设置里可关。历史的查看、重放与删除见 [history-and-tasks.md](history-and-tasks.md)。

## 相关页面

- [README.md](README.md)：工作台总览与界面布局
- [connections.md](connections.md)：连接、凭据与目标失效
- [results-and-export.md](results-and-export.md)：结果网格、消息与导出
- [transactions-and-plans.md](transactions-and-plans.md)：手动事务与执行计划
- [settings.md](settings.md)：格式化偏好与超时限制
- [../architecture/runtime-and-sessions.md](../architecture/runtime-and-sessions.md)：run 与会话的生命周期
