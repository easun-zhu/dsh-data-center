> **历史文档（v1 / 0.2.0-m4）**：仅记录当时的架构、功能与验证，不是 v2 的规范或接口依据。现行矩阵见 [支持矩阵 v2](./数据库管理插件-支持矩阵-v2.md)；架构依据见 README.md 与 [架构改造方案](./dsh-data-center-架构改造方案.md)。文末"v2 状态对照"一节逐项标注各项在 v2 中的现状。

# 数据库管理插件 — DBeaver 常用功能对照（M3 退出标准之一）

> 总体设计 §14 把"DBeaver 常用功能对照过一遍"列为 M3 的退出标准。对照的是 DBeaver Community 的**日常高频功能**（连接、导航、SQL 编辑器、结果网格、数据编辑、事务、DBA 视图），不是它的全部功能表。状态：✅ 已有 · 🟡 部分（说明差在哪） · ⏳ 排在 M4 或之后 · ✗ 刻意不做（给理由）。"落点"一列指向源码或验证记录，便于核对。

## 1. 连接管理

| DBeaver | 本插件 | 状态 | 落点 / 差异 |
|---|---|---|---|
| 新建 / 编辑连接（主机、端口、库、用户、密码） | 同；表单校验只有一份规则（Host 与 Client 共用） | ✅ | `shared/connection-rules.ts`、`page/ConnectionPanel.tsx`（M0 UI 第三轮） |
| 测试连接 | 「测试」显示产品 · 版本 · 转义语义；凭据缺失指向密码框 | ✅ | M3 发现 14 |
| 连接 / 断开 / 删除 | 右键菜单 + 详情标签头部的连接 / 断开（M3 第十一轮按用户反馈移除底部按钮）；删除二次确认并清理不再被引用的凭据 | ✅ | M1 第一轮 |
| 驱动管理（几十种数据库、自动下载驱动） | 固定五种首发规格（MySQL / OB-MySQL / PostgreSQL / SQLite / Oracle），驱动打包在插件里 | ✗ | 范围由 D2 定死；DSH 插件不该在运行时下载 JDBC |
| SSH 隧道 / 代理 / 本地客户端 | 无 | ✗ | 运维通道属于 DSH 宿主或系统层；插件只拨数据库端口 |
| SSL 配置（每连接） | TLS 三档（禁用 / 不验证 / 验证），MySQL 与 PostgreSQL 生效 | 🟡 | Oracle 未配 wallet、SQLite 无 TLS（支持矩阵） |
| 连接类型（开发 / 测试 / 生产，带颜色） | 连接记录有「只读」开关 + 环境标签（≤ 30 字符）与五种语义色调；列表行色条 + 胶囊，工具栏 / AI 面板 / 工具卡 / 审批摘要行首都显示 | 🟡 M4 第五轮（2026-12-20）已落地：表单「环境」+ 色点单选，`db_inspect` 与 persona 可见，[M4 设计 §3.6](数据库管理插件-M4设计.md)（D27）；⏳ 浏览器实测中 |
| 导入 / 导出连接 | JSON（只有定义和凭据引用，没有密码）；导入逐条判定、同名覆盖 | ✅ | M1 第五轮 |
| 凭据存储 | 密码存 DSH 凭据存储，记录里只有引用；也可用环境变量 | ✅ | 设计 §11 |
| 最近连接 / 搜索 | 连接搜索框：名称 / 主机 / 端口 / 用户 / 库 / 环境，多词 AND，↑ / ↓ / Enter / Esc；没有「按最近使用排序」 | 🟡 M4 第五轮已落地（搜索），[M4 设计 §3.6](数据库管理插件-M4设计.md)；「按最近使用排序」是可选项（§3.14） |

## 2. 导航与对象浏览

| DBeaver | 本插件 | 状态 | 落点 / 差异 |
|---|---|---|---|
| 数据库 → schema → 表 / 视图 → 列 / 索引 / 键 的树 | 连接详情 tab：左侧库（Oracle 是 schema、SQLite 是 `main`），右侧表 / 视图 / 过程 / 会话，点表进详情（列 / 索引 / 外键 / DDL / 数据）；位置（库 / 分区 / 打开的表或过程 / 表分区 / 表过滤）按连接记在 store，切换编辑器标签后回到原位（M4 第十二轮） | ✅ | `page/ConnectionDetail.tsx`、`TableDetail.tsx`、`stores/detail-nav.ts` |
| 懒加载、手动刷新、断开清缓存 | 同 | ✅ | `stores/browse.ts` |
| 行数 / 大小估算 | MySQL / OB / PostgreSQL / Oracle 来自统计信息；SQLite 不估算 | ✅ | 适配器 `listTables` |
| 表结构：列 / 主键 / 索引 / 外键 / 注释 / 默认值 | 同；跨引擎多一条"行能否被稳定定位"的判定（`rowIdentity`） | ✅ | M1 第二轮、M3 第二轮 |
| DDL 查看 / 复制 | MySQL `SHOW CREATE`、PostgreSQL 拼装、SQLite `sqlite_master.sql`、Oracle `DBMS_METADATA` | ✅ | 各适配器 `getDdl` |
| 存储过程 / 函数 / 源码 | 「过程」分区列出（类型 / 返回 / 注释），点开看源码；SQLite 没有 | ✅ | M3 第四轮 |
| 全局对象搜索（按名字找表） | 连接搜索框 ≥ 2 字符时对工作连接搜对象（表 / 视图 / 过程 / 函数，按库分组，≤ 200），点表开详情、Alt / ⌘ 点落数据分区，命中进补全；Host 下推 `LIKE`（PostgreSQL 限当前库） | 🟡 M4 第六轮（2026-12-20）已落地，五个 Docker 库的集成测试在线通过，[M4 设计 §3.7](数据库管理插件-M4设计.md)（D28）；⏳ 浏览器实测中 |
| ER 图 | 无 | ⏳ | M4 之后 |
| 对象计数、依赖视图 | 无 | ✗ | 首发不做 |

## 3. SQL 编辑器

| DBeaver | 本插件 | 状态 | 落点 / 差异 |
|---|---|---|---|
| 多标签编辑器 | 同；标签可关，标签上显示事务状态 | ✅ | `stores/editor.ts`、`EditorTabs.tsx` |
| 自动补全（表 / 列名） | CodeMirror 6；表 / 列名来自浏览缓存，方言随连接 | ✅ | M1 第四轮 |
| 执行当前语句 / 执行脚本 | ✅ M4 第一轮（D23）：`Ctrl+Enter`（Web 运行时 `Alt+Enter`）执行选中的或光标所在的语句，编辑器高亮当前语句；工具栏「▶ 执行全部」跑整个标签，逐条执行、每条一个结果。DBeaver 的 Ctrl+\ 执行脚本对应「执行全部」。快捷键仍只在 CodeMirror 里（不进 DSH 快捷键参考，用户决定） | ✅ | [M4 验证记录 第一轮](数据库管理插件-M4验证记录.md)、[M4 设计 §3.3](数据库管理插件-M4设计.md) |
| 执行计划 | 工具栏 EXPLAIN / EXPLAIN ANALYZE → 「计划」tab（精简树 + 原文）；AI 侧 `db_explain`；M4 第一轮起取光标所在的语句 | ✅ | M3 第五轮、M4 第一轮 |
| 格式化 SQL | 无 | 🟡 | M4 第四轮（2026-12-20）已落地：工具栏「Aa 格式化」（选区，否则整个标签；关键字大小写 / 缩进在设置里），`sql-formatter` 超预算后改为自研 token 打印器，保真不变量用语料钉死，[M4 设计 §3.5](数据库管理插件-M4设计.md)（R4），⏳ 浏览器实测中 |
| 模板 / 变量 / 书签 | 无 | ⏳ | M4 之后 |
| 生成 SQL（对表生成 SELECT / INSERT） | 「查看数据」；INSERT 由导出器生成 | 🟡 | M4 第四轮已落地：表详情头部「生成 SQL ▾」（SELECT / INSERT / UPDATE / DELETE，按引擎引用标识符，进新标签不执行），[M4 设计 §3.5](数据库管理插件-M4设计.md)（R4，D31）；表列表行的右键入口留到之后 |
| 从聊天 / 外部把 SQL 放进编辑器 | ```sql 围栏「在工作台打开」 | ✅ | M2 第二轮 |
| 取消正在运行的查询 | 「停止」 | ✅ | 各适配器 cancel |

## 4. 结果网格

| DBeaver | 本插件 | 状态 | 落点 / 差异 |
|---|---|---|---|
| 结果 tab、可关闭、虚拟滚动 | 同；结果仓首批取「每次取回」（默认 200），单结果预算 10 万行 / 64 MB（设置页可调）+ 截断标记 | ✅ | M0、`stores/results.ts`；预算与每次取回 M4 第十四轮 |
| 结果集 Fetch size / Fetch next / Fetch all | 「下一页」追加一批、滚到底自动追加、「查看全部」循环追加到游标结束或预算（进度 + 停止）；游标随运行连接留在 Host（闲置 5 分钟归还）；**没有上一页**（用户决定）；PG / Oracle / SQLite 真游标，MySQL 按偏移重查并提示顺序不保证 | 🟡 M4 第十四轮（2026-12-21）已落地，总体设计 D37；⏳ 浏览器实测中 | `domain/result-sources.ts`、`stores/results.ts` 的 `fetchNext / fetchAll`、`DataGrid` 页脚 |
| 消息 / 统计面板 | 「消息」视图：逐条语句的状态 / 耗时 / 影响行数 / 错误 | ✅ | `views/Messages.tsx` |
| 执行历史（最近运行的 SQL） | 结果区「历史」面板：手动运行的 SQL（本机存 500 条、SQL 截到 64 KB），按连接过滤、100 条一页；放到新标签 / 重新运行 / 复制 / 删除 / 清空；默认开、设置里可关；AI 运行不记 | 🟡 M4 第六轮（2026-12-20）已落地，[M4 设计 §3.8](数据库管理插件-M4设计.md)（D29）；⏳ 浏览器实测中 |
| 导出（CSV / JSON / HTML / Markdown / INSERT / XML / XLSX） | CSV（带 BOM）/ JSON / Markdown / INSERT（按引擎引用）/ HTML / XML / XLSX（自写 OOXML + `fflate`）；「当前视图 / 全部」两种范围；**流式导出** CSV / JSON / INSERT（Host 重新执行该结果集的语句、从游标按批写文件、base64 分块、浏览器拼 Blob，不受单结果预算限制，可取消） | 🟡 M3 第五轮 + M4 第三、八轮（2026-12-20）已落地：HTML 用系统颜色跟随阅读器明暗，XML 单元格带 `type`，XLSX 经 Excel 实测打开无修复提示，[M4 设计 §3.10](数据库管理插件-M4设计.md)（D30）；流式导出 M4 第十四轮（D37）；⏳ 浏览器实测中 |
| 网格内排序 / 过滤 / 分组面板 / 计算面板 | 无 | 🟡 | M4 第三轮（2026-12-20）已落地：列头三态排序 + Shift 追加、列头 / 行右键、过滤条与 14 个运算符、列的显示 / 隐藏、列宽拖动——只作用于已取回的有界结果（D25，[M4 设计 §3.4](数据库管理插件-M4设计.md)），⏳ 浏览器实测中；分组统计面板是可选项（§3.14） |
| 单元格查看器（大文本 / 二进制 / JSON） | 值查看器：文本（换行开关、行号）/ JSON（折叠树、复制路径）/ 十六进制（三栏）/ 图片（PNG / JPEG / GIF / WebP / BMP + 尺寸），复制值 / JSON 字符串 / 十六进制；双击、Enter、右键「查看值…」 | 🟡 M4 第七轮（2026-12-20）已落地，[M4 设计 §3.9](数据库管理插件-M4设计.md)（D26）；⏳ 浏览器实测中 |
| 复制行 / 列 | 浏览器原生选择复制 | 🟡 | M4 第三轮已落地：列右键复制为 TSV / CSV / JSON，行右键 TSV / CSV / JSON / INSERT / Markdown（跟随当前视图），⏳ 浏览器实测中 |
| 只用键盘操作（Tab / 方向键 / Enter / Esc） | 标签页 `tablist`、连接与库列表 `listbox`、结果网格 `grid`（焦点格漫游、Ctrl+C、Enter 查看值）、弹框焦点陷阱与还原、表单标签关联、图标按钮可访问名、状态栏 live region、焦点环 | 🟡 M4 第九轮（2026-12-20）已落地，17 条组件测试；键盘走通五条流程的走查待用户实测，[M4 设计 §3.11](数据库管理插件-M4设计.md)（D34） |

## 5. 数据编辑与事务

| DBeaver | 本插件 | 状态 | 落点 / 差异 |
|---|---|---|---|
| 网格双击编辑、插入、删除、保存 | 「数据」分区：双击改格子、标记删除、插入行 → 预览 → 应用（一个事务） | ✅ | M3 第二轮（D17） |
| 编辑前的 SQL 预览 | 「预览更改」逐条列出参数化语句 | ✅ | D17 |
| 无主键表的处理 | 主键优先；否则要确认一个全列非空的唯一键；都没有只读 | ✅ | D17（比 DBeaver 的默认更严） |
| 过滤 / 排序后再编辑 | 只编辑加载到的前 200 行 | 🟡 | M3 发现 10；M4 第三轮给编辑网格加了只影响显示的快速过滤框（隐藏的行仍在编辑集里），服务端分页 / 排序后再编辑仍在 M4 之后 |
| 事务模式（自动提交 / 手动提交、提交 / 回滚） | 工具栏「自动提交 / 提交 / 回滚」按标签生效；关闭标签先问提交还是回滚；空闲超时回滚 | ✅ | M3 第四轮（D12） |
| 二进制 / LOB 编辑器 | 编辑网格的多行值编辑器：文本 / JSON / 十六进制三种模式，与内联输入同一条写回路径；右键或 Shift+Enter 打开 | 🟡 M4 第七轮（2026-12-20）已落地，[M4 设计 §3.9](数据库管理插件-M4设计.md)（D26）；⏳ 浏览器实测中 |
| 从剪贴板粘贴多行 | 无 | ⏳ | M4 之后 |

## 6. DBA 视图与维护

| DBeaver | 本插件 | 状态 | 落点 / 差异 |
|---|---|---|---|
| 会话列表 / 结束会话 | 「会话」分区 + 「结束会话」（确认框，自己的会话置灰） | ✅ | M3 第四轮；Oracle 需 `SELECT_CATALOG_ROLE` / `ALTER SYSTEM` |
| 执行计划 / 实际计划 | 同 | ✅ | M3 第五轮 |
| 变量 / 状态 / 用户权限管理（MySQL）、角色 / 表空间（PG） | 无 | ✗ | 首发不做；AI 可以用 `db_read` 查 `SHOW` 类语句拿到一部分 |
| 维护任务（重建索引 / 清理 / 分析） | 没有 UI；手动 SQL 或 AI 走 `db_execute` 的 `maintain` 开关 | 🟡 | 设计 §9 |
| 任务调度 | 无 | ✗ | DSH 的定时任务可承担 |
| 数据传输（连接之间复制表） | 无 | ✗ | 首发不做 |

## 7. 本插件有而 DBeaver 没有的

| 能力 | 落点 |
|---|---|
| 右侧嵌入 DSH 会话，AI 用 `db_inspect / db_read / db_explain / db_execute` 在同一连接上工作，写操作经 Prepare → 一行审批卡 → 复核清单 → 执行 | M2 |
| 一个会话一个主连接 + `@` 选只读对比连接（跨环境分析） | M3 第三轮（D21） |
| AI 危险操作多开关（只约束 AI，实时策略存 storage） | 设计 §9 |
| 手动与 AI 共用唯一的执行路径，有界结果仓，"没有第二条路"由回归测试守护 | M0 |
| 编辑器 → AI：把运行范围内的 SQL（或计划的精简树）作为引用放进工作连接的会话草稿，用户自己写问题再发 | 🟡 M4 第四轮已落地（2026-12-20）：工具栏「⤴ 发给 AI」、计划 tab「⤴ 让 AI 分析」，经 `insertQuote` 进绑定对话草稿、不自动发送，[M4 设计 §3.5](数据库管理插件-M4设计.md)（D32）；⏳ 浏览器实测中 |

## 8. 结论

DBeaver 的高频路径——连接、对象树、DDL、编辑器（含执行当前语句、格式化）、结果（排序 / 过滤 / 值查看器 / 导出七种格式 / 执行历史）、数据编辑（含多行值编辑）、事务模式、会话、计划、对象搜索、环境标签、键盘操作——在本插件里都有落点（M4 第一至十轮，2026-12-20；浏览器半边的逐项实测与截图评审见 [M4 验证记录](数据库管理插件-M4验证记录.md)）；剩下的 ⏳ 是 **ER 图、模板 / 变量 / 书签、剪贴板粘贴多行、分组统计面板、按最近使用排序**，排在其后或按需。刻意不做的是驱动管理、隧道 / 代理、维护任务 UI、数据传输——它们要么是宿主或运维层的职责，要么超出首发的"工作台 + AI"定位。

## 9. v2 状态对照（2026-12-22，分支 `refactor/v2-architecture`）

 上面第 1–8 节记录的是 v1（`0.2.0-m4`）。v2 是破坏性重写，Client 按 v2 DTO 重建；本节逐项标注各项在 v2 中的现状：✅ 已恢复 · 🟡 部分 / 进行中 · ❌ 尚未恢复（排在后续阶段）。依据是 `packages/data-center/src/client/workbench/` 与 Host 的现行代码，能力矩阵见 [支持矩阵 v2](数据库管理插件-支持矩阵-v2.md)。

| 功能（对应上文节号） | v2 状态 | 说明 |
|---|---|---|
| 新建 / 编辑连接（表单） | ✅ | 表单完全由 manifest `fields/secretSlots` 渲染（`ManifestForm.tsx`），含只读开关、环境标签与颜色 |
| 测试连接 | ✅ | `testConnection` 显示产品 / 版本 / 只读强制来源（`server` / `policy-only`） |
| 连接 / 断开 / 删除 | ✅ | 显式连接保留一条 `pinned-browse` 会话（`browse.idleMs` 15 min、`browse.maxPinned` 4）；断开是连接级取消，不删记录 |
| 驱动管理 | ✗（不变） | 四个第一方 DriverPack 独立 bundle，不下载驱动 |
| SSH 隧道 / 代理 | ✗（不变） | 宿主或系统层职责 |
| SSL 配置 | 🟡 | MySQL / OceanBase-MySQL / PostgreSQL / Oracle 三档（`disabled/prefer/require`）；SQLite 无 |
| 连接类型（环境标签 + 颜色） | ✅ | `environment` + `color` 字段；列表 / 工具栏 / AI 面板 / 工具卡 / 审批摘要行都显示 `EnvTag` |
| 导入 / 导出连接 | ✅ | v2 格式（version 2）；`importConnections(file, { overwrite })` 返回 `{ imported, skipped }`，`skipped` 带 `driver-missing / product-missing / invalid / duplicate-name` 原因；导入预览对话框 `ConnectionImportDialog.tsx` |
| 凭据存储 | ✅ | 只经 `CredentialStorePort` 进 DSH record，键由稳定连接 id + slot 派生；显式 env 引用 |
| 最近连接 / 搜索 | 🟡 | 连接搜索框（名称 / 环境 / 产品 / 地址 / id，多词 AND，↑ ↓ Home End）；仍无「按最近使用排序」 |
| 对象树（库 → 表 → 列 / 索引 / 外键 / DDL / 数据 / 过程 / 会话） | ✅ | `ConnectionDetail.tsx`；目标 `namespace` 现在同时作用于**运行连接**（MySQL 以该库打开、PG `SET search_path`、Oracle `CURRENT_SCHEMA`） |
| 懒加载 / 刷新 / 失效 | ✅ | `catalogStore` 按 `generation|catalogEpoch|kind|key` 缓存并合并并发请求；DDL / 事务提交后 epoch 失效 |
| 行数估算 / 注释 | ✅ | `ObjectInfo.comment / rowsEstimate` 随 `listObjects` 返回：MySQL / PG / Oracle 提供（统计估算，非精确计数），SQLite 不提供；对象列表显示「≈行数」与注释列；无字节大小列 |
| 表结构 / 行身份 | ✅ | `describeObject` 返回 `rowIdentity` / `rowIdentityCandidates`；Client 不再猜可编辑键 |
| DDL 查看 / 复制 | ✅ | `catalog.ddl` 能力门禁 |
| 存储过程 / 函数 / 源码 | 🟡 | MySQL / PG / Oracle 可用（`catalog.routines`）；SQLite 未声明 |
| 全局对象搜索 | ✅ | `ObjectSearchBox.tsx`（Host 下推 `searchObjects`，命中进补全；Alt/⌘ 点落数据分区） |
| ER 图 | ❌ | 后续阶段 |
| 对象计数 / 依赖视图 | ❌（不做） | |
| 多标签编辑器 | ✅ | `EditorArea.tsx`；SQL 标签与连接详情标签都持久化（workspace 域） |
| 自动补全 | ✅ | CodeMirror 6；方言按 `editorLanguageId` 精确注册表选择，表 / 列名来自 `catalogStore` |
| 执行当前语句 / 全部 | ✅ | 切分器与 Host 共用 `shared/sql-boundaries.ts`（括号深度、Oracle 匿名块 / `q'[…]'`、`CREATE <例程>` 体的 `BEGIN…END`、未闭合 fail-closed） |
| 执行计划 | ✅ | 工具栏 EXPLAIN / EXPLAIN ANALYZE → `PlanTreeTable.tsx`（归一化树 + 原文）；AI `db_explain` 同源 |
| 格式化 SQL | ✅ | 完整版 `client/workbench/sql.ts` `formatSqlText`（80 列折行、子句换行、列表逐项、括号组、CASE、注释、Oracle `/`；关键字大小写 / 缩进 / 行宽可配）；含注释括号不 inline、不配平括号原样返回、前缀/数字字面量保真、token 序列等价且幂等 |
| 模板 / 变量 / 书签 | ❌ | 后续阶段 |
| 生成 SQL（SELECT / INSERT / UPDATE / DELETE） | ✅ | `ConnectionDetail.tsx` 的「生成 SQL…」下拉按 `describeObject` 的列与行标识生成四种骨架（`sql-generate.ts`：跳过生成列/标识列、中性占位符、方言引用标识符）；「查看数据」仍生成 `SELECT * FROM …`；只打开新 SQL 标签不自动执行 |
| ```sql 围栏「在工作台打开」 | ✅ | `SqlFenceLayer.tsx` |
| 取消正在运行的查询 | ✅ | `cancelRun`；`query.cancel` 能力（SQLite 为 `destroy-session`） |
| 结果 tab / 虚拟滚动 / 预算 | ✅ | `ResultGrid.tsx` 按可视窗口渲染；预算是用户偏好（`fetchSize/maxRows/maxMb`），Host 按硬上限 clamp |
| Fetch next / Fetch all | 🟡 | 「继续获取」/「查看全部」受 `result.continue` 能力与预算约束；仍没有「上一页」 |
| 消息 / 统计面板 | ✅ | 逐语句状态 / 耗时 / 影响行数 / 错误 / 租约处置 |
| 执行历史 | ✅ | `HistoryPanel.tsx` + `listHistory / deleteHistory / clearHistory`（阶段 2 新增单条删除） |
| 导出（本地 7 格式） | ✅ | `exporters.ts`：CSV（BOM + CRLF）/ JSON / Markdown / INSERT / HTML / XML / XLSX；当前视图或全部已取回行 |
| 导出（Host 流式任务） | ✅ | `csv`（BOM + CRLF）/ `jsonl` / `json` / `insert`（`host/runtime/export-writer.ts`），结果区四格式下拉 + `insert` 表名、每批行数（1–1000，默认 100）输入；产物可在任务面板重新下载 |
| 网格排序 / 过滤 / 列显示隐藏 / 拖宽 | ✅ | 本地视图（不重新查询），按 `resultId` 缓存 |
| 分组统计面板 | ❌ | 可选项 |
| 单元格查看器 | ✅ | `ValueViewer.tsx`：文本（换行 / 行号）/ JSON 树 + 路径复制 / 十六进制 / 图片 |
| 复制行 / 列 | ✅ | 列 `tsv/csv/json`；行 `tsv/csv/json/insert/markdown` |
| 键盘操作 | 🟡 | 列表 roving、网格方向键 / Home / End、Esc 关闭、标签页方向键；浏览器端五条流程走查待用户实测 |
| 网格编辑 / 插入 / 删除 / 保存 | ✅ | `TableDataEditor.tsx`（前 200 行）→ `previewEditBatch` → `applyEdit` 同一 Host 事务；**乐观并发**：`expected` 原行值进 WHERE，零影响行 → `database/edit-conflict` 回滚 |
| 编辑前 SQL 预览 | ✅ | 预览绑定 sql + params 的 digest；apply 时重核行身份与 generation |
| 无主键表 | ✅ | 须显式确认一个唯一键（`row-key-required`），Host 在预览与 apply 前各核一次 |
| 过滤 / 排序后再编辑 | 🟡 | 仍只编辑加载到的前 200 行 |
| 事务模式 | ✅ | Host 持有（`TransactionManager`，FIFO 互斥，busy → `tx-busy`）；阶段 2 新增 `watchTransactions(afterSeq)` 事件流 |
| 二进制 / LOB 多行编辑器 | ✅ | 长值编辑器（多行文本 / 完整 JSON） |
| 剪贴板粘贴多行 | ❌ | 后续阶段 |
| 会话列表 / 结束 | ✅ | `session.list` / `session.kill` 门禁；拒绝结束当前工作台会话 |
| 变量 / 状态 / 用户权限管理 | ✗（不做） | |
| 维护任务 | 🟡（不变） | 手动 SQL 或 AI `db_execute` 的 `maintain` 开关 |
| 任务调度 | ✗（不做） | |
| 数据传输 | ✗（不做） | |
| AI 四工具 + 一行审批 | ✅ | `db_inspect`（阶段 2 新增 `kind: objects\|routines\|sessions`）/ `db_read`（`maxRows` 1–500，默认 200；单元格 2048 字裁剪）/ `db_explain` / `db_execute`；四工具各自 `required` 与参数白名单；审批 manifest 只消费一次 |
| 主连接 + 只读对比连接 | ✅ | `SessionBinding`（`primary` / `comparison`）；模型不能用参数覆盖 Host 绑定的 namespace |
| AI 危险操作多开关 | ✅ | `aiPolicy / updateAiPolicy`（审计 `policy.update`） |
| 唯一执行路径 | ✅ | 只有 `ExecutionSupervisor` 能启动 `DriverSession.execute`；导出任务也走 supervisor stream run |
| 编辑器 → AI | ✅ | 工具栏「⤴ 发给 AI」经 `insertQuote` 进绑定对话草稿，不自动发送 |
| 界面语言（i18n） | ✅ | 默认跟随 DSH 当前语言：中文客户端用中文（zh 字典带全部源句 key，不会被 zh→en 回退链落到英文）；设置页「工作台偏好 → 界面语言」提供 中文 / English 下拉（写 DSH `setLocale`，`useUiLocaleRevision` 触发重渲染）。客户端全量走 `t()`（约 930 处），中文源句作 key、762 条英文词条（`i18n-text-a.ts / i18n-text-b.ts`）；`registerLocale` 走 `scope.effect` 归 disposer；params 插值；模块级文案均为渲染期取值。Host 错误信息仍为英文（原样透传） |
