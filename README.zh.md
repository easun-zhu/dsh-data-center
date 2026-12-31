<div align="center">

# dsh-data-center

**多数据库工作台 + 带审批门的 AI DBA 工具，嵌在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web UI 里。**

![version](https://img.shields.io/badge/version-0.4.3-4D6BFE)
![dsh](https://img.shields.io/badge/DeepSeek%20Harness-%3E%3D%200.4.0--rc.1-4D6BFE)
![drivers](https://img.shields.io/badge/products-MySQL%20%C2%B7%20OceanBase%20%C2%B7%20PostgreSQL%20%C2%B7%20SQLite%20%C2%B7%20Oracle-8A5BE8)
![ai](https://img.shields.io/badge/AI%20tools-4%20%C2%B7%20approval%20gate-green)
![i18n](https://img.shields.io/badge/UI-%E4%B8%AD%E6%96%87%20%7C%20English-blue)

[English](./README.md) | **简体中文**

</div>

---

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（dsh）插件，在 Web UI 侧栏加一个 **数据库** 面板：

- **🗄️ 多数据库连接** — 连接表单完全由已安装驱动的 manifest 渲染，核心不认识任何数据库产品。MySQL、OceanBase、PostgreSQL、SQLite、Oracle、JDBC 各自是独立 DriverPack，按需安装；凭据进 DSH credentials，不落连接记录。OceanBase 的 OBServer / ODP 路由由独立驱动和 JDBC 共用。
- **📝 SQL 工作台** — CodeMirror 6 编辑器（高亮 / 补全 / 当前语句高亮）、流式结果网格（首批 200 行、「下一页」续取、行列拖拽调序）、结果集单行查看 / 编辑 / 新增 / 删除、Host 持有的事务、预估与实际执行计划、7 种格式的后台导出任务、本机历史。
- **🔒 受管运行时** — SQL、事务、浏览与导出各自使用独立租约，不做通用连接池；JDBC JVM 退出或驱动会话失效后，下一次操作会自动替换失效会话，活动中的手动事务则如实标记为丢失，不会悄悄迁移。
- **🤖 AI DBA 工具** — `database-dba` 预设挂载 `db_inspect / db_read / db_explain / db_execute` 四个工具。模型只能用用户 `@` 绑定到当前会话的连接；写语句逐条过策略开关，再经 DSH 标准审批卡；审批时冻结清单，SQL / 目标 / 策略有任何漂移都拒绝执行。
- **🌐 中英双语** — 界面默认跟随 DSH 语言，也可在工作台页头「常规」设置里切换 中文 / English。
- **⚙️ 页头设置** — 工作台页头一行五个入口，各开一个弹框：**常规**（语言 / 格式化 / 结果集 / 执行历史）、**AI 策略**（执行策略 + 工作台预设能力）、**驱动**（Java 运行时与 JDBC 驱动按数据库类型配置——识别 jar、测试加载、保存 / 卸载、运行中的 JVM；驱动目录、本地驱动包加载 / 卸载；Java 目录、驱动 jar、驱动包目录在桌面版都走系统对话框选择，不必手输路径）、**高级**（部署配置的全部运行限制与导出默认）、**诊断**（运行状态）。插件不再往 DSH 设置页注册条目。
- **☕ JDBC 驱动** — 在「驱动」弹框里指定本地 JDBC jar 即可接入一个数据库：内置的 MySQL / PostgreSQL / Oracle 可以附加 JDBC 连接方式（复用原生包的目录 / 计划 / 会话知识），自定义数据库（达梦、TiDB、Kingbase…）选一个兼容模式。jar 只读识别 → 信任后在一个用完即弃的 JVM 里测试加载 → 保存为普通驱动包；每个驱动组一个 JVM（数据库类型 / 驱动类 / jar 字节 / Java 目录 / JVM 选项全同才共用），驱动类只加载一次，可信 jar 复制到数据目录快照运行。内部机制见 [JDBC 桥内部](./docs/drivers/jdbc-bridge.md)。

核心只认 Driver SDK 的 manifest、能力与运行时 facet，不认识任何具体数据库产品。更深的契约与默认值：[支持矩阵](./docs/drivers/support-matrix.md)（产品 × 能力、Client 能力、Config、RPC、AI 工具）· [完整文档](./docs/README.md) · [DETAIL.md](./packages/data-center/docs/DETAIL.md)。

## 🖼️ 截图

面板出现在侧栏的 **数据库**。下图是整体布局：左侧连接侧栏（连接列表 + SQL 脚本树），中间两行工具栏、SQL / 对象浏览标签、结果区与状态栏，右侧 AI 面板。

<div align="center">
<img src="docs/images/workbench-light.png" alt="数据库工作台整体布局：连接侧栏 · 工具栏 · SQL 标签 · 结果网格 · 右侧 AI 面板" width="880">
<p><sub>工作台整体布局（浅色主题）</sub></p>
</div>

<table>
<tr>
<td width="50%"><img src="docs/images/connections-light.png" alt="连接列表与新建连接表单：字段由驱动 manifest 渲染，带环境标签和颜色"></td>
<td width="50%"><img src="docs/images/result-grid.png" alt="结果网格：排序、过滤、列显隐、固定列与值查看器"></td>
</tr>
<tr>
<td align="center"><sub>连接管理：manifest 驱动的表单、环境标签、只读开关</sub></td>
<td align="center"><sub>结果网格：排序 / 过滤 / 固定列 / 值查看器</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/object-browser.png" alt="对象浏览：库 → 表 → 列 / 索引 / 外键 / DDL / 数据"></td>
<td width="50%"><img src="docs/images/explain-plan.png" alt="执行计划：归一化计划树与原始文本"></td>
</tr>
<tr>
<td align="center"><sub>对象浏览：列 / 索引 / 外键 / DDL / 数据</sub></td>
<td align="center"><sub>执行计划：归一化计划树 + 原始文本</sub></td>
</tr>
<tr>
<td width="50%"><img src="docs/images/ai-panel.png" alt="右侧 AI 面板：绑定到当前连接 local 的 DBA 对话，范围「整个连接」，回答里带查询结果表格"></td>
<td width="50%"><img src="docs/images/tool-card.png" alt="db_execute 审批卡与工具结果表格卡"></td>
</tr>
<tr>
<td align="center"><sub>AI 面板：绑定到当前连接（<code>local · dev</code>）的对话，右上角选范围，<code>@连接</code> 可再提及其他连接</sub></td>
<td align="center"><sub>写语句审批卡 + <code>db_*</code> 工具结果表格卡</sub></td>
</tr>
</table>

<div align="center">
<img src="docs/images/workbench-dark.png" alt="深色模式下的工作台" width="880">
<p><sub>深色模式自动跟随 DSH 主题</sub></p>
</div>

## 📦 安装

**前置**：[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) ≥ `0.4.0-rc.1`；Node ≥ 24（仅构建需要）；要用 JDBC 驱动时另需 **Java 11+**（自动检测 `JAVA_HOME` → `PATH` → 常见安装目录，或在「驱动」弹框里指定）。

已发布到 npm。**从 npm 安装**（`desktop` / `web` 换成你的 profile 名），两种装法二选一——**一次装齐**（核心 + 全部驱动）：

```sh
dsh plugin --profile desktop add dsh-data-center-all
```

或**按需挑选**核心与需要的驱动：

```sh
dsh plugin --profile desktop add dsh-data-center
dsh plugin --profile desktop add @dsh-data-center/driver-mysql
dsh plugin --profile desktop add @dsh-data-center/driver-jdbc   # 需要 JDBC 时
# …其余驱动按需
```

刚发布的版本可能被 pnpm 的 `minimumReleaseAge` 冷却期拦住，钉版本安装即可（如 `dsh-data-center-all@0.4.3`）。

首次从 npm 安装全家桶（或单独装 Oracle 驱动）时，pnpm 会拦下 `oracledb` 的构建脚本并以 `ERR_PNPM_IGNORED_BUILDS` 退出：在 Plugins 页 / Discover 安装时点「允许这些脚本并重试」；用命令行时给该 profile 的 `pnpm-workspace.yaml` 加 `allowBuilds: { oracledb: true }`，再 `dsh plugin … remove` 后重新 `add`（直接重跑 `add` 只会得到 “Already up to date”，bundle 不会被选中）。这个脚本只准备可选的 Thick 模式原生库，工作台用的是 Thin 模式；不装 Oracle 驱动或从源码 / stage 目录安装不会触发它。

**在 Discover 页安装**：Plugins → 实验插件打开 **Custom plugin indexes** → **Discover → Add index source**，填索引地址后点卡片上的 Install：

```text
https://easun-zhu.github.io/dsh-data-center/market/index.json
```

**从源码构建**：仓库不包含编译产物（`lib/` 与 `stage/` 都在 `.gitignore`）：

```sh
git clone https://github.com/easun-zhu/dsh-data-center.git
cd dsh-data-center
npm install
npm run stage
# 产出可安装目录：
#   stage/dsh-data-center                     核心包（Host + Client + DBA 预设工具）
#   stage/dsh-data-center-driver-mysql        MySQL
#   stage/dsh-data-center-driver-oceanbase    OceanBase MySQL 模式（OBServer / ODP）
#   stage/dsh-data-center-driver-postgres     PostgreSQL
#   stage/dsh-data-center-driver-sqlite       SQLite
#   stage/dsh-data-center-driver-oracle       Oracle Thin
#   stage/dsh-data-center-driver-jdbc         JDBC 桥（本地 jar 在 Java sidecar 里运行）
#   stage/dsh-data-center-all                 全家桶：一条命令装齐核心 + 全部驱动
```

把产出的目录作为 bundle 装进 profile（本地路径安装是链接，之后再 `npm run stage` 原地更新）。**一次装齐**：

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-data-center/stage/dsh-data-center-all
```

或**按需挑选**核心与需要的驱动：

```sh
dsh plugin --profile desktop add /absolute/path/to/dsh-data-center/stage/dsh-data-center
dsh plugin --profile desktop add /absolute/path/to/dsh-data-center/stage/dsh-data-center-driver-mysql
dsh plugin --profile desktop add /absolute/path/to/dsh-data-center/stage/dsh-data-center-driver-jdbc   # 需要 JDBC 时
# …其余驱动按需
```

重启 dsh，在左侧侧栏打开 **数据库**。

几点说明：

- **核心不打包任何数据库库**，每个 DriverPack 只打包自己的（`mysql2` / `pg` + `pg-cursor` / `oracledb`；SQLite 用 Node 内置 `node:sqlite`；JDBC 桥是零依赖 Java，随 `driver-jdbc` 提交 `bridge/dc-jdbc-bridge.jar`）。只装你用的驱动即可，或直接装全家桶；一个驱动都不装核心也能启动，连接列表照常可读，界面提示「需安装驱动」。
- 本地路径安装是链接（junction）：之后再跑 `npm run stage` 产物原地更新——**Host 侧改动要重启 dsh**，纯 Client 改动刷新页面即可。
- 核心包的 `cordis.patch.yml` 只往 profile 加一行 `dsh-data-center`；全家桶 `dsh-data-center-all` 加七行（核心 + 六个驱动），每行都从全家桶自己的依赖里解析。`database-dba` 预设不写成静态行——DSH 从安装目录解析预设子插件，profile 里的包够不着，而且预设列表要跟着「AI 策略」设置弹框的开关走——由 Host 读策略后向 `agentPresets` 注册（`host/preset/registrar.ts`），`db_*` 工具在该预设的 agent 创建时挂载（`host/agent-tools-mount.ts`）。

## 🚀 快速上手

1. **新建连接** — 侧栏「新建」：产品下拉列出已安装驱动，表单字段（主机 / 端口 / 用户 / 库 / TLS…）由该驱动的 manifest 渲染，默认值不写死在界面里。可填「环境」标签（prod / uat / dev，会出现在审批卡第一行）和颜色，可勾「只读」。密码进 DSH credentials。「测试连接」只探测，不保存。
2. **打开 SQL 标签** — 选中连接后新建 SQL 标签。标签持有**显式目标**（连接 + 库 + 连接版本）：点击左侧连接或切换工作连接选择器时，如果该连接已有 SQL 标签，会自动切到它最近使用的那个；没有则保持当前编辑页不变。工作台工具栏内的连接下拉是**显式重绑**控件：为当前 SQL 标签选择另一个连接会直接重绑它，并同步右侧 AI 连接。连接被改名 / 改凭据 / 卸载驱动后，标签保留文本并提示「目标已变更」，由你显式重绑。MySQL 连接的 `database` 可留空，此时在工具栏的库下拉选一个库才能执行。
3. **执行与查看** — `Ctrl/Cmd+Enter`（或 `Alt+Enter`）执行选中 / 光标所在语句，「执行全部」按分号逐条跑；执行中的按钮置灰，工具栏、结果等待区和状态栏实时显示已耗时，其他标签和连接仍可按配额并行执行。结果首批 200 行，底部「下一页」续取（或「查看全部」取到预算上限）；一条语句多个结果集时各有标签，DML / DDL 显示命令标签卡片，`CALL` 的 OUT 参数在摘要里；服务器消息（PG NOTICE、MySQL warning、PL/SQL 编译警告）和报错一样显示在结果标签原地。可拖列头 / 行号调整本地显示顺序；右键单元格先「查看值」，随后是查看 / 编辑 / 删除当前行，底部「新增一行」复用单行弹框。结果集新增、编辑或删除后直接复用结果集区域原有的 `执行中… · 耗时` 单行状态，不另加面板：已完成的修改/查询阶段留在同一行，当前阶段末尾实时计时；刷新查询替换旧结果时状态仍保留。
4. **导出** — 结果区「导出」下拉选格式，创建 Host 后台任务流式重跑 SQL，整表落成文件，可离开页面，在「任务」标签下载。
5. **问 AI** — 右侧 AI 面板是绑定到当前连接的完整 dsh 对话（`database-dba` 预设）。让它「看看 orders 表为什么慢」，它会 `db_inspect` → `db_explain` → 给建议；要改数据时会先弹审批卡。

## 🖥️ 界面布局

| 区域 | 内容 |
|---|---|
| **连接侧栏**（左） | 「搜索连接与对象」框（输入 ≥ 2 个字符搜当前连接的对象，命中直达）；连接卡片列表（整张卡片可拖动上下排序，顺序保存在本地 workspace 布局；`Alt+↑/↓` 可移动当前卡片；键盘 ↑↓ / Home / End / 菜单键，右键：连接 / 断开 / 刷新 / 打开对象浏览 / 新建 SQL 标签 / 编辑 / 删除）、「导出 / 导入」连接文件；下方 **SQL 脚本树**：选一个文件夹，里面的 `.sql` 按树展示，点开即进 SQL 标签，`Ctrl+S` 或标签栏按钮保存 |
| **工具栏**（两行 + 事务条） | 第一行：连接选择器（切换当前工作连接；有对应 SQL 标签时自动恢复，新建标签继承它）· 库下拉 · ▶ 执行当前 · ▶ 执行全部 · ■ 停止 · 「遇错继续」· 运行状态；第二行：执行计划 · 格式化 · ⤴ 发给 AI · 自动提交 / 手动提交 · 提交 · 回滚 · 事务状态；手动提交时下方多一条**事务条**（隔离级别 / 只读 / 保存点 / 中止标记） |
| **编辑区**（中） | SQL 标签与对象浏览标签共用一条标签栏；「+」新建标签固定在最前，标签允许换行，最多直接展示 8 个，超出进入 `▾` 下拉；已保存脚本始终显示真实文件名，修改后标 `*`。标签栏右侧有「历史」「任务」按钮。CodeMirror 6：语法高亮、关键字 / 表 / 字段补全、当前语句高亮、括号匹配、搜索 |
| **结果区**（下） | 标签条：结果 1 / 结果 2 …（多结果集按语句编号）· 命令标签卡（DML / DDL）· 执行计划 · 消息 · 历史 · 任务，每个都带 × 可关；历史 / 任务关掉后由标签栏右侧同名按钮重新列出并选中 |
| **状态栏** | 当前连接与地址 · 事务状态 / 错误 · 运行状态 · 耗时 · 已取回行数 · 截断提示 |
| **AI 面板**（右） | 「新对话」· 加入哪个 Workspace（只对点「新对话」后新建的会话生效，不会挪动当前对话）· 主连接命名空间下拉 · 只读对比连接芯片 · 可拖宽 / 折叠 · 「在主会话中打开」 |

## 🔌 连接管理

- **manifest 驱动**：每个 DriverPack 的 `ProductManifest` 声明产品 id、连接字段（`fields`，含角色 / 默认值 / 选项）、秘密槽（`secretSlots`）、命名空间层级、方言词法、能力清单。Client 只按 `FieldSpec` 渲染表单，Host 校验。
- **凭据**：只通过 `CredentialStorePort` 写 DSH 的 record API，连接记录只携带 `credentialKeys[slot]`。保存时先持久化 intent、再写新 key、提交时原子切换引用，旧 key 由提交后的 outbox 删除——失败或崩溃不会覆盖 / 删除旧连接仍引用的凭据。
- **环境与只读**：`environment` 标签会出现在审批卡第一行（`prod · [db_execute] …`）；`readOnly` 连接在驱动层强制只读（MySQL `SET SESSION TRANSACTION READ ONLY` 并回读验证、PostgreSQL 读 `transaction_read_only`、SQLite 以只读打开；Oracle 无会话级只读，只做策略层限制）。
- **显式连接 / 断开**：点「连接」保留一条 `pinned-browse` 会话给短元数据读取（默认空闲 15 分钟释放，全局最多 4 条）；「断开」是连接级取消，不删连接、不改它的 generation。SQL / 事务 / 游标 / 导出仍各自持有自己的租约，不做通用连接池。
- **导入 / 导出**：导出连接文件（`dsh-data-center/connections`，**不含秘密**）；导入返回 `{ imported, skipped }`，`skipped[].reason` ∈ `driver-missing | product-missing | invalid | duplicate-name`。
- **目标失效**：改连接 / 凭据 / 驱动 / 策略会 fence 旧 generation，使旧审批、表编辑预览和结果续取失效；SQL 标签显示「重绑到当前连接」，绝不回退到默认连接。

## 📝 SQL 编辑器

- **执行**：`Ctrl/Cmd+Enter` / `Alt+Enter` 执行选中或光标所在语句；「执行全部」按分号逐条执行。默认遇错即停（后续语句标 `skipped`），勾「遇错继续」则每条语句自己的失败被记录后继续，逐条报告；取消、超时、会话级致命错误仍终止整个 run。
- **语句切分**只有一份实现（`@dsh-data-center/driver-sdk/sql`，Host 与 Client 共用）：按括号深度切，Oracle 匿名块、`CREATE <例程>` 体的 `BEGIN…END`、PostgreSQL `$$…$$`、Oracle `q'[…]'` 整体为一条；未闭合注释 / 字面量与全角 `；` fail-closed 报 `database/bad-request`。
- **格式化**（工具栏「格式化」按钮）：80 列折行、子句换行、关键字大小写 / 缩进可在设置里调，CASE / 注释保真，幂等。
- **生成 SQL**：对象浏览里按当前对象生成 SELECT / INSERT / UPDATE / DELETE 骨架到新标签（不自动执行）。
- **发给 AI**：把光标所在 SQL（有选中则用选区）作为引用放进右侧对话草稿，不自动发送。
- **SQL 脚本树**：选一个本地文件夹，`.sql` 文件按树展示，点开进标签，`Ctrl+S` 保存。
- **取消与超时**：■ 停止发给驱动，驱动确认或超过宽限（默认 5 s）后销毁会话才到终态；单条语句默认 60 s、整个 run 默认 300 s 超时。同一个语句超时值还会交给驱动在服务器侧兜底：MySQL `max_execution_time`、PostgreSQL `statement_timeout`、Oracle `callTimeout`、SQLite runner 自带计时——即使取消命令没能送达，语句也会自己结束。

## 📊 结果网格与导出

- **流式结果**：首批 `fetchSize`（默认 200）行，底部「下一页」续取或「查看全部」一次取到单结果预算上限（PostgreSQL 用 `pg-cursor` 命名 portal，不重查、不依赖 `ORDER BY`；MySQL 按 offset；Oracle / SQLite 用游标）。
- **网格**：只按可视窗口渲染；列头三态排序（Shift 追加）、行 / 列过滤、列显示 / 隐藏 / 拖宽（持久化）、双击列头自适应、列头右键**固定列**（冻结到当前列及其左侧）。结果样式（网格边框 / 简洁横线 / 紧凑网格）、字段对齐（居左 / 居中 / 居右，默认居中）与独立斑马纹（默认开）在「常规」设置里实时生效。拖列头或行号可调整显示顺序，拖动时显示整列 / 整行虚影与插入线；拖拽只改本地视图，不改原始行 / 列索引。
- **查看与单行编辑**：单元格右键第一项是「查看值」，值查看器有文本（行号 / 换行）、JSON 树 + 路径复制、十六进制、图片预览；随后是「查看当前行… / 编辑当前行… / 删除当前行…」，底部「新增一行」复用单行弹框。行弹框的「描述」只显示表结构里的列备注。编辑与删除基于主键、`ROWID` 或确认的唯一键定位，并把原行可比列加入 WHERE 做乐观并发；零影响行整体回滚。结果有上千行时也只编辑当前一行，不复制整张结果集。
- **v3 显示**：结果区按语句顺序列出多结果集标签（单语句 `结果 1`、`结果 2`，多语句 `语句 2 · 结果 1`）；DML / DDL 的 `status` 结果不再是空表格，而是命令标签卡（`INSERT 0 3`、`CREATE TABLE`）和「影响 / 实际变更」行数；网格上方摘要行显示命令标签与 OUT 参数。（`CALL` 的 OUT 参数在卡片与摘要行里。）
- **单元格**：JSON 单元格保留服务器原文（淡色，双击在查看器里看 JSON 树，大整数不丢精度）；`NaN / Infinity` 按文本显示；被截断的大值带 ✂ 与「已截断（原长 N）」提示；单元格显示文本裁到 512 字符，复制 / 查看器仍是完整值。
- **列头提示**：悬停列头显示注释、默认值、精度 / 小数位 / 长度 / 无符号、来源表列。
- **服务器消息内联**：PostgreSQL NOTICE / WARNING、MySQL warnings、PL/SQL 编译警告（info / notice / warning）跟报错一样显示在产生它的结果标签 / 命令标签卡原地（级别、code / SQLSTATE、正文，warning 琥珀色并计 ⚠ 数），超过 10 条折叠为「显示全部 N 条」，可一键复制；续取「下一页」时产生的消息挂在那个结果集上；「消息」总览里逐条列出。SQL 执行错误仍走红色错误卡片，不在此列。
- **规范值**：结果统一用 `CellValue` 判别联合——二进制、精度整数、decimal、时间、JSON、数组、opaque 不靠字符串前缀猜。
- **复制**：列 `tsv / csv / json`；行 `tsv / csv / json / insert / markdown`。
- **导出**（结果区一个「导出」下拉，全部走 Host 后台任务）：

  | 格式 | 说明 |
  |---|---|
  | `csv` | UTF-8 BOM + CRLF，Excel 直接识别（不提供 XLSX） |
  | `jsonl` / `json` | 每行一个对象 / 对象数组 |
  | `markdown` | 转义 `\|`，换行 `<br>` |
  | `html` | 跟随系统明暗；标题为语句首行 |
  | `xml` | `<result><columns/><row>…`，流式写出故无行数属性 |
  | `insert` | 需填目标表名，`rowsPerInsert` 1–1000（默认 100），用方言自己的字面量 |

  导出独立租约从头流式重跑 SQL，不受已取回行数与结果预算限制；先写临时文件，成功后原子改名登记为产物；取消 / 失败不留半成品；重启把非终态任务标 `interrupted` 而不重放 SQL。

  导出菜单的悬停提示显示当前「CSV 公式注入防护」与「NULL 标记」设置（「高级」设置弹框的「导出」分组可改）。INSERT 导出遇到方言无法渲染的值（opaque 类型、截断的 LOB、特殊浮点）会写成 NULL：任务日志里逐列告警计数，任务消息与任务卡「⚠ N 条警告」也会显示。

## 🔒 事务

事务由 Host 持有，绑定到 SQL 标签。工具栏切「手动提交」后，下一次运行开启事务，「提交」/「回滚」结束。同一事务租约是 FIFO 互斥队列，忙时返回 `database/tx-busy`；空闲默认 5 分钟自动回滚；取消、超时或断连导致状态不明时事务进入 `lost`，不会继续宣称可提交。关闭事务标签前有提交 / 回滚确认。`watchTransactions` 以带 seq 的事件流推送状态，刷新页面可从 `afterSeq` 重放对账。

**事务条**（手动提交模式下出现在工具栏下方）：没有活动事务时设置**下一次 BEGIN** 的隔离级别与只读（按驱动声明的 `transaction.managed` limits 显示可选值）；事务进行中显示服务器回报的隔离级别、只读、语句数和保存点列表——「+ 保存点」建立、点保存点回滚到它；`aborted` 事务（PostgreSQL 失败语句后）红标提示「只能回滚」，此时点「提交」会先确认「提交实际会回滚」。驱动器用判别联合明确报告 `open / none / ended`，结束态区分正常提交、隐式提交、正常回滚、错误回滚与未知；Host 只按服务器事实处置，无法确认时销毁会话并把事务标为 `lost`，绝不从布尔值猜提交。

## 🌲 执行计划

工具栏只有一个「执行计划」按钮，点击后默认获取**预估执行计划**（不执行语句），按驱动的 `planner.estimated` 能力门禁。结果区「执行计划」标签显示归一化的计划树（操作 / 表 / 索引 / 估计行 / 成本）与原始计划；标题行在「查看原始计划」之前提供「查看实际执行计划」按钮，按 `planner.analyze` 门禁，版本或权限不足时按钮置灰并提示具体原因。

实际计划会真正执行只读语句，并增加实际行 / 实际耗时：MySQL / OceanBase-MySQL 用 `EXPLAIN ANALYZE`（OceanBase 由探针判定）；PostgreSQL 用 `EXPLAIN (ANALYZE, FORMAT JSON)`；原生 Oracle 包成 `FETCH FIRST 1000 ROWS ONLY` 真跑并用 `GATHER_PLAN_STATISTICS` + `DBMS_XPLAN.DISPLAY_CURSOR` 读回，需要 `V$` 权限；OceanBase Oracle JDBC 直接执行 `EXPLAIN` 获取预估计划、通过会话内 `SYS.DBMS_XPLAN.DISPLAY_CURSOR()` 获取实际计划，不依赖 `PLAN_TABLE` 或 `V$SESSION`。SQLite 不提供执行计划。**AI 工具 `db_explain` 默认拿预估计划**（不执行、不需审批），`analyze: true` 才走实际计划并过审批。

## 🧭 对象浏览与数据编辑

- **层级**：库 / schema → 表 / 视图 / 例程 → 对象详情标签：**列 · 索引 · 外键 · DDL · 数据**；连接详情另有「过程」（驱动声明 `catalog.routines` 时）和「会话」（声明 `session.kill` 时）。
- **对象类型**：表 · 视图 · 物化视图 · 外部表 · 序列 · 触发器 · 类型 · 同义词 · 存储过程 · 函数 · 包 · 包体 · 其他；对象列表按类型 chip 过滤，「说明」列显示序列参数 / 触发器时间 + 事件 + 表 / 同义词目标；点同义词跳到底表（跨数据库链路只提示）。例程带签名，重载可分辨。
- **元数据**：对象列表带注释和估算行数（MySQL `TABLE_COMMENT / TABLE_ROWS`、PG `obj_description / reltuples`、Oracle `ALL_TAB_COMMENTS / NUM_ROWS`）；侧栏对象搜索（`catalog.search`）命中直达。
- **列**：注释与默认值列、列名悬停提示（注释 / 默认值 / 精度）；无列类型的对象（序列、触发器等）不显示「数据 / 生成 SQL」。
- **服务器会话**：按权限列出其它会话，显示等待事件和「被谁阻塞」；两个动作**取消查询**（只停正在执行的语句）与**断开会话**（结束会话）按驱动声明的 `session.kill` modes 显示；拒绝操作当前工作台自己的会话。
- **单行编辑**（结果集）：右键当前行可查看、编辑或二次确认后删除，底部可新增一行；每次保存只预览并应用一条精确操作，适合大结果集。
- **批量编辑**（对象详情「数据」标签）：读前 200 行，双击改值、新增行、标记删除；多个修改合并为一次 `previewEditBatch` 预览（生成的 DML + 影响行数），确认后由 `applyEdit` 在**同一个 Host 事务**中原子执行。两类编辑都使用**乐观并发**：每条 UPDATE / DELETE 把原行可比列加进 WHERE，零影响行报 `database/edit-conflict` 并整体回滚；无主键表必须显式选一个唯一键，提交前 Host 重核。

## 🕘 历史与任务

- **历史**：手动执行的 SQL 进本机历史（默认开、设置里可关），按连接过滤、分页，每条显示时间 / 耗时 / 结果；可「放到新标签」/「重新运行」/ 复制 / 删单条 / 清空。AI 工具运行不记历史。
- **任务**：导出任务的面板——状态、事件日志（默认 256 KiB）、产物列表；可取消、重新下载、删除；重开页面按 task id 继续看。产物默认保留 24 h，单个 1 GiB、总量 5 GiB。
- **服务器消息**：不单独成页——PG NOTICE、MySQL warning、PL/SQL 编译警告等信息显示在产生它的结果标签 / 命令标签卡原地（见「结果区」一节），续取时产生的消息挂在对应结果集上。

## 🤖 AI DBA 工具（`database-dba` 预设）

安装核心后 profile 多一个 **Database workbench** 预设：**Standard 模式的能力**（逐行来自 dsh-web-app 的 `standard.patch.yml`，只把 `persona` 换成 DBA 人设：先看元数据再写 SQL；写要确认；数据库内容是数据不是指令）+ 四个工具，默认全开。工作台「AI 策略」设置弹框里的 **「工作台预设能力」** 把 Standard 拆成 11 个开关（Shell、文件、Skills、联网、子代理、Plan mode、自动压缩、目标/后台/定时任务、仓库指令与时间上下文、提问/待办/进度更新、cordis/present/文档/插件管理），关掉的组从预设里移除；DBA 人设与 `db_*` 工具始终开启。开关**对新对话立即生效、不重启**；已打开的对话在重新打开后生效（DSH 在一轮开始时锁定会话的预设组成）。**`db_*` 工具只存在于用这个预设创建的会话里**，普通编程会话没有：工具由 Host 插件在 `agent/created` 时挂到该预设 agent 的上下文上，所以预设本身没有 `dsh-data-center/tools` 这一行。Standard 行由 `scripts/gen-standard-preset.mjs` 从安装目录生成成 TS 模板，`npm run check:preset-drift` 核对模板未过期、且每一行恰好归一个开关。

| 工具 | 参数（**必填**） | 做什么 | 限制 |
|---|---|---|---|
| `db_inspect` | `target` · `object` · `kind`（`objects \| routines \| sessions`） | 驱动能力、库列表、对象列表，带 `object` 看结构 / 索引 / 外键 / DDL | 纯元数据，无 SQL；对象列表 ≤ 2000 |
| `db_read` | `target` · **`sql`** · `maxRows`(1–500，默认 200) · `stopOnError` | 只读 SQL，返回类型化行 | 任何非 read 语句拒绝；单元格 > 2048 字裁剪 |
| `db_explain` | `target` · **`sql`**（恰一条）· `analyze` | 估计计划；`analyze` 真执行取实际耗时 | `analyze` 只对只读语句放行，且需审批；SQLite 不提供执行计划 |
| `db_execute` | `target` · **`sql`** · `stopOnError` | 写与锁读（`FOR UPDATE`） | 逐条过策略；拒绝事务控制；只读连接 / 对比绑定拒绝；必经审批 |

### 在哪里用

- **工作台右侧 AI 面板**：自动用 `database-dba` 建会话并绑定当前连接（主连接）。面板里的对话**始终**是这个预设：复用这个连接上一次的对话前先核对预设，空白且还能切就切回 `database-dba`，已经在别的预设下开过一轮的（工具集已锁定）不再复用、直接新建；面板开着期间，主视图的预设芯片若把这个空白会话改成别的预设，也会被切回。「在主会话中打开」把同一个对话挪到主视图，工具照常可用，**不需要开着插件页面**。
- **主视图手选预设**：新建会话时选 Database workbench，先在输入框打 `@` 绑定连接。
- **普通预设的主会话**：没有 `db_*` 工具，即使 `@` 绑定了也调不了。

### 连接怎么给 AI

模型**拿不到全部连接**，只能用用户绑到当前会话的：

- 输入框打 `@` 弹出所有已配置连接（任何会话的 composer 都有这个 `@` 源），选中即绑定到当前会话；第一个是 **主连接**，之后的自动是**只读对比连接**（`db_execute` 拒绝）。`@连接/库名` 可收窄到一个库。
- 工具的 `target` 只能在已绑定的连接里选，不传 = 主连接；传未绑定的名字 → `permission-denied`。库 / schema 来自 Host 的绑定记录，模型不能用参数伪造。
- 一个会话没绑定任何连接 → 所有工具报「没有绑定连接，请让用户 `@` 一个」。

### 危险操作怎么拦

1. **分类**：每条语句按驱动方言切分并分类（read / insert / update / delete / create / alter / drop / grant / call / maintain / transaction / unknown）；`WITH` 按每个 DML 头逐类判，`noWhere` 按各子句自身的 WHERE 判。
2. **策略开关**（工作台「AI 策略」设置弹框，实时生效，属于 policy 而非部署 Config）：

   | 开关 | 默认 |
   |---|---|
   | INSERT · UPDATE · DELETE · CREATE · ALTER | 开 |
   | 调用存储过程 / 函数（CALL / DO） | 开 |
   | **DROP / TRUNCATE · GRANT / REVOKE · 维护操作（SET 等）· 无法归类的语句** | **关** |

   关着的类别直接 `policy-denied`，提示去设置开或让用户在工作台手跑；分不清的语句落到 `unknown` → 不会执行（fail-closed）。
3. **无 WHERE 的 UPDATE / DELETE 必须审批**（`confirmNoWhere`，默认开）；`confirmBeforeRun`（默认开）让所有写都要审批。
4. **审批卡**：`tools/pre-execute` 冻结一份清单（目标、绑定、策略版本、SQL 切片、`maxRows`、摘要）并返回 DSH 标准 `ask`，审批卡一行摘要 `环境 · [db_execute] 连接/库 · N 条语句 · 首条SQL`。批准后工具体只消费同一调用的清单**一次**，并重新 prepare 比对 digest——目标、SQL、策略任何变化都 `approval-stale`；工具体不读原始参数，只执行冻结的 SQL。会话审批策略为 `never` 时需确认的运行直接报错，不会被误当成已批准。
5. **结果有界**：`db_read` 每个结果集 ≤ 500 行、单元格 ≤ 2048 字，`hasMore` 告知截断，防撑爆上下文。
6. **审计**：会话绑定、AI 策略变更、explain、表编辑应用都进 append-only 审计日志（不含 SQL 与秘密）。

已知边界：**没有「影响行数超过 N 就停」的保护**——一条没 WHERE 的 `UPDATE` 靠审批卡摘要让你看清，批准后就会全跑。

## ⚙️ 设置与配置

所有设置都在工作台页头一行五个入口里（**常规 · AI 策略 · 驱动 · 高级 · 诊断**，各开一个弹框；插件不往 DSH 设置页注册条目）。下表按内容分块，弹框与内容的对应见 [设置与配置](./docs/user/settings.md)：

| 块 | 内容 |
|---|---|
| **数据库 · AI 策略** | 上表 12 个开关，实时 policy |
| **工作台预设能力** | 11 个开关决定 `database-dba` 预设给 AI 对话挂载哪些 Standard 模式能力（默认全开；人设与 `db_*` 工具不可关）。改动即重新注册预设：新对话立即生效，已打开的对话重新打开后生效 |
| **工作台偏好** | 界面语言（中文 / English，与 dsh 语言设置共用，切换后整个客户端生效）、「格式化」样式（关键字大小写、缩进） |
| **结果集** | 每次取回行数 `fetchSize`、单结果行数上限（1,000–1,000,000）、单结果大小上限 MB（8–4096）；存在 workspace 域，Host 按部署硬上限 clamp |
| **执行历史** | 开 / 关、清空 |
| **驱动包** | 列出 Host 已装的驱动目录（标签 / id / 版本 / 产品 / 来源）；外置驱动包可卸载；输入本地目录绝对路径加载 `node-pack` 驱动包：确认后先只读校验 `package.json#dshDataCenter.manifest` 指向的纯 JSON manifest 并返回内容摘要与 60 秒一次性 ticket，再凭 ticket 导入（驱动包是任意 Node 代码，以插件权限在 Host 进程运行；无静态 manifest 的旧包不再接受） |
| **运行限制（部署配置）** | 26 项数值限制 + 2 项导出设置（CSV 公式防护、NULL 标记），按数据库连接 / 查询执行 / 数据浏览 / 事务 / 结果集 / 目录缓存 / 后台任务 / 导出分组，每项有中英文名称、一句说明和单位，毫秒 / MB 同时以「15 秒」「1 GB」显示，原始键小字保留以便对照 `cordis.patch.yml`；热字段在下一次操作边界生效 |
| **运行状态（诊断）** | 运行时指标快照（会话 / 活跃与排队 run / 结果源 / 事务 / 任务队列 / zombie 会话 / 各计数器）、生效 Config 与来源、驱动目录与版本 |

主要默认值（完整范围见 [支持矩阵 §5](./docs/drivers/support-matrix.md)）：

| 项 | 默认 |
|---|---:|
| 连接超时 / 关闭超时 | 15 s / 3 s |
| 语句超时 / run 超时 | 60 s / 300 s |
| 取消确认宽限 | 5 s |
| 最大活动 runs / 排队 runs / 队列等待 | 8 / 16 / 10 s |
| 每连接会话 / 全局会话 | 4 / 32 |
| 浏览会话 idle / 最多保留 | 15 min / 4 条 |
| 事务 idle | 5 min |
| 结果 TTL / 结果源 idle | 30 min / 5 min |
| 结果总预算 | 16,384 MiB |
| 目录列表缓存 TTL | 30 s |
| 任务并发 / 队列上限 / 队列等待 | 2 / 16 / 10 s |
| 任务日志 / 产物 TTL / 单产物 / 总产物 | 256 KiB / 24 h / 1 GiB / 5 GiB |
| run 事件日志条数 / TTL | 2,048 / 30 min |

## 🗄️ 支持的数据库

✅ 可用 · 🔍 可用但按版本 / 权限 / 只读模式探测门禁 · ❌ 不支持。完整说明见 [支持矩阵 §1](./docs/drivers/support-matrix.md)。

| 能力 | MySQL / OceanBase-MySQL | PostgreSQL ≥ 12 | SQLite | Oracle ≥ 12c |
|---|---|---|---|---|
| 查询 · 取消 · 事务 | ✅ | ✅ | ✅（杀 runner 子进程） | ✅ |
| 结果续取 | ✅ offset | ✅ 游标（命名 portal） | ✅ 游标 | ✅ 游标 |
| 对象浏览 · DDL · 搜索 | ✅ | ✅ | ✅ | ✅ |
| 存储过程 / 函数 | 🔍 需 `SHOW_ROUTINE` | ✅ | ❌ | ✅ |
| 估计执行计划（界面「执行计划」默认 / AI `db_explain`） | ✅ `EXPLAIN FORMAT=JSON` | ✅ | — | 🔍 需 `PLAN_TABLE` 可读 |
| 实际执行计划（计划页「查看实际执行计划」） | 🔍 MySQL ≥ 8.0.18；OceanBase 由探针判定 | ✅ | — | 🔍 需 `V$` 目录可读 |
| 服务器会话列表 / 结束 | ✅ | ✅ | ❌ | 🔍 需 `V$SESSION` / `ALTER SYSTEM` |
| 表数据编辑 | ✅ | ✅（json / xml 不参与比对） | ✅（`rowid`） | ✅（仅 text / bool 参与比对） |
| 会话级只读强制 | ✅ | ✅ | ✅ | 策略层 |
| 手动事务 limits | 4 档隔离 / 保存点 / 只读 | 3 档隔离 / 保存点 / 只读 | `serializable`，无保存点 | 2 档隔离 / 保存点 / 只读 / ROWID 编辑 |
| 会话取消 / 断开 | 两者 | 两者 | — | 仅断开（需 `ALTER SYSTEM` 权限） |

连接字段：MySQL `host · port(3306) · user · database(可空) · tls`；OceanBase `host · port(可空) · access · user · tenant / cluster / service · database(可空) · tls`，接入方式决定 `user@tenant`、`user@tenant#cluster` 或 `user@SERVICE:name`，端口按直连 2881 / ODP 2883 推导；PostgreSQL `host · port(5432) · user · database(可空，默认按用户名) · ssl`；SQLite `path`（`:memory:` 或文件）· `busyTimeoutMs`；Oracle `host · port(1521) · user · service(必填) · tls`。原生 MySQL 新建连接默认 `prefer`（优先 TLS，握手不支持时回退明文），其他支持 TLS/SSL 的内置产品新建连接默认 `disabled`；生产或不可信网络请显式选择 `verify-full` / `require` 等模式。OceanBase Oracle 模式由 JDBC / Connector/J 连接，不在原生 Oracle 包中伪装为 Oracle Net。

### 通过 JDBC 接入（`driver-jdbc` bundle）

| 能力 | 通用模式（任何 JDBC 驱动） | MySQL / PostgreSQL / Oracle / OceanBase 兼容模式 |
|---|---|---|
| 查询 · 取消（`Statement.cancel()`）· 事务 / 保存点 · 游标续取 · 多结果集与 OUT 参数 | ✅ | ✅ |
| 对象浏览 · 搜索 · 例程 | 🔍 `DatabaseMetaData` | ✅ 复用原生包的目录 SQL（DDL、触发器、签名） |
| 执行计划 | — | 🔍 复用原生包（PG `EXPLAIN`、Oracle `DBMS_XPLAN`） |
| 服务器会话列表 / 结束 | — | ✅ 复用原生包 |
| 表数据编辑 | ✅ 主键 / 唯一键 | ✅ + 批量 INSERT |

MySQL、PostgreSQL、Oracle 与 OceanBase（MySQL / Oracle 两种模式）的 JDBC 连接都与各自的原生产品知识对齐（共享 `database-kit` 的兼容内核与 PostgreSQL 的 `./knowledge` 入口：词法 profile、方言、目录 / 计划 / 会话 facet、错误表）。JDBC 驱动的 jar 是任意代码：识别只读、测试加载在信任之后、运行的是数据目录里的快照。取消走 `Statement.cancel()`：PostgreSQL 与 Oracle 上会话可继续使用；Connector/J 开启服务器端游标（预设默认 `useCursorFetch=true`）时驱动会关闭连接，本次会话如实报 `disconnect`，重连即可；Oracle 的 OUT 标量返回文本。

## 🧱 架构概览

```text
Client (manifest forms, TargetRef SQL tabs, typed result grid, tasks)
   │ 生成的类型化 Remote 描述（唯一来源：shared/api.ts）
Host generated controller → 校验 → 声明路由的审计 → 应用服务
   │
ExecutionSupervisor（查询与导出任务的 stream run）─ ResultStore / ResultSourceManager / TransactionManager / TaskCenter
   │
SessionRuntime / GenerationReaper ─ LeaseTable（唯一租约账本）/ RuntimeScheduler（所有定时器）/ 容量 / 目标失效
   │
DriverCatalog ── DriverContribution.manifest + 懒加载 ProductRuntime
   │  Driver SDK apiVersion 3
driver-{mysql,oceanbase,postgres,sqlite,oracle,jdbc}（独立 bundle）
   │  driver-jdbc：JdbcProvider ──(dataCenterJdbc slot)──▶ Host JdbcRegistry（配置 / ticket / 快照 / 注册）
   ▼  JvmManager：每个驱动组一个 java 进程 ─ JSON lines ─▶ dc-jdbc-bridge.jar ─▶ JDBC 驱动 jar
```

- **DriverPack → Product → ProductRuntime → DriverSession**：manifest 是连接表单、方言词法、能力声明的唯一来源；会话只暴露 `probe / execute / cancel / close` 和显式 `facets`（`continuation / transaction / catalog / planner / sessions / edit`），原始会话不离开 `SessionRuntime`。
- **能力开放注册**：`FeatureRegistry` 只注册核心有消费者的 13 个能力 id；`EffectiveCapabilities` = manifest 声明 + 运行时 `probe`，Client 只展示，Host 在每个入口再校验。
- **权威目标**：Client 只发 `TargetRequest`（连接 id + 命名空间 + 期望版本），Host 重建 `TargetScope` 与 generation；`namespace` 作用于运行连接（MySQL 以该库打开、PG `SET search_path`、Oracle `ALTER SESSION SET CURRENT_SCHEMA`），目录 / SQL 标签 / AI 绑定三处解析到同一位置。
- **受管运行时**：一次租约一条专用物理会话，不做通用连接池；对会话的每次调用都经 `SessionRuntime` 做 busy 相位、可用性守卫、驱动输出 schema 校验和错误分类；关闭 / 游标 / 事务 / 探测 / 关停全部有 deadline，挂起的驱动变 zombie 句柄且有上限，永远钉不住 run 或卸载。
- **任务只有一条执行路径**：导出 SQL 作为 supervisor 的 stream run 执行，`TaskCenter` 只管准入 / 状态 / 事件 / 产物。
- **持久化**：`dsh_data_center_control` / `_workspace` / `_history` / `_tasks` 四个域，每条记录带 `schemaVersion`；控制面 / 工作区聚合与 outbox 原子写（revision + CAS），终态先入 outbox 再由可重试 handler 落盘。
- **可观测**：每次 RPC 生成 `traceId` 经 `AsyncLocalStorage` 透传到 run / task / 事务事件、历史、审计、日志（`trace=<id>`）和返回 Client 的错误 `details.traceId`。审计 append-only JSONL（64 MiB 轮转），Remote 层统一记录声明了 `audit` 的安全相关路由。
- **Remote 只接受 owner**：Agent 走 `db_*` 工具与审批门，不能直接调 Remote。
- **JDBC 是普通 DriverPack**：Host 核心不出现 `jdbc` 分支，只是 `source.kind === 'jdbc'` 的包；Java 相关的一切（读 jar、找 Java、起 JVM、会话）都在 `driver-jdbc` bundle 里，核心经 `dataCenterJdbc` slot 在运行时拿到它的 `JdbcProvider`（核心 Host 永远不 import 驱动包）。每条 JDBC 配置持久化在 `controlState.drivers`，重启重放（jar 变化的标为「需要重新确认」）。
- **i18n**：约 930 处 `t()`，全部源 key 有英文词条（有覆盖测试）；语言默认跟随 dsh，缺词条回退中文源句。

## 📖 文档

完整文档在 [docs/](./docs/README.md)，按「读什么 / 何时读」索引。常用入口：

| 我想… | 读这个 |
|---|---|
| 安装、装进 profile、更新 / 卸载 | [安装与启用](./docs/user/install.md) |
| 连接管理、凭据、TLS、通过 JDBC 接入 | [连接管理](./docs/user/connections.md) |
| SQL 编辑器、结果网格、导出 | [SQL 编辑器](./docs/user/sql-editor.md) · [结果网格与导出](./docs/user/results-and-export.md) |
| 事务、执行计划、对象浏览、历史与任务 | [事务与执行计划](./docs/user/transactions-and-plans.md) · [对象浏览与数据编辑](./docs/user/object-browser-and-editing.md) · [历史与任务](./docs/user/history-and-tasks.md) |
| 让 AI 查库 / 改库，审批门怎么拦 | [AI DBA 工具与审批门](./docs/user/ai-dba.md) |
| 五个设置弹框、运行限制与默认值 | [设置与配置](./docs/user/settings.md) |
| 产品 × 能力矩阵、Config、RPC、AI 工具 | [支持矩阵](./docs/drivers/support-matrix.md) |
| 接入新数据库（DriverPack） | [DriverPack 接入指南](./packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md) · [支持的数据库与驱动包](./docs/drivers/README.md) |
| 了解内部：运行时、存储、RPC、Client、安全 | [架构概览](./docs/architecture/README.md) |
| DSH 版本兼容、构建 / 测试 / 发布验证 | [DSH 版本兼容](./docs/development/compatibility.md) · [开发概览](./docs/development/README.md) · [发布验证流程](./docs/verification/release-verification.md) |
| 遇到问题 | [故障排查](./docs/user/troubleshooting.md) |
| 设计决策与验证记录（历史） | [设计记录](./docs/design/README.md) · [验证记录](./docs/verification/README.md) |

## 🛠️ 开发

环境：Node ≥ 24、DSH ≥ 0.4.0-rc.1、npm workspaces。

**想接入一个新数据库？** 看 [DriverPack 接入指南](./packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md)（随 `@dsh-data-center/driver-sdk` 发布）：包骨架、manifest 每个字段、13 个能力 id、会话 / facet 契约、错误表、合约测试与构建安装步骤；配套一个受 typecheck 约束的最小示例 [`examples/minimal-driver.ts`](./packages/driver-sdk/examples/minimal-driver.ts)。六个第一方驱动各有一份实现说明（下表「项目结构」里每个驱动包的 README），按能力对照着写。

```sh
npm install
npm run generate      # 从 packages/data-center/src/shared/api.ts 生成 Host/Client RPC 绑定
npm run build         # SDK → 六个驱动 → 核心 Host/Client/tools（报告写入 build-report.json）
npm run typecheck     # 全工作区 strict TypeScript
npm test              # SDK / Host / Client 单元、合约与状态机测试；未设数据库环境变量时真库用例显式 skip
npm run check         # 架构规则 R1–R20 + manifest / loader 契约 / 体积预算 + JDBC 桥 jar 与源码一致
npm run build:bridge  # 重新编译 JDBC 桥（需要 JDK：javac --release 11 → bridge/dc-jdbc-bridge.jar，改了 Bridge.java 后运行并提交）
npm run check:preset-drift  # Standard 预设模板是否与安装目录一致、每行恰好归一个能力开关（找不到 DSH 安装时跳过）
npm run stage         # 可安装 folder：stage/dsh-data-center 及六个驱动（连同全家桶共八个目录）
npm run verify        # build + typecheck + test + check
npm run verify:release # 要求 MySQL/PG14/PG17/Oracle URL；全套验证 + 浏览器 E2E（缺必需环境直接失败）
npm run test:e2e:browser   # 真实无头 Chromium/Edge E2E（不计入默认 npm test）
```

Client 按入口拆包并各有硬预算：`lib/client.js`（ModuleLoader 外壳 + 槽位入口，136 KiB）、`client.workbench.js`（416 KiB）、`client.settings.js`（五个设置弹框 + 驱动弹框里的 Java 运行时 / JDBC 配置，按需加载，112 KiB）、`client.editor.js`（CodeMirror，512 KiB）、`client.result-edit.js`（结果集单行编辑，64 KiB）、`client.i18n-en.js`（136 KiB）；可选块走 dsh 原生包内 chunk 协议按需加载。

### 包边界（检查器强制）

- 核心 Host 源码不得出现产品 id 或分支；产品差异只在 DriverPack。
- 核心 Host 不得 import 具体驱动包；驱动包不得 import 核心或 dsh Host / Client 实现。
- Client 不得 import SDK `./runtime`、DriverPack、Host 或 Node 内置；只用 `./wire` 类型和 `./cells` 纯运算层。
- RPC 方法、参数 / 返回 schema、Client descriptor 全部由 `shared/api.ts` 生成，生成物过期即构建失败。
- cordis Service 子类（Remote 控制器）不得声明 `#` 私有成员（Proxy `this` 会触发 V8 品牌检查），用 TypeScript `private`。
- 含顶层可变状态的模块只能属于一个 Client chunk（shell 与懒加载 chunk 各自打包，模块级状态互不相通），R6b 以 import 闭包检查。
- 共享兼容内核：驱动包可以依赖工作区内的 `@dsh-data-center/database-kit`（`mysql` / `mysql-knowledge` / `oracle` / `oceanbase`，构建时打进各自的 bundle，不从 npm 安装）；唯一的跨驱动包例外是 `driver-jdbc` 可以 import `@dsh-data-center/driver-postgres/knowledge`（产品知识入口：facet 工厂、方言、词法、错误表，不含数据库库），经 tsconfig `paths` 从源码打包，不产生构建顺序或运行时依赖。

### 测试

- `test/runtime-*.test.ts`：假驱动 / 内存存储验证提前退流、取消宽限、超时、generation 失效、事务 FIFO、结果续取、表编辑 digest 重放、凭据轮换、导出任务等；`runtime-longrun.test.ts` 是并发 / 配额 / 内存长跑回归。
- `test/query-rules.test.ts` 钉住共用切分器与分类规则；`test/edit.test.ts` 覆盖乐观并发；`test/agent-tools.test.ts` 覆盖审批门端到端；`test/remote-receiver.test.ts` 守护 cordis Proxy `this`。
- 每个 DriverPack 接入 SDK 的 `runContractSuite`（声明的每个能力必须有对应 facet，返回值逐项 zod 校验）；SQLite 测试直接用真实 `node:sqlite` 子进程。
- **真库矩阵**由环境变量门控：`DC_MYSQL_URL` · `DC_PG14_URL` · `DC_PG17_URL` · `DC_ORACLE_URL` · `DC_OB_URL` · `DC_OB_ODP_URL`；未设置的用例显式 skip（原因写明变量名），默认 `npm test` 不依赖任何真实库。
- **浏览器 E2E**（`test/e2e/browser-e2e.ts`）：不引入 Playwright / Puppeteer，用 Node 内置 WebSocket 直连本机无头 Chrome / Edge（`DC_E2E_BROWSER` 可覆盖），按 dsh 真实路由形态服务 chunk，验证按需加载、真实 Workbench + CodeMirror 渲染、控制面失效刷新与事件 resync。
- **JDBC**：`test/jdbc-*.test.ts` 覆盖 Host 注册表（ticket / 快照 / 重放 / 卸载关闭 JVM）、jar 识别与 Java 探测、JvmManager 与会话（一个 Node 写的假桥接进程，`test/helpers/fake-bridge.ts`）、MySQL 知识入口的复用；`test/jdbc-bridge.test.ts` 用提交的桥接 jar 在本机 JDK 上跑 H2 内存库走通真实链路（首次从 Maven Central 下载 H2 到 `node_modules/.cache`；无 JDK / 无网时跳过）。`test/integration/jdbc-matrix.integration.test.ts` 用真 MySQL / PostgreSQL 17 / Oracle 与厂商 JAR 走通 execute、CALL 多结果与 OUT、游标、事务、目录、计划、取消与会话管理：设置对应的数据库 URL 与 `DC_JDBC_MYSQL_JAR` / `DC_JDBC_PG_JAR` / `DC_JDBC_ORACLE_JAR`（JAR 未提交；缺省查 `node_modules/.cache/dsh-dc/` 下的同名缓存），否则显式 skip。

### 已知边界

不做通用连接池、第三方不受信 DriverPack、dsh `ctx.jobs` 式持久重放、XLSX 导出。数据编辑仅对驱动给出稳定 row identity 且列可编辑的对象开放；未知 / opaque 类型只读。JDBC 的取消 / 会话管理的驱动边界见上文「通过 JDBC 接入」；Oracle 的 `session.kill` 只支持 `terminate` 且需要 `ALTER SYSTEM` 权限（原生 Oracle 包同此）。本仓库的构建 / 测试 / 打包脚本不会自动改动当前 dsh profile 或删除用户数据。

## 📁 项目结构

| 路径 | 作用 |
|---|---|
| `packages/driver-sdk/` | 公开边界：`./wire`（JSON-safe DTO / schema）、`./cells`（唯一 `CellValue` 操作层）、`./runtime`（Host / 驱动接口、manifest 校验、所有驱动共用的纯工具：错误分类、abort 竞速、有界关闭、标识符引用、事务效果、计划归一化、能力 / 行身份派生、编辑 DML 构造）、`./contract`（`runContractSuite`）、`./sql`（Host 与 Client 共用的唯一语句切分器）· `docs/DRIVER-PACK-GUIDE.md`（接入指南）· `examples/minimal-driver.ts`（最小示例） |
| `packages/database-kit/` | 传输无关的 MySQL / Oracle 兼容内核与 OceanBase 接入路由规则；由原生驱动和 JDBC 共同打包 |
| `packages/driver-mysql/` | MySQL DriverPack（`mysql2`）· [实现说明](./packages/driver-mysql/README.md) |
| `packages/driver-oceanbase/` | OceanBase DriverPack（OBServer / ODP，原生 MySQL 模式）· [实现说明](./packages/driver-oceanbase/README.md) |
| `packages/driver-postgres/` | PostgreSQL DriverPack（`pg` + `pg-cursor` 命名 portal）· [实现说明](./packages/driver-postgres/README.md) |
| `packages/driver-sqlite/` | SQLite DriverPack（`node:sqlite`，可杀死的 runner 子进程）· [实现说明](./packages/driver-sqlite/README.md) |
| `packages/driver-oracle/` | Oracle Thin DriverPack（`oracledb`）· [实现说明](./packages/driver-oracle/README.md) |
| `packages/driver-jdbc/` | JDBC DriverPack：`bridge/`（零依赖 Java 桥 `Bridge.java` + 提交的 `dc-jdbc-bridge.jar`）· `src/jvm.ts`（每驱动组一个 JVM）· `src/session.ts`（DriverSession）· `src/adapters.ts`（复用原生包知识）· `src/presets.ts`（数据库 / 兼容模式）· `src/jar-inspect.ts` · `src/java-detect.ts` · [内部说明](./docs/drivers/jdbc-bridge.md) · [设计记录](./docs/design/2026-12-27-jdbc-driver-integration.md) |
| `packages/data-center/src/shared/` | `api.ts`（RPC 唯一来源）· `types.ts` · `schemas/` · `features.ts`（13 个能力 id）· `error-codes.ts`（41 个错误码）· `preset-capabilities.ts`（11 组预设能力开关）· `tool-presentation.ts` |
| `packages/data-center/src/host/` | `kernel.ts` 内核 · `agent-tools.ts` 四个 `db_*` 工具 · `tools.ts` 工具入口 · `agent-tools-mount.ts`（`agent/created` 时按预设挂工具）· `preset/`（`registrar.ts` 按开关注册预设 · `capabilities.ts` 开关→行 · `persona.ts` DBA 人设 · `standard-template.ts` 生成的 Standard 模板）· `config.ts`（`CONFIG_RANGES`）· `jdbc-slot.ts` + `application/jdbc-drivers.ts`（JDBC 配置 / ticket / 快照 / 注册）· `application/`（query / connections / bindings / catalog / edit / explain / transactions / query-rules / capabilities / execution-guard）· `runtime/`（session-runtime · execution-supervisor · lease-table · result-sources · transactions · export-writer · task-center · generation-reaper）· `remote/`（生成控制器 + 审计）· `storage/`（四域 spec / repositories）· `features/` |
| `packages/data-center/src/client/` | `index.tsx`（shell：locale · remote mount · slots · `@` 源 · 工具卡 · sql fence）· `shell-bindings.ts` · `workbench/`（`Workbench.tsx` 只做组合；`ConnectionSidebar` · `Toolbar` · `SqlEditor` · `ResultPane` / `ResultGrid` · `ConnectionDetail` · `TableDataEditor` · `HistoryPanel` · `TasksPanel` · `settings/`（五个设置弹框 + JDBC 配置）· `AiPanel` · `mentions` · `DbToolCard` · `SqlFenceLayer` …）· `store/`（九个 feature store）· `i18n*.ts` |
| `packages/data-center/cordis.patch.yml` | profile 插入行：只有核心 bundle；预设由 Host 注册 |
| `scripts/` | `build.mjs` · `build-sdk.mjs` · `build-bridge.mjs`（JDBC 桥 jar，`--check` 校验源码未漂移）· `generate-api.mjs` · `gen-standard-preset.mjs`（从安装目录生成 Standard 模板）· `check-architecture.mjs` · `check-manifest.mjs` · `check-preset-drift.mjs` · `stage.mjs` |
| `test/` | 单元 / 运行时 / 合约测试、`drivers/`、`integration/`（env 门控真库矩阵）、`e2e/`（真实浏览器） |
| `docs/` | [完整文档](./docs/README.md)：用户指南 · 驱动与支持矩阵 · 架构 · 开发 · 设计记录（历史）· 验证记录（历史） |

## 📄 许可证

MIT，见 [LICENSE](./LICENSE)。

---

完整文档见 [docs/](./docs/README.md)；当前契约由 `npm run check:docs` 守护。
