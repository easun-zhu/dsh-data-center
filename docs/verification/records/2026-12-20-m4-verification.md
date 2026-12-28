> **历史记录** · 原文件 `docs/数据库管理插件-M4验证记录.md`（数据库管理插件 — M4 验证记录）· 首次提交 2026-12-20 · 状态：验证记录（已完成）
> 本文冻结，不再更新；当前契约见 [发布验证流程](../release-verification.md)。索引：[设计记录](../../design/README.md) · [验证记录](../README.md)。

> **历史文档（v1 / 0.2.0-m4）**：仅记录当时的架构、功能与验证，不是 v2 的规范或接口依据。v2 以 README.md 与 [架构改造方案](./dsh-data-center-架构改造方案.md) 为准。

# 数据库管理插件 — M4 验证记录

对应 [M4 设计](数据库管理插件-M4设计.md)（打磨）与 [总体设计 v0.5 §14 M4](数据库管理插件-总体设计.md)。本记录按轮次追加；每轮写明用户诉求、落点、验证证据与发现。前置 [M3 记录](数据库管理插件-M3验证记录.md)。

## 状态

| 项 | 状态 |
|---|---|
| **第一轮（2026-12-20）执行当前语句 / 执行全部（D23，用户指定）**：`Ctrl+Enter` 执行选中的 SQL，没有选区就执行光标所在那条；工具栏两个按钮「▶ 执行当前」「▶ 执行全部」都在。切分器只有一份（`shared/sql-split.ts`，快照守护）；编辑器里高亮当前语句；EXPLAIN / ANALYZE 也取当前语句 | ✅ 代码完成：typecheck、测试 **296/296**（新增 14 条：切分器快照与一致性 4、运行范围 6、当前语句高亮 4），build / stage / check 全绿；已 stage，Host 半边已重载（诊断 17:21:11；17:41:01 再次重载，带上下面的发现 12）。⏳ **浏览器半边待用户刷新页面验证**（下面的待办）——**Host 重新装载后，已打开的页面要刷新一次才会拿到新的 client 包** |
| 快捷键接 DSH 的 `ctx.shortcuts`（D22 原文） | ⏸ 按用户决定**暂缓**：「先搞一个简单的，就 Ctrl+Enter，其他的先不搞」。本轮只保留 CodeMirror 里的 `Ctrl/Cmd+Enter`（Web 运行时 `Alt+Enter`），不进 DSH 的快捷键参考、不能改键；D22 已改写，接入服务与命令表列为之后的事 |
| **第二轮（2026-12-20）主题、字体与样式（D24，含尖刺 C）**：一份 `dc-` 样式表随 client 包注入；全部颜色 / 字号 / 圆角 / 发丝线 / 浮层走 DSH token 与字体角色；字号跟随 DSH 的三档设置（界面 = 次级正文、SQL 与数据 = 终端字号，`Ctrl + / −` 一起变）；按钮 / 标签页有 hover，输入框有焦点态，弹框按 DSH 浮层规范；`check-manifest` 新增样式 lint | ✅ 代码完成：typecheck、测试 **302/302**（+6：样式规则 3、样式表生命周期 2、动态行高 1），build / stage / check 全绿；已 stage，Host 半边已重载（诊断 18:16:58）。⏳ **浏览器半边待用户刷新页面验证**（下面第二轮的待办），尤其 `Ctrl + / −` 的实测（尖刺 C 的现场半边）与明暗两套的截图 |
| **第三轮（2026-12-20）结果网格：排序 / 过滤 / 列 / 复制为（D25）**：点列头升 → 降 → 不排序，Shift 追加；列头 / 行右键（排序、按此列过滤、列宽自适应、隐藏此列、列…、复制列 / 行为 TSV / CSV / JSON / INSERT / Markdown）；过滤条（芯片、显示 N / M 行、清除全部）；列的显示 / 隐藏；列宽拖动与双击自适应；截断提示；导出「当前视图 / 全部」；编辑网格快速过滤 | ✅ 代码完成：typecheck、测试 **310/310**（+8：网格视图 7、结果仓 1），build / stage / check 全绿；已 stage，Host 半边已重载（诊断 19:46:53）。⏳ **浏览器半边待用户刷新页面验证**（下面第三轮的待办） |
| **第四轮（2026-12-20）格式化 / 生成 SQL / 发给 AI（D31、D32，含尖刺 B）**：尖刺 B 实测 `sql-formatter` 单入口 287 KB（超 180 KB 预算）→ 按设计的回退自研 token 打印器；工具栏「Aa 格式化」（选区，否则整个标签；一个撤销步；关键字大小写 / 缩进存 `preferences.format`，设置页「工作台偏好」）；表详情「生成 SQL ▾」（SELECT / INSERT / UPDATE / DELETE 骨架进新 SQL 标签，不执行）；工具栏「⤴ 发给 AI」与计划 tab「⤴ 让 AI 分析」（`insertQuote` 进绑定对话的草稿，不发送） | ✅ 代码完成：typecheck、测试 **321/321**（+11：格式化保真不变量 4、生成器 4、发给 AI 3），build / stage / check 全绿；已 stage，Host 半边已重载（诊断 20:10:17）。⏳ **浏览器半边待用户刷新页面验证**（下面第四轮的待办） |
| **第五轮（2026-12-20，用户要求「剩下的都一起完成」）环境标签 / 颜色 / 连接搜索（D27）**：连接记录加 `environment`（≤ 30 字符）与 `color`（五种语义色调）；表单「环境」文本框 + 五个色点；列表行 3 px 色条 + 胶囊，工具栏下拉 `· prod` + 下拉右侧胶囊，AI 面板标题、工具卡头部、**审批摘要行首**（`prod · orders · 1 条写语句`）、`db_inspect` 连接视图与 serverInfo 文案、persona 一句"生产目标更要谨慎"；连接搜索框（名称 / 主机 / 端口 / 用户 / 库 / 环境，多词 AND，↑ / ↓ / Enter / Esc） | ✅ 代码完成：测试 +8（规则 1、导出 1、注册表 1、审批摘要 1、agent 1、工具卡模型 1、搜索 1），build / stage / check 全绿；⏳ **浏览器半边待用户刷新页面验证**（下面第五轮的待办） |
| **第九轮（可访问性基线，D34）**：`tablist / tab / tabpanel`（编辑器标签、结果标签、库详情与表详情分区，漫游 tabindex，← / → / Home / End，Delete 关标签，关闭按钮 `tabIndex=-1` + 可访问名）；连接列表 `listbox / option`（↑ / ↓ / Home / End 环绕、Enter = 选中并连接、空格只选中、Menu / Shift+F10 开右键菜单、行可访问名「名称 · 地址 · 状态」）；库列表 listbox；结果网格 `grid`（`aria-rowcount / colcount / rowindex`、焦点格漫游、PageUp / PageDown、Home / End、Ctrl+Home / End、Enter 查看值、Ctrl+C 复制）；弹框层移植 DSH `useModalLayer`（顶层 Escape、Tab 环绕、输入法合成期间不响应、焦点落到 `data-dc-modal-autofocus`、关闭后还原焦点且无环）；表单 `<label for>` + `aria-describedby` + `role="alert"`；图标按钮 `aria-label`；状态栏 `role="status"`；`:focus-visible` 焦点环（密集处 1 px，CodeMirror 容器环）；`check-manifest` 按钮可访问名规则 | ✅ 代码完成：首批组件测试（vitest + jsdom）**17 条**（Modal 8、TabList 4、ConnectionList 5）+ 纯函数 4（漫游算术、`gridFocusStep`）+ lint 规则 1；typecheck / build / check 全绿。⏳ **键盘走通五条流程的逐步走查待用户实测**（下面第九轮的待办） |
| **第六轮（对象搜索 D28 + 执行历史 D29，候选）**：Host `searchObjects` 四适配器下推 `LIKE`（PostgreSQL 限当前库），Remote / 描述符 / 假实现；`history` 表（键 `<at 13>-<seq 4>`、500 条环、64 KB 截断）、只记 `runManual`、开关 `preferences.history.enabled` 默认开；Client：连接搜索框 ≥ 2 字符对工作连接搜对象（300 ms 防抖、按库分组、200 条、「还有更多」、点表开详情、Alt / ⌘ 落数据分区、命中进补全），结果区「历史」面板（按连接过滤、100 条一页、「更多」、放到新标签 / 重新运行 / 复制 / 删除、清空），设置页开关 + 清空 | ✅ 代码完成：测试 +28（Host 22：history 11、browse 3、storage 1、适配器 6、描述符 1；Client 6：搜索 / 历史仓 / 详情请求 / 面板纯函数），五个 Docker 库全部在线通过；build / stage / check 全绿。⏳ **浏览器半边待用户刷新页面验证**（下面第六轮的待办） |
| **第七轮（值查看器 + 多行值编辑，D26，候选）**：`ValueViewer`（文本 / JSON / 十六进制 / 图片四模式自动判别，可切换；复制值 / JSON 字符串 / 十六进制；JSON 树可折叠 + 复制路径；hex 三栏；图片魔数 + 尺寸）；结果网格恒只读（双击 / Enter / 右键「查看值…」）；编辑网格右键 / Shift+Enter 打开多行编辑器，文本模式复用内联输入的 `parseCellInput`，JSON 模式校验合法文档，hex 模式校验字节，保存走同一条 `setCell` | ✅ 代码完成：测试 +7（模式判别、UTF-8 往返、五种图片魔数与尺寸、hex dump、JSON 树路径与上限、大文本截断、编辑解析与内联输入等价）；build / stage / check 全绿。⏳ **浏览器半边待用户刷新页面验证**（下面第七轮的待办） |
| **第八轮（导出补齐 D30，候选 + XLSX）**：HTML（独立文件、系统颜色、表头带类型、首行连接 · 语句 · 时间）、XML（单元格带 `type`，数值 / 布尔不加引号，`<cell null="true"/>`）、XLSX（自写最小 OOXML + `fflate` 的 `zipSync`，内联字符串 / 数字 / 布尔，NULL 省略）；`ExportFile` 文本 / 二进制联合，`downloadFile` 用 `exportFilePart`；导出菜单多出三项；HTML 文案带上连接与语句 | ✅ 代码完成：测试 +15（HTML 4、XML 4、XLSX 6、信封 1），Excel COM 实测打开无修复提示；`check-boundaries` 给 `client/exporters` 放行 `fflate`；bundle 实测 +15.4 KB min（fflate 9.4 + 三个导出器 5.9） |
| **第十轮（性能预算与工程收尾，D33）**：`performance.mark`（`apply` 首尾、页面首次挂载）→ `perfSummary()` 写一次 diagnostics（`kind: perf`）；表列表 > 300 行改走 `VirtualTable` + 快速过滤框；`check-manifest` 体积硬检查（client.js ≤ 900 KB 预警 850、index.js ≤ 3.2 MB、tools.js ≤ 40 KB、sqlite-runner ≤ 4 KB）；SQLite `:memory:` 连接「停止」后结果区提示内存库数据已丢失；版本 `0.2.0-m4` | ✅ 代码完成：测试 +2（探针、表过滤）；`npm run verify` 全绿：**384 + 17 = 401**；`client.js` **786,773 B**（含第十一轮评审修复）、`index.js` 2.9 MB、`tools.js` 30.0 KB、`sqlite-runner.js` 2.7 KB；已 stage（第十一轮修复后哈希 `55CA45B5…`，`client.js` 786,773 B），Host 半边最后重载（诊断 23:25:41）。⏳ 性能预算的 DevTools 现场读数待用户实测 |
| **第十一轮（UX 评审与收口，D35）** | 🟡 **源码层面的评审已完成并修掉全部 P0 与 17 条 P1**（2026-12-20 晚，评审子代理读源码与文案，见下面「第十一轮」）：键盘可达的两处阻断（结果区按钮只挂 `onMouseDown`、编辑网格与表 / 过程行无法用键盘打开）、控件高度参差、静默无动作、历史重跑落在别的连接、复制假成功、无可访问名的控件、状态栏跟错 tab……都已关闭；依赖截图的整页评审（对齐 / 对比度 / 光学 / 溢出，明暗 × 1280 / 1920）**未检视**——computer-use 的窗口授权在本次会话里超时未获批准，等用户截图或授权 |
| **第十二轮（2026-12-20 深夜，用户指定「先修一下」）评审 P1-2：详情导航状态进 store**：库 / 列表分区 / 打开的表或过程 / 表详情分区 / 表列表过滤框，全部改为 `stores/detail-nav.ts` 里按 connectionId 键的 store 状态（`pickDatabase / setSection / openTable / openRoutine / closeTarget / setTableSection / setTableFilter / showObject / forget`，不变量在 store 里：换库关掉打开的详情并带走过滤、表 / 过程的「←」落在它来的列表、列表里点开的表从默认分区起、命中落在它指的位置、只有删连接才丢），`ConnectionDetail` / `TableDetail` / `TablesView` 只读写它；对象搜索命中直接 `showObject`，第六轮的 `detailRequests` 中继与 `initialSection` 删除；删除连接时 `forget`。不持久化（刷新页面从顶开始，同浏览缓存） | ✅ 代码完成：测试 **389 + 20 = 409**（+6 store 不变量、+3 jsdom 重挂回归、−1 旧中继用例），`npm run verify` 全绿，`client.js` **787,301 B**（+528 B）；已 stage（哈希 `2D1231C1…`），Host 半边已重载（诊断 23:52:02）。⏳ **浏览器半边待用户刷新页面验证**（下面第十二轮的待办） |
| **第十四轮（2026-12-21，用户提问「千万行的表会不会自动拼分页」）止读 + 续取 + 流式导出（D37）**：查出 MySQL / PostgreSQL / SQLite 的适配器没有真正止读——`ExecuteOptions.maxRows` 被忽略，整个结果集先进 Host 内存再截断（只有 Oracle 做到），与总体设计 §8「驱动边读边记账」不符。本轮：① 四个引擎服务器端止读；② 结果续取——首批「每次取回」200 行、单结果预算 10 万行 / 64 MB（设置页「结果集」节，`preferences.results`）、切了的结果保留游标（`ResultSources` 保管运行连接，闲置 5 分钟归还）、「下一页」追加 / 滚到底自动追加 / 「查看全部」循环追加，**没有上一页**（用户决定），不做本地磁盘缓存（追加模型下浏览器放不下千万行，用户同意）；③ 流式导出 CSV / JSON / INSERT（Host 经 runner `stream` 重新执行语句、按批写、base64 分块、浏览器拼 Blob），不受预算限制 | ✅ 代码完成：`npm run verify` 全绿 **437（430 过 + 7 skip）+ 组件 26**（含用户实测后的 81–85：按钮改名、「翻页会重查」、「下一页」少传参数的修复），本机 MySQL 8 / PG 14 / PG 17 / Oracle 真实实例跑过止读与游标续取；`client.js` **812,458 B**、`index.js` 3,095,614 B（预警线 3,072,000 之上、上限 3,276,800 之内）、`sqlite-runner.js` 5,132 B（预算提到 8 KiB）。已 stage（`client.js` `AD4E6A…`）。Host 半边应已随你这次重启装载（页脚出现「下一页」即说明）；**刷新页面一次**拿到 85 的修复，再按下面「第十四轮」的待办验证 |

## 第一轮：诉求 → 落点（D23）

| 诉求（用户原话） | 落点 |
|---|---|
| 「快捷键先搞一个简单的，就 Ctrl+Enter 执行选中 sql」 | CodeMirror keymap 里的 `Mod-Enter` / `Alt-Enter`（M0 起就有）改为调用 `run('current')`：有选区跑选区，否则跑光标所在语句。不注册 DSH 命令 |
| 「加执行当前 sql，就是选中的或者是光标所在的那条」 | `client/editor/run-scope.ts`（纯函数）：`resolveRunScope(doc, selection, ranges)` 三态 `selection / current / all`；`statementAtCaret` 的归属规则见发现 3。范围用**共享切分器**算：tokenizer 从 `host/domain/sql-risk.ts` 挪进 `shared/sql-split.ts`（`tokenize / chunkSql / splitStatements`），分类器留在 Host，`analyzeSql` 改为「共享切分 → 逐条分类」。工具栏「▶ 执行当前」= 同一动作；`DatabasePage` 从挂载的编辑器句柄（`EditorHandle`：文本 + 选区）解析范围 |
| 「还有一个按钮是执行编辑区里的所有 sql」 | 工具栏「▶ 执行全部」→ `run('all')` → 整个标签文本，Host 照常切分、逐条执行（即此前「运行」的行为） |
| 让用户看得见哪条是「当前」 | `client/editor/current-statement.ts`：CodeMirror 行装饰——当前语句的各行淡底色（`--dsw-alias-bg-multi-select`），首行左侧 2 px 品牌色内阴影；有选区时不高亮。≤ 200 KB 每次击键同步重切，≤ 1 MB 防抖 150 ms，更大不高亮 |
| EXPLAIN 不再因为标签里有多条语句而失败 | `DatabasePage.explain` 改为取当前语句（选区优先），之前把整个标签发过去会报 `EXPLAIN takes exactly one statement` |

## 证据

- **切分器迁移零行为变化**：`test/shared/sql-split.test.ts` 用 Node 自带的快照（`t.assert.snapshot`，`--test-update-snapshots` 生成 `sql-split.test.ts.snapshot`）把迁移**前**的 `analyzeSql` 输出钉死——43 段语料覆盖全部边界规则（行 / 块注释、MySQL 的 `-- ` 与 `#`、引号与反引号、美元引号、`E''`、Oracle q-quote、存储过程体、SQL*Plus `/`、CRLF、前导注释、空块、括号内的分号）；迁移后快照逐字节通过。另一条断言 `splitStatements`（浏览器用的）与 `analyzeSql`（Host 用的）对同一语料给出**相同的范围**、拒绝**相同的文本**。
- **顺带修掉一个真问题**（发现 1）：`prototype/s0/scripts/probe-split-timing.ts` 实测切分耗时，回归测试断言 1 MB 脚本在 1 秒内（实测 27 ms；修前 16,239 ms）。
- **运行范围**：`test/client/run-scope.test.ts` 六组——选区优先、光标在句内 / 分号后 / 行首 / 文末、空白行取下一条再退上一条、注释 / CRLF / 单行多条 / 多行语句 / 存储过程体、切分被拒时回退整个标签。
- **高亮**：`test/client/current-statement.test.ts` 四组，只靠 `EditorState`（不需要 DOM）：光标移动标记跟随、多行语句整段标记、选区清空标记、小脚本边打字边重切、大脚本等显式重切、超过上限不标记、转义语义未知不标记。
- MySQL 8.4 集成、runner、service 测试在新的切分器上全通（42/42）；`npm run verify` 全绿；`lib/client.js` 645 KB（本轮 +8 KB：共享的 tokenizer）。

## 发现（已回写设计）

1. **切分器是超线性的**（Host 和浏览器都受影响）：每条语句开头都 `tokens.slice(index)` 再对剩余全部 token 做 `filter / map`（`looksLikeOpaqueBlock`），PostgreSQL 的美元引号定界符也对剩余整段文本做 `slice` + 正则。实测 10 KB 1.3 ms、50 KB 14 ms、200 KB 492 ms、**1 MB 16 秒**——Host 跑一个 1 MB 的脚本会卡住事件循环。改法：`wordAtOrAfter` 一次反向扫描预计算「从这里往后有没有存储过程关键字」，美元引号定界符手写扫描；改后 50 KB 1.6 ms、200 KB 5 ms、1 MB 27 ms，行为不变（快照逐字节一致）。既有启发式「CREATE 之后**整段脚本**任何位置出现 PROCEDURE / TRIGGER 等就算存储过程体」原样保留——它会把 `CREATE TABLE …; … CREATE PROCEDURE …` 并成一块，是一个待单独决定的既有行为，没有在本轮顺手改。
2. **快照的做法**：Node 24 的 `t.assert.snapshot` + `node --test --experimental-strip-types --test-update-snapshots`（复数）生成 `test/shared/sql-split.test.ts.snapshot`；以后有意改切分行为时用它更新，评审时看快照 diff 最直观。
3. **「当前语句」的归属规则**：一条语句拥有它所在的最后一行——分号之后、行尾空白都算；但分号之后的**注释**会被切分器归给下一条语句（前导注释随语句一起发送，这是切分器的既有规则），所以光标停在那条注释上时「当前」是下一条，高亮与实际运行一致。行首光标属于该行语句（不会误取上一条）；空白行取最近的**下一条**，没有则上一条；文档末尾取上一条（刚写完最后一条就按 Ctrl+Enter 的常见情形）。
4. **存储过程体（不透明块）的范围包含自己的结尾分号**：`CREATE PROCEDURE … END;` 作为一条语句时 `rawSql` 带着 `;`，普通语句不带。既有行为，快照固定；浏览器发这条语句时也带着分号，服务器无感。
5. **`--dsw-alias-fill-tsp-secondary` 在 DSH `0.3.0-rc.4` 的主题样式表里没有定义**（DSH 自己只有一处引用它，等于空值）——编辑器的括号匹配底色一直是看不见的。改用 `--dsw-alias-bg-multi-select`；当前语句高亮用同一底色，首行用 `inset` 内阴影画左侧标记（不挤占布局，也不与活动行底色打架，`.cm-activeLine.dc-cm-statement` 优先级更高）。顺带记下 R1 要用的：遮罩色 token 是 `--dsw-alias-bg-mask-1`（明 0.24 / 暗 0.5）。
6. **CodeMirror 6.7 的三处**：`StateEffectType` 不再可调用（`setKnown.of(value)`）；`RangeSetBuilder` 在 `@codemirror/state` 而不是 `view`；`EditorView.decorations` 这个 facet 在没有视图时读到的是提供者数组——为可测性另给了 `CurrentStatementMarks` facet，高亮的测试只要 `EditorState`。另外 `ViewPlugin.fromClass` 的类不能用构造函数参数属性（`--experimental-strip-types` 不支持，M0 就记过的老坑）。
7. **点工具栏按钮时编辑器失焦，但 CodeMirror 的选区留在 state 里**：「执行当前」从挂载的编辑器句柄（`EditorHandle`：`doc` + `selection`）解析范围，不从 store 的文本和 DOM 选区去猜；连接详情标签为活动标签时句柄为空，按钮点了没反应（与之前一致）。
8. **转义语义未知时的行为**（连接还在拨号、或 `browse` 里还没有 `info`）：含反斜杠字面量的脚本不高亮，`Ctrl+Enter` 发送整个标签、由 Host 报 `split-error`——与「Host 是裁判」一致。已连接的工作连接总有 `info`（选中即连接，M3 第十二轮），所以这是只在拨号瞬间出现的过渡态。
9. **快捷键不接 DSH 的 `ctx.shortcuts`**（用户决定）：只留 CodeMirror 的 `Ctrl/Cmd+Enter`（Web 运行时 `Alt+Enter`，M0/S0 的做法）。代价是不进 DSH 的快捷键参考、不能改键；M4 设计 §3.2 的命令表与守卫留作以后的方案，D22 已改写。
10. **EXPLAIN / ANALYZE 取当前语句**：多条语句的标签不再报 `EXPLAIN takes exactly one statement`；按钮提示改为「光标所在语句（有选中则用选区）」。
11. **高亮阈值按实测定**：≤ 200 KB 每次击键同步重切（5 ms，一帧以内），≤ 1 MB（编辑区持久化上限，设计 §12）防抖 150 ms，更大不高亮——运行当前语句时仍按需现切一次（1 MB 27 ms）。
12. **工具栏在不换行的 flex 里会被压扁甚至裁掉**：用户反馈「工具栏需要两个按钮都有」时核对——stage 目录的包和语言文件里两个按钮都在（`toolbar.run` = 「▶ 执行当前」、`toolbar.runAll` = 「▶ 执行全部」），profile 的 junction 也指向它；页面没刷新就还是旧的「▶ 运行」。另一个真隐患是布局：工具栏一行要放两个下拉、执行当前 / 执行全部 / 停止 / EXPLAIN / EXPLAIN ANALYZE，SQL 标签活动时还有自动提交 / 提交 / 回滚和状态文字，窗口不够宽时 flex 子项会收缩——中文按钮标签会折成竖排，更窄时右端被父容器的 `overflow: hidden` 裁掉。改为 `flexWrap: 'wrap'`：放不下就整体换到第二行，按钮 `flex: none` + `white-space: nowrap` 保持一行一个标签，下拉不收缩；任何宽度下两个执行按钮都完整可见。

## 待办（用户刷新页面后验证）

1. 在一个 SQL 标签里写三条语句（`SELECT 1;`、`SELECT 2;`、`SELECT 3;` 各占一行）：光标放到第二条的任意位置 → 第二条出现淡底色和左侧蓝色竖条 → `Ctrl+Enter` → 结果区只有一个「结果 1」且是 `SELECT 2` 的结果；「消息」视图里只有一条语句。
2. 光标停在 `SELECT 1;` 的分号后面（同一行）→ `Ctrl+Enter` → 跑的是 `SELECT 1`；光标停在两条之间的空行 → 跑下面那条；光标放到文档最末尾（最后一条之后的新行也行）→ 跑最后一条。
3. 用鼠标选中 `SELECT 2;` 的一部分 → 高亮消失 → `Ctrl+Enter` 跑的正好是选中的文字。
4. 先把光标放到第二条，再点工具栏「▶ 执行当前」→ 与 `Ctrl+Enter` 相同；点「▶ 执行全部」→ 三条都跑，结果区出现三个 tab。
5. 一条语句写成三行，光标放在中间那行 → 三行一起高亮。
6. 同一个三条语句的标签上点「EXPLAIN」→ 计划 tab 显示光标所在那条的计划（之前会报「EXPLAIN takes exactly one statement」）。
7. 切到连接详情标签再切回 SQL 标签：高亮跟随当前标签；在连接详情标签上两个执行按钮可点但没有反应（与之前一致）。
8. 编辑区右上角的提示现在是「Ctrl+Enter 执行当前语句」；两个按钮的悬停提示写明了选区 / 光标语句 / 全部的区别。
9. 先确认工具栏上有「▶ 执行当前」和「▶ 执行全部」两个按钮（没有就刷新页面）；把窗口拉窄到工具栏一行放不下 → 按钮换到第二行，没有一个标签被压成竖排或被裁掉。

## 第二轮：诉求 → 落点（D24，主题、字体与样式）

用户 2026-12-20 的拍板：**字号跟随客户端**（不另设字号设置）、**执行历史默认开**、**XLSX 做**、范围 = 必做 + 候选 + XLSX，「一步步推进」（已写进 M4 设计 §1 / §7）。本轮按 §4 顺序做第 1 轮。

| 诉求 | 落点 |
|---|---|
| 像 DSH 的一部分：主题、字号、字体设置直接生效；`styles.ts` 文件头从 M0 起写着的「M4 moves these to CSS」兑现 | `src/client/styles.css`（新，475 行）：全部 `dc-` 前缀的类——面板 / 头部 / 状态栏、文字（muted / error / ok / sm / xs / title / label / mono）、按钮（`dc-btn` + `-primary / -ghost / -danger / -danger-solid`，照 ui-primitives Button：`border: 0` + 内阴影发丝描边、`sm` H28/R8、禁用 0.4）、输入（照 Input：发丝边、聚焦品牌色）、标签页（含 `dc-tab-active` / `dc-tab-plan`）、表格（`dc-table / th / td`）、数据网格（`dc-grid-table / -th / -td`，字号 = 终端字号 − 1，行高 = 终端字号 + 12）、pre / code、胶囊 / 卡片 / 点、弹框（照 Modal：`border: 0` + `--dsw-elevation-prominent` + R28 + `bg-layer-2`，遮罩 `--dsw-alias-bg-mask-1`）。`hover` 全部在 `@media (hover: hover)` 下 |
| 样式表怎么进页面 | `client/index.ts` 的 `apply` 里 `ctx.effect(() => installStylesheet(document, stylesheet))`：`<style data-dc-styles>` 进 `document.head`，已有同属性元素先替换（重载 / HMR 不叠加），dispose 时移除；`scripts/build.mjs` 的 client 构建加 `loader: { '.css': 'text' }`，`src/client/css.d.ts` 声明模块 |
| 字号跟随 DSH | 界面文字 `var(--dsh-content-font-size-secondary, 13px)`；小一号（表头 / 标签页 / 提示）= 次级正文 − 1px，小两号（胶囊）= − 2px；SQL 编辑器 `var(--dsh-terminal-font-size, 13px)`；网格单元格终端字号 − 1px、行高 + 12；等宽字体 `var(--ds-font-family-code)`。`styles.ts` 的 `ui` 只剩布局（`row / scroll / border / required / fieldError`），加 `cx()` 拼类名 |
| 字号变了编辑器和网格要跟上（尖刺 C） | `SqlEditor.tsx`：`.cm-content` 挂 `ResizeObserver` → `view.requestMeasure()`；`grid/layout.ts`：`rowHeightOf(fontSizePx)`、`charWidthOf` 随字号，`visibleRange` 多一个 `rowHeight` 参数，`columnWidths` 多一个字号参数；`VirtualTable.tsx` 用一个 `1em` 高的隐藏探针（`.dc-grid-font-probe`）+ `ResizeObserver` 读实际渲染字号，行高 / 可见窗口 / 列宽都从这一个数算 |
| 弹框按 DSH 浮层规范 | `Modal.tsx`：`.dc-modal`（遮罩 + 居中，内边距 `max(24px, --dsh-frame-overlay-top)`）+ `.dc-modal-card` + `.dc-modal-title`，去掉字面阴影 / 遮罩色 / 1px 边框；加 `data-shortcut-modal` |
| 防回潮 | `scripts/check-manifest.mjs` → `scripts/lib/style-rules.ts`：扫 `src/client/**/*.{ts,tsx,css}`——字面颜色（hex / rgb / hsl）、写死字号（`fontSize: 12`、`font: '12px …'`、CSS 里不带 `var()` 的 `font-size`）、写死圆角（`borderRadius: 6`、CSS 里不带 token 的 `border-radius`；`50%` / `999px` / `0` 例外） |

## 第二轮：证据

- **机械迁移的规模**：`prototype/s0/scripts/codemod-styles.mjs`（+ 2 / 3 / 4 三个补丁）把 `style={{ …ui.X… }}` 的 232 处外观 spread 改成类名、模块内 `th / td / pill / tableStyle` 常量的 82 处 spread 改成类名、41 处 `1px solid` 中性边框改成 `--dsh-hairline-width`；改完 `src/client` 里字面颜色 0、写死字号 0、写死圆角 0（探针 `probe-style-literals.mjs`，改前 2 / 43 / 16）。27 个 client 文件改动，`data-dc-*` 钩子与交互一处未动。
- **DSH `0.3.0-rc.4` 核对过的 token**（`ui-theme/src/styles/*`）：`--dsw-alias-bg-layer-1/2/3`、`--dsw-alias-brand-primary`、`--dsw-alias-interactive-bg-active / hover / hover-danger`、`--dsw-alias-state-business-tertiary`、`--dsw-alias-button-primary-fill / hover`、`--dsw-alias-label-primary-foreground`、`--dsw-alias-bg-mask-1`、`--dsw-alias-bg-multi-select`、`--dsw-focus-ring-color / width`、`--dsw-elevation-panel / prominent / soft`、`--dsw-radius-xs…panel`、`--ds-font-family-code`、`--dsh-frame-top-clearance`——插件用到的 19 个别名全部存在；第一轮发现的 `--dsw-alias-fill-tsp-secondary` 仍是唯一不存在的那个。
- **样式表的生命周期有测试**：`test/client/stylesheet.test.ts`（假 `head`）——装一个带 `data-dc-styles` 的 `<style>`、再装一次替换不叠加、dispose 移除。
- **lint 规则有测试**：`test/scripts/style-rules.test.ts` 三组正反例；`npm run verify` 里 `check-manifest` 真跑一遍 `src/client`。
- **动态行高有测试**：`test/client/grid.test.ts`——`rowHeightOf(12) = 24`（M1–M3 的固定值）；终端字号 16 时窗口按 27 px 行高算（不传高度会晚 62 行）；列宽随字号等比放大。
- `npm run verify` 全绿；`lib/client.js` 645 KB → 655 KB（+10 KB，就是样式表文本）；已 stage（`lib` 与 `stage` 两份 `client.js` 哈希一致），Host 半边重载于 18:16:58（诊断 `controller-open` + `tools-mounted`）。

## 第二轮：发现

13. **DSH 的字号角色定义在 `body` 上，不在 `:root`**（`gradient-shadow-text.css`：`--dsh-content-font-size-secondary` 等；Bootstrap / ThemePresenter 把 `--dsh-content-font-size` 设在 `body`）。所以样式表里**不派生 `--dc-*` 变量到 `:root`**——在 `:root` 上算出来的值会永远停在 fallback（13 px），不跟用户设置走；每条规则直接写 `var()`，元素各自在 `body` 之下解析。
14. **`--dsh-hairline-width` 由 ui-theme 的 client 插件在 `documentElement` 的内联样式上按 DPR 发布**（`ui-theme/src/client/styles.ts`：`max(1, floor(0.5 × dpr)) / dpr`——1 倍屏 1 px、2 倍屏 0.5 px），不是主题样式表里的常量。我们写的 fallback `0.5px` 只在 ui-theme 缺席时生效；1 倍屏上发丝线渲染为 1 px，与迁移前一致。
15. **CodeMirror 不会自己跟着字号变**：`DocView.measure()` 只在内容高度变了时重量字体度量（`measureTextSize` → `HeightOracle.refresh`），而触发 `measure()` 的只有滚动、窗口 `resize` 和它自己挂在 `.cm-scroller` 上的 `ResizeObserver`——字号变了 scroller 的尺寸不变，窗口也没有 resize。所以编辑器必须在 `.cm-content` 上自己挂 `ResizeObserver` → `requestMeasure()`（设计稿里的尖刺 C 就是这件事；现场半边待用户按 `Ctrl + / −` 验证）。
16. **按钮的描边是内阴影不是边框**（照 DSH Button：「透明的 border 保布局，内阴影在分数像素下完整」）。副作用：原来 Toolbar 用 `borderColor` 覆盖表示「手动提交已开」不再可见，改为 `aria-pressed='true'` 的样式；编辑网格单元格输入框的非法态原来也是 `borderColor`，改为 `aria-invalid` + 内阴影。
17. **按钮 / 输入框高了 2 px**：按 DSH `sm` 按钮 H28 / R8 与 Input 的几何，工具栏与表单的按钮、输入框从约 26 px 变成 28 px（原来内联的 `padding` / `height` 覆盖仍然生效，所以表格里的 24 px 幽灵按钮、编辑网格的 26 px 输入框不变）。这是本轮唯一有意的尺寸变化。
18. **"小一号"跟着正文走**：表头 / 标签页 / 提示原来是写死的 12 px，现在是「次级正文 − 1 px」（默认 12，正文 22 时 19）。DSH 自己的小字是固定不缩放的（"Small typography keeps a fixed size"），这里按用户的「字号跟随客户端」选择一起缩放；觉得大可以在 DSH 设置里调正文档。
19. **两遍 codemod 会给同一个元素加两个 `className`**（第一遍处理 `ui.X`，第二遍处理模块内常量）：`<td className="dc-mono" className="dc-td">` 被 TS17001 拦住，第三个补丁合并；`ui.buttonPrimary` 这类变体单独一个类时没有基础外观，第二个补丁统一成 `dc-btn dc-btn-primary`。教训：codemod 的映射表里变体要带基类。
20. **`<select>` 跟着 `.dc-input` 走**：原生下拉在 `height: 28px` + 发丝边下正常，深色主题下的选项面板仍由系统画（设计 §3.1 的边界，R11 决定是否换成自绘菜单）。

## 第二轮：待办（用户刷新页面后验证）

1. **刷新页面**（Host 重载后已打开的页面还是旧包）。工具栏：两个执行按钮都在，按钮 28 px 高；鼠标悬停「执行全部」有底色；用 Tab 把焦点移到按钮上有焦点环；手动提交切到「手动」时按钮呈按下态（品牌色描边 + 加粗）。
2. **字号跟随（尖刺 C 现场）**：DSH 设置里改正文 / 终端字号（或 Desktop `Ctrl + / −`）各两次——工具栏、表头、标签页的文字跟正文档；SQL 编辑器跟终端档且**光标不漂移**（打几个字、上下移动光标看列对齐）；跑一个上千行的结果，滚到最后一行**不错行**（行高跟字号）、列宽跟着变；编辑网格双击一格，输入框等宽字体与单元格一致。
3. **代码字体**：DSH 设置里改代码字体 → 编辑器、网格、胶囊标签一起换。
4. **明暗两套**：切主题，看工具栏按钮描边、表头分隔线、弹框遮罩（DSH 的 `bg-mask-1`）、自动补全浮层（无描边、`elevation-panel` 阴影）、计划 tab 的品牌色文字——没有一处是旧的字面色。
5. **弹框**：新建连接 / 删除确认——R28 圆角、无 1px 边框、DSH 的浮层阴影、次要层底色；宽度不够时不出视口。
6. **标签页**：悬停未激活的编辑器 / 结果 / 详情分区 tab 有底色，激活的有选中底色；结果区「计划」tab 是品牌色文字。
7. **工具卡**：让 AI 跑一次 `db_read`，对话里的工具卡是 R12 圆角 + 发丝描边的卡片，胶囊标签是圆的。
8. 连接列表左侧的状态点仍是圆点；未配置凭据的红色「●」、只读的「· 只读」后缀都在。

## 第三轮：诉求 → 落点（D25，结果网格）

| 诉求（设计 §3.4） | 落点 |
|---|---|
| 查出来的 200 行想按金额排一下、只看某个状态的、把一列复制到 Excel——不必重写 SQL 再跑一次 | **只作用于已取回的有界结果**，不生成新 SQL、不重查数据库：`src/client/grid/view.ts`（纯函数）`GridView = { sort, filters, hidden, widths }`、`applyView(columns, rows, view)`、比较与过滤规则；`stores/results.ts` 的 `ResultTab` 加 `view`（内存态，随 tab 消失）与 `setView(key, update)`；排序 / 过滤时若 `nextCursor !== null` 先 `fetchAll`（Host 仓里已有的页一次取完，不等待，视图随页到达自动覆盖） |
| 点列头 = 升序 → 降序 → 不排序；`Shift+点` 追加一列；列头显示 `▲ / ▼ 2` | `views/VirtualTable.tsx`：列头 `onClick` → `onSort(column, shiftKey)`，`toggleSort`；箭头与序号在列名前（`.dc-grid-sort`），`aria-sort="ascending / descending / none"`、`data-dc-sort` / `data-dc-sort-rank` |
| 列头右键：升序 / 降序 / 不排序；按此列过滤…；隐藏此列；列宽自适应；复制列（TSV / CSV / JSON）；「列…」 | `client/index.ts` 注册贡献 `dsh-data-center.gridColumn`（目标 `dcGridColumn`，`page/contextMenu.ts` 的目标映射扩成三种）；`grid/menu-bridge.ts`：挂载中的网格按 tab 键绑定处理器，贡献在菜单打开时查处理器，没有网格就没有动作。没有菜单服务时工具栏上的「过滤…」「列」两个按钮覆盖同样的功能 |
| 有过滤条件时网格上方出现过滤条：芯片「`status` 等于 `paid` ×」+「清除全部」，右侧「显示 37 / 200 行」 | `views/DataGrid.tsx`：`.dc-grid-filterbar`（`.dc-pill` 芯片 + 移除按钮 + 清除全部 + `data-dc-grid-shown`）；过滤编辑面板（列 / 运算符 / 值 / 应用 / 取消；文本列 8 种运算符、数值列 6 种 + 为空 / 不为空）；NULL 只命中「为空」 |
| 行右键：复制行（TSV / CSV / JSON / INSERT / Markdown） | 贡献 `dsh-data-center.gridRow`（目标 `dcGridRow`，值为 tab 键 + 该行在 tab 里的原始序号）；复制跟随视图（可见列、视图顺序）；INSERT 先问表名（弹框，与导出同一套），标识符引用与字面量按连接的引擎 |
| 列宽：拖列头右缘（56–960 px），双击边缘 = 自适应；行号列固定 | `.dc-grid-resizer`（6 px 条，`col-resize`）；`setWidth` 夹到 56–960；双击 → `null` → 用 `columnWidths` 按内容量一次；行号列显示 **服务端的原始序号**（排序后不变，DBeaver 的做法） |
| 导出跟随当前视图（D30）：第一项「导出当前视图（37 行 · 5 列）」，第二项「导出全部」 | `page/ResultTabs.tsx` 的导出下拉改用 `<optgroup>`：视图有排序 / 过滤 / 隐藏列时多出「当前视图」一组，文件内容 = `applyView(fetchAll 后的行, view)`；「全部」照旧 |
| 编辑网格只加一个只影响显示的快速过滤框 | `page/TableDataView.tsx`：「在已加载的行里找…」按任意单元格包含过滤（大小写不敏感），被隐藏的行仍在编辑集里；状态行显示「显示 N / M 行」 |
| 复制为的文本 | `exporters/index.ts` 加 `toTsv`（制表符分隔、单元格里的制表符 / 换行换成空格、NULL 为空），其余复用 `toCsv / toJson / toMarkdown / exportRows('insert')` |

## 第三轮：证据

- `test/client/grid-view.test.ts` 七组：无视图 = 原样（索引 0…n−1、全部列、行是 tab 自己的对象）；数值列按值比较、NULL 与不可解析的文本两个方向都排最后、排序稳定（相等的键保持原序）、文本大小写不敏感且 `file2 < file10`；列头三态循环、Shift 追加、纯点击替换、第二个键打破平局、序号；全部 14 个运算符 + NULL 只命中「为空」+ 跨列 AND + 同列替换 + 未知列不命中 + **操作计数**（1000 行一条规则恰好 1000 次 `String()`，每个单元格至多比较一次，不量墙钟）；隐藏列不影响排序 / 过滤；列宽夹取与还原；`isCustomized`；`toTsv` 的矩形块。
- `test/client/stores.test.ts`：tab 自带 `view`；先 `fetchAll` 再 `setView`，取完的页带着视图；`setView` 对不存在的 tab 无事发生。
- `npm run verify` 全绿（310/310）；`check-boundaries` 两条新规则（`stores → grid`、`views → exporters`）与模块搬家的理由写在脚本头；`lib/client.js` 655 KB → 678 KB（+23 KB：网格视图、菜单桥、面板 UI）；已 stage（哈希一致），Host 半边重载于 19:46:53（诊断 `controller-open` + `tools-mounted`）。

## 第三轮：发现

21. **`grid/` 必须是纯 TypeScript**：Node 的 strip-types 加载不了 `.tsx`，而结果仓现在要保存 `GridView`（`stores → grid`），测试也要直接导入 `grid/index.ts`。所以虚拟滚动表格组件搬到 `views/VirtualTable.tsx`（数学仍在 `grid/layout.ts`），`grid/` 只剩布局数学、视图与菜单桥；同理 `Modal.tsx` 搬进 `views/`（网格的 INSERT 复制要弹框，`views` 不能导入 `page`）。
22. **右键菜单的三段式**：贡献在 `client/index.ts` 注册一次（和连接行菜单同一处、同一个服务），目标值只带 tab 键 + 列名 / 行号；挂载中的网格按 tab 键把处理器绑到 `grid/menu-bridge.ts`，菜单打开时再查——ResultTabs 只挂载活动 tab 的视图，所以不会有"菜单指向一个已卸载的网格"。当前排序方向在菜单上打 ✓。
23. **行号 = 服务端序号**：`applyView` 返回 `{ rows, indexes, columnIndexes }`，行是 tab 自己的对象（`title` / NULL 判定 / 复制都精确），`indexes` 让行号列在排序后仍显示原来的编号（DBeaver 的做法，也让人能说"第 37 行有问题"）。
24. **排序 / 过滤前先 `fetchAll`，但不等它**：点击列头时视图立即作用于已到的行，剩余页到达后自动纳入（`fetchAll` 的页带着视图回来，测试钉住了这一点）；截断的结果上有排序 / 过滤时网格上方常驻红色提示「结果已截断：排序 / 过滤只作用于已取回的 N 行」。
25. **拖完列宽不要触发排序**：列头的 click 在鼠标松开后仍会发出，拖动位移 ≥ 3 px 时吞掉随后的那一次 click。
26. **导出菜单的两层**：原生 `<select>` 用 `<optgroup>` 分「当前视图」与「全部」；「当前视图」只在视图有排序 / 过滤 / 隐藏列时出现（只改列宽不算），提示文案同步改写。
27. **复制走 `navigator.clipboard.writeText`**：成功 2 秒「已复制到剪贴板」、失败 6 秒「复制失败：原因」，显示在网格工具栏右侧（`data-dc-grid-notice`）；剪贴板不可用时（非安全上下文）按失败显示而不是静默。
28. **数值列的判据是驱动类型子串**（`int / dec / num / real / float / double / money / serial`，按设计）：`DECIMAL` 以字符串到达的值按 `Number()` 比较；`POINT` 这类含 `int` 的几何类型会被当成数值，值不可解析 → 当作 NULL 排最后，不影响其它列。

## 第三轮：待办（用户刷新页面后验证）

1. **刷新页面**，跑一个有两列以上、几十行的查询（比如某张表的 `SELECT *`）。
2. 点一个数值列头：`▲` → `▼` → 无；按住 Shift 点第二个列头 → 两列都有箭头、第二个带序号 `2`；行号列在排序后仍是原来的编号（从 1 起不对齐是预期的：它记的是服务端行号）。
3. 列头右键：升序 / 降序 / 不排序（当前方向前有 ✓）、按此列过滤…、列宽自适应、隐藏此列、列…、复制为 TSV / CSV / JSON——复制后到记事本或 Excel 里粘贴看一下；行右键：复制行为 TSV / CSV / JSON / Markdown；「复制为 INSERT 语句…」先问表名。
4. 工具栏「过滤…」：选列、运算符（数值列是 `= ≠ < ≤ > ≥`，文本列是包含 / 不含 / 等于…）、填值 → 应用 → 网格上方出现芯片、「显示 N / M 行」、「清除全部」；点芯片的 × 去掉一条；NULL 只被「为空」命中。
5. 工具栏「列」：取消勾选一列 → 隐藏（按钮变成「列（1 隐藏）」）；「全部显示」；「清除排序与过滤」一键复位。
6. 拖某个列头的右缘调宽；双击右缘自适应；列头的悬停提示里有这些操作说明。
7. 有排序或过滤时，结果区的导出下拉多出「导出当前视图（N 行 · M 列）」一组：导出的文件按网格的顺序、只含可见列；「导出全部」与之前一致。
8. 跑一个会截断的大结果（比如大表全量）再排序：网格上方出现红色「结果已截断：排序 / 过滤只作用于已取回的 N 行」。
9. 表详情「数据」分区：右上「在已加载的行里找…」只影响显示，改过的格仍在编辑集里，状态行显示「显示 N / M 行」。
10. 右键菜单在没有 DSH 菜单服务的运行时走回退路径；两者都没有时工具栏的「过滤…」「列」仍可用。

## 第四轮：诉求 → 落点（D31、D32，格式化 / 生成 SQL / 发给 AI）

| 诉求（设计 §3.5） | 落点 |
|---|---|
| 一键把一段写乱的 SQL 排整齐；样式可选 | **尖刺 B 先量**：`prototype/s0/scripts/probe-sql-formatter.ts` 实测 `sql-formatter@15.10.1`——只有一个入口、25 种方言在一个文件里没法摇掉，打进 `client.js` 要 **286.9 KB**（预算 180 KB）。按设计的回退：**自研 token 打印器** `src/client/editor/format.ts`（约 300 行）——用共享切分器自己的词法（`tokenize` 新增 `includeComments` 选项把注释也吐出来），字面量 / 引用标识符 / 数字 / 注释原样回写，只改关键字大小写与空白。规则：一条语句能放进 80 列就留在一行；否则子句各自起行（SELECT / FROM / WHERE / JOIN… / GROUP BY / ORDER BY / VALUES / SET / WITH / UNION…），列表一项一行缩进一级，短括号组（函数调用、`IN (…)`、VALUES 元组）留在行内、长的嵌套一级；`CASE … END` 里的 WHEN 不当子句；`E'…'` / `N'…'` 与字面量粘住、`a::text` 与操作数粘住、相邻符号合并成 `<=` `!=` `\|\|` `->`；行注释跟在原行后、块注释保留自己的行、语句间空行保留、SQL*Plus 的 `/` 独占一行 |
| 有选区只格式化选区，否则整个标签；经一个 CodeMirror 事务；解析失败不改文本 | `DatabasePage.format()`：从编辑器句柄取 `doc` 与选区范围，`EditorHandle.replace(from, to, text)`（新）一个 dispatch；切分器拒绝的文本（转义语义未知且含反斜杠）→ 结果区报「无法格式化：原因」，原文不动 |
| 关键字大小写 / 缩进是偏好，存起来 | `preferences.format`（`FormatPreferences { keywordCase: upper / lower / preserve, indent: 2 / 4 / tab }`，默认 upper / 2）：`host/storage/spec.ts` 记录与校验、`repositories.ts` 读写（写编辑区布局时保留 `format`，反之亦然）、controller 与 Remote 的 `formatOptions / saveFormatOptions`（实参数量与描述符一致）、`stores/preferences.ts`（打开时读、改即存、Host 不可达时留在内存）、设置页「工作台偏好」组两个下拉 |
| 生成 SQL（D31）：SELECT / INSERT / UPDATE / DELETE 骨架，不执行 | `src/shared/sql-generators.ts`（纯函数，只依赖 `TableDescription` 与 `shared/identifiers.ts`）：SELECT 列出全部列一行一列；INSERT 只列可写列（去掉自增 / 序列 / 生成列）与按类型的中性占位（数字 `0`、文本 `''`、其它 `NULL`）；UPDATE / DELETE 的条件有主键时 `WHERE \`pk\` = 0 / ''`（复合键按键序 AND），否则 `WHERE 1 = 1`；标识符按引擎引用（MySQL 反引号 + 库限定，其余双引号 + schema）；不用绑定参数。入口：表详情头部「生成 SQL ▾」（视图只有 SELECT），产物经 `editor.openSql` 进新 SQL 标签 |
| 发给 AI（D32）：把运行范围的 SQL 放进绑定对话的草稿，不自动发送 | 工具栏「⤴ 发给 AI」：`quoteTargetOf(workbench.ai, connectionId)` 取连接最近绑定的主对话，`insertQuoteInto(workbench.aiSessions.services, target, sql)` 走 DSH 的路径——`sessions.scope(id).get('conversation').input.for(scope).insertQuote(text)`（与 composer 自己的「引用选区」同一契约，发出的消息带 Markdown 引用块）；没有绑定对话或输入框正忙 → 结果区提示；成功则展开 AI 面板。计划 tab 头部「⤴ 让 AI 分析」：精简树（缩进表示深度、`on 表`、`rows=`）+ 服务器原文（截到 8 KB）作为引用 |
| 按键 | 不加快捷键（用户决定：只留 `Ctrl+Enter`）；两个按钮都在工具栏 |

## 第四轮：证据

- **尖刺 B 的读数**：`sql-formatter` 单入口压缩后 **286.9 KB**；四方言 20 段样例里前 11 段格式化后切分条数与分类不变，第 12 段在**原文**上就被切分器拒绝（`ESCAPE '\'` 而转义语义未知）——不是格式化器的问题，但体积已经超预算，按设计走回退。探针保留在 `prototype/s0/scripts/probe-sql-formatter.ts`（依赖已卸载，重跑前 `npm i sql-formatter@15`）。
- **保真不变量**（`test/client/format.test.ts`）：切分器全部 43 段语料 × 3 种关键字大小写 × 3 种缩进——格式化后 `analyzeSql` 的**语句条数、逐条分类**不变，而且**去掉注释与空白后的 token 流（kind + 大写文本）与原文逐个相同**；含反斜杠而转义未知的条目格式化器同样拒绝（`split-error`），与切分器一致。另三组钉住版式：短语句一行 / 长语句子句换行一项一行 / 4 空格缩进、括号组内联与嵌套、`<= >= <> != \|\| -> ::` 的写法、语句间空行、行注释跟行、块注释独行、`/` 独占一行、`E'…'` 粘住、`INSERT INTO t (a, b)` 的列清单与 `VALUES (1, 2), (3, 4)` 的元组、空文本与纯注释。
- **生成器**（`test/shared/sql-generators.test.ts`）：占位规则、可写列（`nextval()` / `auto_increment` / `GENERATED`）、MySQL 库限定与其余引擎 schema 限定、INSERT / UPDATE / DELETE 三种骨架、无主键回 `WHERE 1 = 1`、复合键按序、无列 / 全部由服务器填充时的拒绝。
- **发给 AI**（`test/client/send-to-ai.test.ts`）：目标是连接最近绑定的对话；文本经会话作用域的 `conversation.input.for(scope).insertQuote` 一次写入、CRLF 归一、空白文本不碰服务；服务缺席 / 无作用域 / 输入框拒绝 → `false`；计划引用的拼法与 8 KB 截断。
- `npm run verify` 全绿（321/321）；`lib/client.js` 678 KB → 696 KB（+18 KB：格式化器、生成器、两个按钮与设置组）；已 stage（哈希一致），Host 半边重载于 20:10:17。

## 第四轮：发现

29. **`sql-formatter` 没法按方言摇掉**：包只有一个入口（`exports: { "." }`），`format()` 用语言名查一张静态表，esbuild 只能整个打进去——287 KB 超过 180 KB 的预算，也把 R10 的 900 KB 上限吃掉三分之一。设计里准备好的回退（自研轻量版）反而有一个结构优势：它复用切分器的词法，所以格式化器**不可能**改变语句边界或字面量——保真不变量能用测试钉死，而不是靠格式化器自己的方言覆盖。
30. **保真不变量比设计里的更强**：不只条数 + 分类，还断言 token 流逐个相同。这样关键字大小写、空白、注释之外任何差异（吞掉一个 `;`、把 `E'…'` 拆开、合并两个标识符）都会在测试里暴露。
31. **词法器给 `(` 的是它打开后的深度**（`depth += 1` 在 push 之前），所以顶层 `(` 读到 1；`VALUES (1, 2), (3, 4)` 里逗号后要不要空格靠这个判断。切分器此前只有切分在用这个字段，没人注意过。
32. **`INSERT INTO t (a, b)` 不是函数调用**：`(` 前一个词是表名，再看前前一个词是不是 INTO / UPDATE / TABLE / FROM / JOIN 这类对象位置的词，是就留空格；否则 `count(*)` 这类调用保持粘住。
33. **偏好记录是整条 `put`**：写编辑区布局时要带上已有的 `format`，写 `format` 时要带上已有的 `editor`——两处 `put` 都改成保留对方；以后再加字段记得同一件事。
34. **`insertQuote` 的路径**（已核实 `ui-conversation/src/client/contract/input.ts` 与 `tests/stop-shortcut.client.spec.ts` 的用法）：`sessions.scope(sessionId).get('conversation').input.for(scope).insertQuote(text, summary?)`；`QuoteSummary` 来自 `ui-primitives`，这里不传——composer 里直接显示被引用的 SQL，比摘要更合适。`AiSessions` 暴露 `services` 给页面用。
35. **`sql-formatter` 的保真失败不是它的错**：样例 12 的原文 `LIKE 'a\_b' ESCAPE '\'` 在转义语义未知时本来就被切分器拒绝；格式化器与切分器共用同一条规则（都拒绝），比"格式化器能读、切分器不能"更安全。

## 第四轮：待办（用户刷新页面后验证）

1. **刷新页面**。在一个 SQL 标签里贴一段写乱的长查询（比如一行几百字符、逗号后没空格）→ 点「Aa 格式化」→ 子句各占一行、列表一项一行、关键字大写；`Ctrl+Z` 一步撤销回原样。
2. 先选中其中一段再点「Aa 格式化」→ 只有选区变。
3. 设置页「工作台偏好」：关键字大小写改「小写」、缩进改「4 空格」→ 回工作台再格式化；刷新页面后设置仍在。
4. 含反斜杠字面量而连接还没拨号完成时点格式化 → 结果区提示「无法格式化：…」，原文不动。
5. 打开一张表的详情 → 头部「生成 SQL ▾」→ 选 INSERT → 新 SQL 标签里是带反引号 / 双引号的骨架，自增列不在列表里，`VALUES (` 里是 `0` / `''` / `NULL`；UPDATE / DELETE 的 `WHERE` 带主键；视图只有 SELECT。
6. 右侧 AI 面板给当前连接开一个对话 → 回到 SQL 标签 → 「⤴ 发给 AI」→ AI 面板展开、输入框里出现这段 SQL 的引用块，**没有发送**；在对话里再写一句问题发出去，消息里带引用。
7. 没有绑定对话时「⤴ 发给 AI」是灰的，悬停提示去 AI 面板新建对话。
8. 跑一次 EXPLAIN → 计划 tab 头部「⤴ 让 AI 分析」→ 草稿里是缩进的计划树 + 原文。

## 第五轮：诉求 → 落点（D27，环境标签 / 颜色 / 连接搜索）

| 诉求（设计 §3.6） | 落点 |
|---|---|
| 十条连接里哪条是生产一眼看出 | 连接记录两个可选字段：`environment`（trim 后 ≤ 30 字符，空 = 无）与 `color`（`business / success / warn / error / neutral`，对应 DSH 状态调色板的品牌蓝 / 绿 / 琥珀 / 红 / 灰，`neutral` = 无色，不按名字猜）。共享规则 `connection-rules.ts` 加 `bad-environment` / `bad-color` 与归一化助手 `normalizeEnvironment` / `connectionColorOf`；`ConnectionRegistry.save` 规范化（空标签不写字段、色调总是写入）；`view()` 把 M4 之前的旧记录读成 `''` / `neutral` |
| 显示在列表、工具栏、AI 面板、工具卡与审批摘要里 | `views/EnvTag.tsx`（胶囊，`dc-env-*`：状态 token 做前景、`color-mix` 12% 做底，明暗自动对）；列表行左侧 3 px 色条 `.dc-env-bar`；工具栏下拉选项文字 `· prod` + 下拉右侧胶囊（原生 `<select>` 放不了胶囊）；AI 面板标题；工具卡头部读持久化 meta 的 `connection: { name, environment?, color? }`（`DbRunMeta` / `DbExplainMeta` 新增，`dbToolModel` 透出 `environment` / `environmentColor`）；**审批摘要**：`PreparedConnection.environment` 让 `buildDisplayReason` 的那一行以 `prod · ` 开头（zh / en 同） |
| `db_inspect` 可见，persona 提醒 | `AgentConnectionView.environment / color`；`connectionLine` 在括号里带 `environment: prod`，`serverInfo` 渲染多一行 `Environment: prod. Treat a production target with extra care…`；`cordis.patch.yml` 的 persona 加一条规则（有 `environment` 时生产目标更要谨慎：优先读、写最少、改之前先说） |
| 表单：「环境」文本框 + 「颜色」五个色点单选 | `ConnectionForm`：环境输入（`maxLength=30`，占位 `prod / uat / dev`）+ `role="radiogroup"` 五个色点（`aria-checked`，选中带环），填了标签后旁边即时预览胶囊 |
| 连接搜索框：按名称 / 主机 / 用户 / 库过滤，多词 AND，大小写不敏感；Esc 清空；↑ / ↓ 移动、Enter = 选中并连接 | `stores/connections.ts` 加 `query` / `setQuery` / `filtered()`，纯函数 `filterConnections`（字段再加端口与环境）；`ConnectionPanel` 头部下方的搜索框，↑ / ↓ 在过滤结果里移动光标（高亮）、Enter 走 `activate`、Esc 清空再按一次失焦；第六轮的对象搜索复用同一个框 |

## 第五轮：证据

- `test/shared/connection-rules.test.ts`：环境可空、30 过 31 不过、**trim 后计数**（两端补空的 30 仍过）、五种色调全过、`purple` / 数字拒绝、两条规则排在 TLS 之后（表单顺序）、归一化助手。
- `test/shared/connection-export.test.ts`：带 `environment` / `color` 的文件往返不变，版本仍为 1；空白标签丢弃、未知色调丢弃（装饰，不是坐标）；31 字符标签是导入里的 `bad-environment`。
- `test/host/connections.test.ts`：保存时 trim、空白不写字段、色调默认 `neutral` 且总是写入；31 字符 / 未知色调在写字段上被拒；编辑清空标签后字段消失；把字段抹掉的旧记录经 `list()` 读成 `''` / `neutral`。
- `test/domain/prepared-run.test.ts`：有标签时 zh 行以 `prod · orders · 1 条语句 · 1 条写` 开头，en 行以 `prod · orders · 1 statement(s) · 1 write(s)` 开头；空标签与无标签一致。
- `test/host/agent.test.ts`：`db_inspect serverInfo` 的连接行带 `environment: prod`、渲染文本带生产提醒；`runPresentationMeta` 的 `connection`：无标签 `{ name }`，有标签 `{ name, environment, color }`。
- `test/client/stores.test.ts`：`filterConnections` 空查询原样（同一数组）、大小写不敏感、词 AND 跨字段、端口与用户也是字段、环境可搜；store 的 `setQuery` 同值不换快照、`filtered()` 跟随。
- `test/client/db-tool-model.test.ts`：有标签 → `environment / environmentColor`；无标签或旧 meta → 没有 `environment` 键（整体 `deepEqual` 的测试不受影响）。

## 第五轮：发现

36. **环境标签不在审批 manifest 的摘要里**：`manifestDigest` 只含 connectionId / connectionRevision / policyRevision / statements，所以改标签不会让一个已准备的运行 `approval-stale`；但编辑连接会 bump `revision`，实际效果仍是"改了连接就得重新准备"。
37. **工具卡的持久化 meta 只带名字、标签和色调**：`presentationMeta` 会随 `tool/result` 落盘，所以不进坐标；旧会话里的卡没有 `connection` 键，渲染时什么也不显示。
38. **旧记录的读法在 view 层归一化**：存储里的 `environment` 可选、`color` 可选，`ConnectionRegistry.view()` 统一给出 `''` / `neutral`；导出文件里未知的色调丢弃而不是拒绝——它是装饰，不是连接坐标。
39. **`color-mix` 做底色**：胶囊与色条全部用 `--dsw-alias-state-*-primary`（`neutral` 用 `--dsw-alias-state-idle-primary`），底色 `color-mix(in srgb, … 12%, transparent)`，样式 lint 的"无字面颜色"照旧通过。

## 第五轮：待办（用户刷新页面后验证）

1. **刷新页面**。编辑一条连接：填环境 `prod`、选红色 → 保存 → 列表行左侧红色条、名称后红色胶囊「prod」；工具栏下拉里显示「名称 · prod」，下拉右侧也有胶囊；状态栏 / AI 面板标题带胶囊。
2. 环境留空 → 没有色条也没有胶囊（色点选了也不显示，表单里会提示"填了环境标签后显示"）。
3. 给这条连接开个 AI 对话，让它跑一条写语句 → 审批卡那一行以 `prod ·` 开头；`db_inspect serverInfo` 的返回里能看到 environment（工具卡头部也有胶囊）。
4. 连接列表搜索框：输 `prod` 只剩带标签的；输 `3308 root` 只剩本机；Esc 清空；↑ / ↓ 在结果里移动高亮，Enter 选中并连接。
5. 导出连接 JSON 再导入：环境与颜色往返不丢；M4 之前导出的文件照常导入。
6. 填 31 个字符的环境 → 表单里红字「环境标签最多 30 个字符」，保存被拦。

## 第九轮：诉求 → 落点（D34，可访问性基线）

| 诉求（设计 §3.11） | 落点 |
|---|---|
| 标签页：`tablist / tab / tabpanel`、`aria-selected`、`aria-controls`、方向键 / Home / End，关闭按钮 `tabIndex=-1`，标签上按 Delete | `views/Tabs.tsx`（`TabList` / `tabPanelProps`）：选中标签是唯一 tab stop，← / → 环绕（DSH `SegmentedTabs` 的行为：键盘选择同时移焦点）、Home / End；可关闭的标签带真按钮 `.dc-tab-close`（`tabIndex=-1`、`aria-label="关闭 <标题>"`）并在标签上响应 Delete；面板 `role="tabpanel"` + `aria-labelledby` 指向标签。编辑器标签、结果标签、库详情分区、表详情分区四处都用它；`data-dc-tab-kind` / `data-dc-result-kind` / `data-dc-section` 钩子经 `extra` 原样保留 |
| 连接列表：`listbox / option`、`aria-selected`、漫游 tabindex、↑ / ↓ / Home / End、Enter = 选中并连接、Menu / Shift+F10 = 右键菜单、`aria-label` = 名称 · 地址 · 状态 | `page/ConnectionList.tsx`（从面板抽出的展示组件，面板传回调）：选中行（搜索时有光标行）是 tab stop，否则第一行；↑ / ↓ 环绕、Home / End；Enter 走 `activate`（M3 第十二轮的"选中即连接"），空格只选中；Menu 键与 Shift+F10 在行的位置合成一个 `contextmenu` 事件（`MouseEvent`，bubbles），服务的绑定与回退都接；库详情左侧的库列表同样改成 listbox |
| 数据网格：`role="grid"`、`aria-rowcount / colcount`、`row / gridcell`、`aria-rowindex`、列头 `aria-sort`，焦点格漫游 tabindex，方向键移动并滚进视窗，Enter = 查看值 | `views/VirtualTable.tsx`：`role="grid"`（行数含表头行，`aria-rowindex` 从表头的 1 起）、`columnheader / rowheader / gridcell` + `aria-colindex`；唯一的 tab stop 是焦点格（初始是第一行的行号格）；`gridFocusStep`（纯函数，`views/keyboard.ts`）：方向键一步、PageUp / PageDown 一窗、Home / End 到行首 / 行尾、Ctrl / ⌘ + Home / End 到四角，夹在网格内；停靠点在渲染窗口外时先滚动（`reveal`）再在渲染后聚焦（`pendingFocus`）；Enter → `onViewValue`（第七轮接上查看器），Ctrl+C 复制焦点格（`onCopyCell` 或剪贴板）；编辑网格也加了 `grid / row / columnheader / gridcell / rowheader` 与可键盘触发的行标记 |
| 弹框：初始焦点、Tab 环绕、只有最顶层响应 Escape、输入法合成期间不响应、关闭后焦点还原、`data-shortcut-modal` | `views/modalLayer.ts`：移植 DSH `useModalLayer`——按文档维护一个层栈，只有栈顶响应；Escape 不带 Shift、`repeat` 不重复；`compositionstart / end`、`isComposing`、`keyCode 229` 任一命中不响应，`compositionend` 之后紧跟的那个 keydown 也放过；Tab / Shift+Tab 只在边缘拦截（`tabWrapTarget` 纯函数）；初始焦点落 `[data-dc-modal-autofocus]`（React `autoFocus` 跑在层看到触发控件之前，所以全部换成属性），没有就第一个可聚焦控件，再没有就对话框本身（卡片 `tabIndex=-1`）；关闭后焦点回到触发控件且**不带焦点环**（`data-dc-automatic-focus`，下一次导航键恢复）；`ConfirmDialog` 的破坏性问题初始焦点在「取消」（ARIA APG：最不具破坏性的动作是安全默认） |
| 表单：`<label for>`、错误文本 `id` + `aria-describedby`、错误容器 `role="alert"` | `ConnectionForm`：每个控件 `id="dc-field-<key>"`、标签 `htmlFor`、错误 `id="dc-field-<key>-error"` + `role="alert"`、有错时 `aria-describedby`；主机 / 端口一行的端口有自己的 `<label for>`；导入的文件错误也 `role="alert"` |
| 图标按钮 `aria-label`；状态栏 `role="status"` | ⟳（重载 / 刷新，四处）、›（折叠 AI 面板）、×（移除对比连接、历史删除）、+（新标签）、✕（清空结果）、←（返回）全部 `aria-label`；`StatusBar` `role="status" aria-live="polite"`；网格的运行错误与 `dc-grid-notice` 也是 alert / status |
| 焦点可见；CodeMirror 内容区除外 | `styles.css`：`:focus-visible` 用 `--dsw-focus-ring-color / width`，标签 / 列表行 / 网格用 1 px；`[data-dc-automatic-focus]` 不画环；`[data-dc-sql-editor]:has(.cm-content:focus-visible)` 容器一圈内阴影、内容区本身无 outline；`forced-colors` 下用 `CanvasText`；`SqlEditor` 的 `.cm-content` 带 `aria-label`（"SQL 编辑器：<标签>"） |
| 检查：`<button` 不得既无文本又无 `aria-label` | `scripts/lib/style-rules.ts` 的 `a11yProblems`（按钮：属性里没 `aria-label` 且去掉标签与 `{…}` 后没有文字 → 报；`<img>` 必须 `alt`），接进 `check-manifest`；注释里出现的字面 `<img>` 也会被数进去（发现 46） |
| 首批组件测试 | `vitest` + `jsdom`（`vitest.config.ts`，只收 `test/**/*.test.tsx`，`npm run test:components`，`npm test` 两条通道都跑）：`test/client/modal.test.tsx`（8：落点与标注控件、无标注时的回退、Tab 环绕与中间不拦、Escape 一次且 defaultPrevented、修饰键 / 合成期间不响应、两层只有顶层响应并把所有权交回、焦点还原无环、ConfirmDialog 的初始焦点）、`tabs.test.tsx`（4）、`connection-list.test.tsx`（5）；纯函数 `test/client/keyboard.test.ts`（4） |

## 第九轮：证据

- `npm run verify`：384 条 node 测试 + 17 条组件测试全绿；`check-manifest` 的按钮规则对 `src/client` 全绿（修掉的全部是 ⟳ / › / × / + / ✕ 这类符号按钮）。
- 组件测试在 jsdom 里实际渲染 `Modal`（portal 到 body）、`TabList`、`ConnectionList`，用 `fireEvent.keyDown` 驱动；焦点断言靠 `document.activeElement`，不靠实现细节。
- jsdom 不实现 Tab 的默认焦点遍历——测试里只断言"边缘被拦住（`defaultPrevented`）且焦点到了对面"、"中间不拦（未 `defaultPrevented`）"，不断言浏览器会移到哪里。

## 第九轮：发现

40. **React `autoFocus` 不能用于弹框初始焦点**：它在 commit 阶段就聚焦，早于 `useLayoutEffect` 记录"之前的焦点"，于是关闭后还原的目标成了弹框自己的控件。DSH 的做法（`data-modal-autofocus`）照搬成 `data-dc-modal-autofocus`，工作台里三处弹框输入（连接名、INSERT 表名 × 2）都换了。
41. **`useLayoutEffect` 的挂载顺序是子先于父**：同一提交里嵌套的两个 `Modal`，内层先入栈——所以栈序不等于"视觉层级"。真实场景里内层总是后打开（状态驱动），测试也按这个场景写；同提交嵌套是反模式，不为此加 DOM 序比较。
42. **`.tsx` 里 `querySelector<HTMLElement>(` 会被 TS 当成 JSX**（TS2657 / TS17002 一串）：泛型调用改用 `as HTMLElement | null` 断言。
43. **DSH 的 `SlotTestRuntime` 在插件仓库里用不上**：它要求把 `@deepseek-ai/dsh-client-*` 解析到 DSH 仓库的源码（tsconfig paths），而这里只有构建产物；而且它面向 Vitest。改为 Vitest + jsdom + testing-library 直接渲染**展示组件**（`Modal`、`TabList`、`ConnectionList`），需要 store 的容器留在 `node --test` 的纯函数层。`vitest` 与 `jsdom` 进 devDependencies。
44. **焦点格是网格唯一的 tab stop**：进网格先落在第一行的行号格（读屏先报行号），方向键再走；停靠点跨出渲染窗口时不能直接 `focus()`（元素还不存在），先 `scrollTop` 再在下一次渲染后聚焦。
45. **Menu 键的合成事件**：行的 `onContextMenu` 来自服务的 `getTriggerProps`，所以键盘打开菜单只需在行上派发一个 `contextmenu` `MouseEvent`（带 `clientX / clientY`），服务与回退都能接，不必知道服务内部的键盘协议。
46. **lint 的近似要留神**：注释里一句"the `<img>`"就让 `a11yProblems` 报了一条；写成"the image element"。（规则只扫 `.tsx`，注释也在内。）

## 第九轮：待办（用户刷新页面后验证——只用键盘）

1. **刷新页面**。按 `Tab` 走到连接列表：↑ / ↓ 在行间移动且能听到 / 看到「名称 · 地址 · 状态」，Enter 选中并连接，空格只选中，Menu 键或 Shift+F10 弹出右键菜单；焦点环只在键盘进入时出现。
2. 编辑器标签：→ / ← 切换并移动焦点，Home / End 到两端，Delete 关闭当前标签（关按钮不在 Tab 序里，但有「关闭 xxx」的名字）。
3. 新建连接：Tab 在弹框里环绕不出去；Esc 关闭后焦点回到「新建」按钮且没有焦点环；Shift+F10 / Esc 在中文输入法组合期间不关框。
4. 跑一个查询 → Tab 进结果网格：方向键移动焦点格并把行滚进视窗，PageDown 翻窗，Ctrl+Home 回左上角，Ctrl+C 复制焦点格，Enter 打开值查看器。
5. 状态栏有新状态时读屏会播报（`role="status"`）；所有只有符号的按钮（⟳ › × + ✕ ←）都有可访问名。

## 第六轮：诉求 → 落点（D28 对象搜索、D29 执行历史，候选）

| 诉求（设计 §3.7 / §3.8） | 落点 |
|---|---|
| 几百张表里按名字找一张 | Host：`MetadataReader.searchObjects?(text, { limit })` 可选 facet，四个适配器各一条目录查询、下推 `LIKE`——MySQL / OceanBase `information_schema.TABLES ∪ ROUTINES`（系统库排除，转义符用 `!`：`'\\'` 字面量在 `NO_BACKSLASH_ESCAPES` 下会坏）、PostgreSQL `pg_class ∪ pg_proc` **只搜当前库**（`current_database()`，`ILIKE`，带 `schema`）、SQLite `sqlite_master`（`ESCAPE '\'`，无过程）、Oracle `ALL_OBJECTS`（`FETCH FIRST :limit ROWS ONLY`，`database` = owner）；`BrowseConnections.searchObjects`（持有的连接或临时连接，facet 缺席 → `database/unsupported`）；`DatabaseService.searchObjects(caller, id, req)`：owner、文本 trim 后 2–200 字符、limit 正整数夹到 200；Remote `searchObjects(id, req)`，描述符 `['id', 'req']` |
| 界面：连接搜索框里输入时下方出现「在对象中找 "xxx"」（防抖 300 ms，查工作连接），按库分组、最多 200 条、「还有更多」；点表打开表详情，Alt / ⌘ + 点落到数据分区；↑ / ↓ / Enter；命中进补全 | `page/ObjectSearch.tsx`：搜索框 ≥ 2 字符且有工作连接时，面板在连接行下方显示（无工作连接时提示先选连接）；300 ms 防抖（`ConnectionPanel` 的 effect）；`role="listbox"` 按库 `role="group"`，↑ 在第一条回到搜索框、↓ 在连接行末尾进入第一条；普通点 = 表详情的「列」分区、Alt / ⌘ 点 = 「数据」分区，经 `stores/detail-request.ts` 的一次性请求送到该连接的详情 tab（`ConnectionDetail` 挂载时与新请求到达时消费；表详情的 `initialSection`；**第十二轮起命中直接写 `stores/detail-nav.ts`，这道中继与 `initialSection` 已删除**），tab 已打开也能落到位；`stores/browse.ts` 加 `search` 状态与 `searchObjects / clearSearch`（只有最新一次调用的答案落地）；`sqlNamespaceOf` 把命中的表 / 视图当作已列出，补全立即可用 |
| 执行历史：最近 500 条、键 `<startedAt>-<seq>`、SQL 截到 64 KB、只记 owner 手动运行、默认开、可关可清 | Host：`domain/history.ts`（`historyKey / clipHistorySql / trimHistoryKeys / pageHistory` 纯函数 + `ExecutionHistory`），`storage/repositories.ts` 的 `DomainHistoryStore`（新表 `history`，`spec.ts` 校验），`preferences.history.enabled`（`historyOptions / saveHistoryOptions`，两条旧的 `put` 都保留 `history`）；写入点 `runManual`：连接查找后写 `running`，终事件（completed / cancelled / failed + 错误码、`durationMs`）或抛错路径（policy-denied / tx-busy / invalid-request…）落 `failed`；Agent 运行、表编辑的 apply、编辑网格自己的 `readTableRows` SELECT 都不记；历史是 best effort，存储失败不影响运行 |
| 界面：结果区「历史」：按连接过滤、最近 100 条、底部「更多」；每行 时间 · 耗时 · 状态 · SQL 首行；放到新标签 / 重新运行 / 复制 / 删除此条；顶部「清空」 | `page/HistoryView.tsx`：结果区工具栏多一个「历史」切换（没有结果 tab 时也能打开）；`stores/history.ts`：首页 100 条、`before` = 手里最旧一行的 key、短页 = 到底；过滤按连接；运行结束后自动重载（`results.running` 变 false）；动作：放到新标签（`openSqlInEditor` + 选中该连接 + 设库）、重新运行（`workbench.runSql` 同一条路）、复制、删除此条；清空先问（danger 确认）。设置页「执行历史」：开关 + 清空 + 本机存储与敏感信息的说明 |

## 第六轮：证据

- Host（子代理实现，本机五个 Docker 库全部在线）：`test/host/history.test.ts` 11 条（键格式、UTF-8 截断在码点边界、500 条环、最新在前 + `before` 游标、删 / 清、开关关闭不写、只记手动运行：Agent 运行后表为空、表编辑不记、失败 / 取消 / 被拒都落行带错误码）；`test/host/browse.test.ts` +3（facet 缺席 → unsupported、文本太短 → invalid-request、limit 夹取、Agent 调用者 → permission-denied）；`test/host/storage.test.ts` +1（`history` 表往返、`preferences.history` 在保存编辑区布局与格式化选项后仍在）；适配器集成 +6（mysql / postgres / oracle / sqlite / oceanbase：建一张名字独特的表搜到、`_` 字面匹配不被当作通配、删掉）；`test/client/remote-descriptors.test.ts`（新）：用 TypeScript API 解析 `controller.ts`，比对每个 `@Remote` 的参数名与描述符——M3 发现 13 永久守护。
- Client：`test/client/search-history.test.ts` 6 条（搜索：< 2 字符清空、trim 后发送、迟到的旧答案被丢弃、失败落 error 且清空命中、200 条 = maybeMore、clearSearch 不动其它缓存；`sqlNamespaceOf` 把命中并入补全；面板纯函数；历史仓：首页 / `before` 游标 / 短页到底 / 过滤 / 删 / 清 / 开关往返与失败回滚 / 加载失败落 error / 开关未知 = 开；详情请求一次性消费）。
- `npm run verify` 全绿（Host 半边的 22 条 + Client 6 条都计入 384）。

## 第六轮：发现

47. **MySQL / OceanBase 的 LIKE 转义符用 `!`**：`likePattern` 把用户输入里的 `% _ !` 转义，`ESCAPE '!'` 在两种 sql_mode 下都成立；用反斜杠会在 `NO_BACKSLASH_ESCAPES` 下把 `'\\'` 字面量弄坏。
48. **集成测试抓到两个真 bug**：Oracle 的 `CASE` 缺 `TABLE` 分支（表全部被标成 function）；`#assertRunOnLease` 在 `try` 之外，租约拒绝（tx-busy）会绕过历史行，让它永远停在 `running`。
49. **`remote-descriptors.test.ts` 填了一个空位**：此前没有测试比对 controller 与描述符（M3 发现 13 只靠人记）；现在参数名逐一比对。
50. **历史只记 `runManual`，而且 best effort**：`readTableRows` 的 SELECT 是插件自己的语句，不记；存储失败只吞掉，运行照常。`state: 'running'` 的行可能在运行期间短暂存在，面板在运行结束后重载。
51. **对象搜索复用连接搜索框**：≥ 2 字符才搜对象（否则一半目录都会命中），300 ms 防抖；没有工作连接时提示先选连接。命中进 `sqlNamespaceOf`，所以搜到一张表就能立刻补全它的名字。
52. **打开命中要穿过"tab 可能已经打开"**：详情的选择（库 → 表 / 过程 → 分区）是组件内部状态，所以用一次性的 `detailRequests` 存储 relay；`ConnectionDetail` 在挂载与新请求到达时消费并清掉；表详情的分区用 `initialSection` 传入，同一个表再次命中（key 不变、不重挂）时显式 `setSection`。**第十二轮改写**：导航状态进 store 后这道中继没有存在的理由——命中直接 `detailNav.showObject`，`TableDetail` 的分区是受控 prop（见下面第十二轮、发现 67）。
53. **历史的 Remote 形状**：`listHistory(connectionId, limit, before)` 位置参数（与 `resultPage` 同风格），`connectionId` null = 全部，`before` = 手里最旧一行的 key，短页 = 到底；`historyOptions()` 返回 null 表示"默认开"。

## 第六轮：待办（用户刷新页面后验证）

1. **刷新页面**。选中一条连接，在连接列表搜索框输 `ord`：连接行下方出现「在对象中找 "ord"」，按库分组，表 / 视图 / 过程 / 函数各带字母标记；输一个字符时消失；PostgreSQL 连接下有一行"只搜当前库"。
2. 点一条表的命中 → 该连接的详情 tab 打开（已打开就复用）并落在表的「列」分区；按住 Alt 点 → 「数据」分区。↑ / ↓ 能在命中之间移动，↑ 在第一条回到搜索框，Enter 打开。
3. 跑两三条 SQL → 结果区点「历史」：最新在上，每行时间 · 耗时 · 完成 · 连接 · 库 · SQL 首行；「更多」翻页；「放到新标签」把 SQL 放进新标签并选中那条连接；「重新运行」直接再跑；「×」删一条；「清空」先问。
4. 让 AI 跑一条（`db_read`）→ 历史里**没有**它。
5. 设置页最下面「执行历史」：取消勾选 → 再跑的 SQL 不进历史，旧的仍在；重新勾选回来；「清空历史」。

## 第七轮：诉求 → 落点（D26，值查看器与多行值编辑，候选）

| 诉求（设计 §3.9） | 落点 |
|---|---|
| 一格 4 KB 的 JSON 或 200 KB 的文本靠 `title` 看不了 | `views/ValueViewer.tsx`（走第九轮的 Modal 层）+ 纯模型 `views/value-model.ts`：头部「列名 · 类型 · N 字符 / N 字节」；模式按值**是什么**判别——`hex:` 二进制是十六进制，魔数命中 PNG / JPEG / GIF / WebP / BMP 就是图片（优先于十六进制），`{` / `[` 开头且能解析的是 JSON，其余是文本——并可切换；文本：自动换行开关、多行时带行号；JSON：可折叠树（每个节点可复制 JSON 路径 `$.a[0].b`）+ 格式化原文；十六进制：偏移 / 16 字节 / ASCII 三栏（最多 512 行）；图片：`Blob` + object URL 预览，显示 MIME 与尺寸（PNG / GIF / BMP / JPEG SOF / WebP 三种头都读尺寸）。动作：复制值 / 复制为 JSON 字符串 / 复制十六进制。> 256 KB 的文本只渲染前 100 KB 并提示，复制仍是完整值；JSON 树深度 64、10 万节点 |
| 入口：结果网格单元格双击或右键「查看值」；结果网格里恒为只读 | `VirtualTable` 的 `onCellDoubleClick` / `onViewValue`（Enter）与新的 `cellProps`；`DataGrid` 渲染查看器；右键菜单新增目标类 `dcGridCell`（`grid/menu-bridge.ts` 的 `gridCellTarget`、`client/index.ts` 注册贡献「查看值…」）；单元格的触发器先 `stopPropagation`，不再让行菜单叠着开 |
| 多行值编辑：同一个对话框的编辑模式，写回编辑会话的当前值，与内联输入走同一条路径 | 编辑网格的单元格右键、或内联输入框里 Shift+Enter 打开编辑模式（`onSave`）：文本模式的多行编辑器（等宽、Tab 缩进两格、Shift+Tab 去缩进、Ctrl / ⌘+Enter 保存）、JSON 模式校验合法文档（不合法禁用保存）、十六进制模式校验偶数个十六进制字符；`parseEditedValue` 的文本模式**直接复用内联输入的 `parseCellInput`**（`NULL` / 空为 null、数字列解析数字、布尔词表），hex 模式把 `hex:` 前缀补回去（Host 再当字节绑定）；保存 → `onCell` → 同一份 `operationsOf` → 预览 → 应用 |

## 第七轮：证据

- `test/client/value-model.test.ts` 7 条：模式判别（文本 / 数字 / NULL / 合法与不合法 JSON / 裸数字与 `null` 是文本 / `hex:` 奇数长度与非十六进制不是二进制 / PNG 魔数优先于十六进制 / 字节数按 UTF-8）；`parseHexValue` 与 UTF-8 往返（非法字节解码成替换字符不抛）；五种图片的魔数与尺寸（BMP 负高度取绝对值、JPEG 扫到 SOF、WebP 三种头）、过短与非图片判空；hex dump 的 16 字节行 / 补零偏移 / 控制字节点 / 行上限；JSON 树的路径 / 叶值引号 / 深度 64 与 10 万节点两道上限；大文本截断（ASCII 预算内整段保留、切口不留高代理项、CJK 按字节算）；编辑解析与内联输入在 9 组输入上逐个等价、JSON / hex 的合法与非法、`editTextOf` 的镜像。
- `npm run verify` 全绿；`check-manifest` 对新按钮全绿（图标按钮都带 `aria-label`）。

## 第七轮：发现

54. **JSON 模式只认对象 / 数组文档**：裸数字、`true`、`null` 是合法 JSON，但在单元格里它们就是数字 / 布尔单元格的文本，折叠它们没有意义；判别从 `{` / `[` 起手。
55. **两种编辑器同一份解析**：多行编辑的文本模式就是对 `parseCellInput` 的调用，所以"多行改一格"和"内联改一格"从同一段文本得到同一个值——这是 D26 那条"不产生第二种编辑通道"的落地方式，用测试逐个输入钉住。
56. **单元格菜单要先截住事件**：行的 `contextmenu` 触发器在 `<tr>` 上，单元格的会在它之前冒泡到，所以 `cellProps` 把服务的 `onContextMenu` 包一层 `stopPropagation`，只开单元格那一个菜单。
57. **图片尺寸各读各的头**：PNG / GIF / BMP 在固定偏移；JPEG 要扫 marker 段找 SOF0–SOF15（跳过 DHT / DAC / RSTn）；WebP 看 `VP8 ` / `VP8L` / `VP8X` 三种头各自的位置。
58. **大值的渲染边界**：> 256 KB 才截，截到 100 KB 字预算内（CJK 按字节算，切口回退半个代理对）；复制永远是整个值。

## 第七轮：待办（用户刷新页面后验证）

1. **刷新页面**。跑一个带长文本 / JSON 列的查询（比如 `SELECT JSON_OBJECT('a', 1, 'b', '[1,2]') AS j, REPEAT('x', 5000) AS t`），双击 JSON 单元格 → 自动进 JSON 模式：折叠树、点 `{ }` 复制路径、下面有格式化原文；切到「文本」看原文；「复制为 JSON 字符串」后粘贴到记事本看引号。
2. 长文本单元格：自动换行开关、行号、「复制值」是完整的 5000 个字符。
3. 存一张带 BLOB / VARBINARY 的表（或 SQLite 的 BLOB）：单元格显示 `hex:…`，双击是三栏十六进制；存一个 PNG 进去，双击直接是图片和尺寸。
4. 右键单元格 → 「查看值…」只开一个菜单（不再叠出行的菜单）；Enter 在焦点格上也能打开。
5. 表详情「数据」分区：右键一个可编辑的文本格 → 多行编辑器；输入三行文字，Tab 缩进，Ctrl+Enter 保存 → 该格标记为已改，预览里的值与内联输入三行的一样；在数字列输入非数字 → 保存按钮禁用并提示；JSON 列输入坏 JSON → 同样禁用。

## 第八轮：诉求 → 落点（D30，导出补齐，候选 + XLSX）

| 诉求（设计 §3.10） | 落点 |
|---|---|
| HTML / XML 导出 | `client/exporters/html.ts`（独立文件：内联最小样式只用 CSS 系统颜色 `Canvas / CanvasText / GrayText / ButtonBorder` 与 `color-scheme: light dark`——样式 lint 不允许字面颜色，顺便跟随阅读器的主题；全部转义、无 `<script>`；表头带类型；`<caption>` = 连接 · 语句首行（≤ 119 字符）· ISO 时间）；`xml.ts`（`<result columns rows>` → `<column name type/>` → `<row><cell type="…">`：数值 / 布尔不加引号并带 `type`，字符串 `"1"` 不会被读回数字 1，`<cell null="true"/>`，XML 1.0 转义与非法码点清理，CR / 制表 / 换行用字符引用） |
| XLSX（用户点名）：自写最小 OOXML + `fflate` | `client/exporters/xlsx.ts`：`[Content_Types].xml` / `_rels/.rels` / `xl/workbook.xml` / `xl/_rels/workbook.xml.rels` / `xl/worksheets/sheet1.xml`；内联字符串（`t="inlineStr"`、`xml:space="preserve"`）、数字 `<v>`、布尔 `t="b"`、NULL 单元格省略；单元格内的制表 / 换行 / 回车用 Excel 的 `_x0009_ / _x000A_ / _x000D_`（数据里字面的 `_x0009_` 再转成 `_x005F_…`）；`zipSync`（level 6，输出逐字节可复现）。只 `import { zipSync } from 'fflate'`，树摇只留 `zipSync + deflateSync` |
| 导出面板：新格式进同一菜单；范围「当前视图 / 全部」 | `EXPORT_FORMATS` 追加 `html / xml / xlsx`；`ExportFile` 成为文本 / 二进制联合，`ResultTabs.downloadFile` 用 `exportFilePart` 建 Blob；`exportTab` 把连接名与语句传给 HTML 文案；`locale` 加三项；`check-boundaries` 给 `client/exporters` 放行 `fflate`（规则与 CodeMirror 同形） |

## 第八轮：证据

- `test/client/exporters-html.test.ts` 4、`-xml.test.ts` 4、`-xlsx.test.ts` 6、`exporters.test.ts` +1：转义、表头类型、文案三段与首行截取、空结果不抛；XML 的数值 / 布尔 / null / 短行、数值以字符串到达时仍是 `type="string"`、非有限数写文本；XLSX 用 `unzipSync` 解开五个部件、`[Content_Types]` 的 sheet 类型、`sheet1.xml` 的 `inlineStr` / `<v>` / 无 NULL 单元格 / 表头在第 1 行、1000 × 10 短字符串压缩后 < 150 KB、字节可复现。
- 子代理在套件之外：五个部件经 .NET 严格 XML 解析通过；探针 `.xlsx` 经 Excel COM（Office 12）打开无修复提示，sheet "Result"、表头行 1、数字 Double / 文本 String（引号 / & / 中文 / emoji 完整）、布尔 Boolean、NULL 空、`_x0009_` 解码为真实制表符。
- bundle：esbuild 浏览器 / es2022 / minify，导出器整组 17,624 B（7,932 gz），其中 `fflate` `zipSync` 入口 9,447 B（4,680 gz）——对 `client.js` 的净增 ≈ +15.4 KB min（+6.8 KB gz）。

## 第八轮：发现

59. **`fflate` 摇得干净**：只 `zipSync` 被引用时，未压缩的 bundle 里只剩 `zipSync + deflateSync`，inflate / unzip / gzip 全部掉落；比预估的 10–35 KB 还小。
60. **XML / XLSX 要把"看起来像数字的字符串"保住**：DECIMAL / BIGINT 以字符串到达，XML 单元格带 `type`，XLSX 永远用内联字符串——否则 Excel 会把 `"1"` 变成 1。
61. **HTML 的样式只能用系统颜色**：样式 lint 对 `src/client/**` 禁止字面颜色，于是 `Canvas / CanvasText / GrayText / ButtonBorder`——这不是妥协，独立 HTML 文件跟随阅读器的明暗正好是对的。
62. **`downloadFile` 不再假定文本**：`ExportFile = TextExportFile | BinaryExportFile`，`exportFilePart` 给 Blob 构造器；`DataGrid` 的 `exportRows('insert', …).text` 经重载仍是字符串。

## 第八轮：待办（用户刷新页面后验证）

1. **刷新页面**。跑一个几十行的查询，导出下拉里多出 HTML / XML / Excel (XLSX)（「当前视图」组里也有）：各导一次——HTML 在浏览器里打开有连接 · 语句 · 时间的首行，明暗跟随系统；XML 里数字不带引号、NULL 是 `<cell null="true"/>`；XLSX 用 Excel 打开无修复提示、表头在第 1 行、NULL 为空。
2. 结果里有带 `&` / `<` / 中文 / 换行的单元格：三种文件里都完整。
3. 排序 / 过滤后「导出当前视图 (N 行 · M 列)」的 HTML / XML / XLSX 按网格顺序、只含可见列。

## 第十轮：诉求 → 落点（D33，性能预算与工程收尾）

| 诉求（设计 §3.12） | 落点 |
|---|---|
| 探针：`lib/client.js` 模块求值、点侧栏入口 → 工作台可交互；读数写 diagnostics | `views/perf.ts`：`performance.mark` 三个点——`dc:apply-start` / `dc:apply-end`（`client/index.ts` 的 `apply` 首尾）、`dc:page-mounted`（`DatabasePage` 的首次挂载 effect）；`perfSummary()` 读成一行 `apply=…ms page=…ms total=…ms`，`recordPerf()` 每次页面加载只写一次 `clientTrace('perf', …)`（进 Host 的诊断环，`storages/dsh_data_center/diagnostics`）。其余预算（网格首屏 / 滚动帧、编辑器创建、表列表首屏、对象搜索往返）是 DevTools 现场读数，由用户实测后填进本记录 |
| 表列表 1 万行首屏；过滤框响应 | `ConnectionDetail.TablesView`：超过 `TABLES_VIRTUAL_THRESHOLD = 300` 行改走 `VirtualTable`（同样的 `data-dc-table / schema / kind` 钩子经 `rowProps`，双击 / 单击打开），300 行以内仍是普通 `<table>`；表内快速过滤框 `filterTables`（名称 / schema / 类型 / 引擎 / 注释，多词 AND），状态行「N 张表 / 视图」或「显示 N / M」 |
| `check-manifest`：bundle 体积硬检查 | `BUDGETS`：`lib/client.js` ≤ 900 KB（预警 850）、`lib/index.js` ≤ 3.2 MB（预警 3.0）、`lib/tools.js` ≤ 40 KB（预警 32）、`lib/sqlite-runner.js` ≤ 4 KB（预警 3）；超出即失败，预警线只打印 |
| SQLite `:memory:` 连接「停止」后的提示（M3 记录第 187 行的欠账） | 结果仓加 `notice` 与 `reportNotice`（下一次运行或「清除」时清掉）；工具栏「停止」在工作连接是 SQLite 且库为 `:memory:` 时提示「已停止。SQLite :memory: 连接的运行进程随之结束，内存库里的数据已丢失」；结果区以 `role="status"` 显示 |
| 版本号、README 测试数 | `package.json` → `0.2.0-m4`；README：typecheck + **401** 条测试（384 node + 17 组件）全绿 |

## 第十轮：证据

- `npm run verify` 全绿：**384 条 node 测试 + 17 条组件测试**；`check-boundaries` OK（`client/exporters` 放行 `fflate`）；`check-manifest` OK 并打印 `lib/client.js 778675 bytes`。
- 体积：`lib/client.js` **778,675 B**（第十轮收口时；第十一轮评审修复后 786,773 B）（M4 起点 637 KB，预算 900 KB / 预警 850 KB，未到预警线）、`lib/index.js` 2.9 MB（预算 3.2 MB）、`lib/tools.js` 30.0 KB（预算 40 KB）、`lib/sqlite-runner.js` 2.7 KB（预算 4 KB）。M4 各轮对 `client.js` 的增量：第二轮样式 +16、第三轮网格 +23、第四轮格式化 +18、第五 / 九 / 六 / 七 / 十轮合计 +47、第八轮导出 +15。
- 探针：`test/client/perf.test.ts`——无标记时读 n/a；打三个标记后 `apply ≥ 4 ms`、`total ≥ apply`；摘要格式 `apply=…ms page=…ms total=…ms`；一次页面加载只写一条 `perf` 记录；`resetPerfRecording()` 让测试 / 重载能再写。表过滤：`filterTables` 空查询返回同一数组、`order` / `ORDERS view` / `public innodb` / 无匹配；阈值 300。
- 已 stage（`lib/client.js` 与 `stage/…/lib/client.js` SHA256 一致：第十一轮评审修复后 `55CA45B5A79CF4E1…`，`client.js` **786,773 B**），Host 半边最后重载于 23:25:41（诊断 `controller-open` + `tools-mounted`）。

## 第十轮：发现

63. **体积离预警线还有 65 KB**：M4 十一轮做下来 `client.js` 从 637 KB 到 768 KB（786,773 B），格式化自研（而非 287 KB 的 `sql-formatter`）和 `fflate` 只摇进 `zipSync`（9.4 KB）是两个最大的"省"。
64. **探针只量自己能看见的两段**：`apply`（入口求值 + 远端挂载 + 槽位注册）和「入口结束 → 页面首次挂载」；"点侧栏入口"的那一下 DSH 自己的切换时间量不到，所以预算里那条 ≤ 300 ms 用 `page` + DSH 的面板切换近似，记录里写明。
65. **`perf.ts` 放在 `views/`**：根 `client/` 的模块不许被 `client/page` 直接导入（check-boundaries），而 `client/index.ts` 与 `DatabasePage` 都要用它——进 `views/` 并从 `views/index.ts` 导出。
66. **表列表的 300 行阈值**：普通 `<table>` 到几百行仍然轻；之上才虚拟化，两套渲染共用 `data-dc-table` 钩子，验证清单不变。

## 第十轮：待办（用户刷新页面后验证）

1. **刷新页面**后看 `C:\Users\easun\.dsh\storages\dsh_data_center\diagnostics\` 最新一条 `kind: perf` 的记录：`apply=…ms page=…ms total=…ms`，三者相对预算（apply ≤ 60、page ≤ 300）如何，把读数填回本记录。
2. 打开一个表很多的库（或 MySQL 的 `information_schema`）：表列表先出过滤框，输入几个字符即时过滤；表数超过 300 时滚动仍顺滑（DevTools Performance 看首屏 ≤ 200 ms、滚动帧 ≤ 8 ms）。
3. 跑一个 1000 行 × 50 列的查询（比如 `SELECT * FROM a_big_table LIMIT 1000`）：DevTools Performance 里 `result/created` 到首批行绘制 ≤ 150 ms；滚动每帧 ≤ 8 ms。
4. 新建一个 SQLite `:memory:` 连接，跑一句建表，点「停止」（或跑一句慢的再停）→ 结果区出现"内存库数据已丢失"的提示。
5. 对象搜索的 Host 往返（本机 Docker，200 条上限）：DevTools Network 里 `searchObjects` ≤ 500 ms。

## 第十一轮：UX 评审与收口（D35）

**做了什么**：按设计 §3.13 的第一道评审（DSH 要求的「可发现性、主流程、反馈、视觉一致性」）交给一个只读的评审子代理，输入是浏览器半边的源码（`styles.css`、`page/*.tsx`、`views/*.tsx`、`SqlEditor.tsx`、两份 locale）与 M4 设计 §3.1 / §3.11 / §3.13 / §5；它不能看截图，凡依赖渲染的项都列进「未检视」。第二道整页评审（对齐、密度、层级、控件几何、图标光学、明暗 × 1280 / 1920）需要截图：computer-use 对 DSH 窗口的授权请求在本次会话里超时（`APP_ACCESS_TIMED_OUT`，按规则不重试），所以这一道**未检视**，等用户提供截图或授权。

**评审结论**：2 条 P0、19 条 P1、15 条 P2。本次修掉：**P0 全部、P1 17 条、P2 6 条**；P1-2 由用户指定后在第十二轮关闭（见下面「第十二轮」）；其余 P2 记录在案（下面「发现未解决」）。

### 已关闭（本轮）

| # | 级别 | 问题 | 落点 |
|---|---|---|---|
| P0-1 | P0 | 结果区「数据 / 消息 / 计划」与「历史」只挂 `onMouseDown`，键盘 Enter / 空格永远触发不了 | 改为 `onClick` 动作 + `onMouseDown` 只 `preventDefault`（保住编辑器焦点）；`TabList` 的标签同样补 `onClick` |
| P0-2 | P0 | 编辑网格无法用键盘改一格；表 / 过程行只能鼠标打开 | 可编辑格漫游 tabindex（第一格起步），Enter / 空格开内联编辑，方向键在可编辑格间移动，Delete 标记删除；内联输入 Tab / Shift+Tab 到行末 / 行首时关闭编辑并把焦点交还格子（下一次 Tab 自然离开网格）；表 / 过程名称改成真按钮（`aria-label="打开表 x"`）；行只响应左键 |
| P1-1 | P1 | 同一行里 22 / 24 / 28 三种控件高度 | 去掉 ghost / danger 的 24 px，只用颜色分层 |
| P1-3 | P1 | 打开连接详情只有双击 / 右键 | 行的 tooltip 写明「双击查看库与表」（可见的 chevron 留作 P2） |
| P1-4 | P1 | 搜索框占位不提对象搜索 | 占位改为「搜索连接或对象：… / 表名」 |
| P1-5 / P1-6 | P1 | 值查看器与多行编辑器只有隐藏手势 | 结果网格页脚一句「双击查看完整值 · 右键复制 / 查看值 · Enter 查看值 · Ctrl+C 复制焦点格」；编辑网格页脚提示多行编辑器（右键 / Shift+Enter） |
| P1-7 | P1 | 未选连接按 Ctrl+Enter、运行中再触发都静默 | 两者各给一句 `role=status` 提示（`run.noConnection` / `run.alreadyRunning`）；工具栏两个执行按钮不再因未选连接而禁用，点击即解释，tooltip 同步 |
| P1-8 | P1 | 历史「重新运行」跑在别的连接上、面板挡住结果 | 先 `activate` 条目的连接（工具栏 / 状态栏随之），再收起历史面板；放到新标签同样先切连接 |
| P1-9 | P1 | 「还有更多行」是死胡同 | 页脚「加载更多行」按钮（`fetchAll`） |
| P1-10 | P1 | 错误 / 测试 / 应用 / 复制 / 导出没有 live region 或确认 | 无结果 tab 时的错误 `role=alert`；连接测试结果 `status / alert`；编辑状态行 `status`；网格复制 `status / alert`；计划「已放进草稿」`status`；导出成功一句 `status`（桌面端下载可能毫无动静） |
| P1-11 | P1 | 复制假成功 / 吞失败 / 未处理拒绝 | `views/clipboard.ts` 的 `copyText()`（缺失剪贴板 = 失败），DDL / 过程源码 / 历史 / 值查看器 / 网格 Ctrl+C 全部经它，失败有提示 |
| P1-12 | P1 | 过滤列 / 运算符 / 值、内联输入无可访问名 | `aria-label` |
| P1-13 | P1 | 状态只用 `title` 标注（●） | `.dc-vh` 读屏文本：凭据未配置、标签持有事务 |
| P1-14 | P1 | 行与列头无 hover，列头无 pointer | `@media (hover: hover)` 下 `[role=option]`、`.dc-table tbody tr`、`th.dc-grid-th[data-dc-column]` 的 hover；列头 `cursor: pointer` |
| P1-15 | P1 | 结束会话被拒后列表变成错误、弹框已关 | 弹框改用共享 `ConfirmDialog`（danger → 初始焦点在取消），拒绝理由留在框内（`role=alert`），成功才关；`data-dc-kill-ok / cancel` 钩子随之变为 `data-dc-confirm-ok / cancel` |
| P1-16 | P1 | 状态栏描述最后一个结果 tab | 按 `activeKey` 取 |
| P1-17 | P1 | 「结果 n」写死中文、多个 tab 无法区分 | `ResultTab.ordinal`，UI 用 `results.tabTitle` 本地化；tab 的 tooltip 带语句前 120 字符；⚠ / … 徽标有可访问文本 |
| P1-18 | P1 | ✕ 清空全部结果歧义且无确认 | 文字按钮「清空」+ `ConfirmDialog`（danger） |
| P1-19 | P1 | 禁用原因只在 title | 执行按钮可点并解释（见 P1-7）；库下拉缺库用 `aria-invalid` + `aria-label` |
| P2-2 | P2 | 库下拉缺库只有内联边框色 | `aria-invalid` |
| P2-3 | P2 | 警告用错误红 | `.dc-warn`（琥珀）：网格截断、状态栏截断 |
| P2-10 | P2 | Esc 不关过滤编辑 / 列表，「过滤…」无 `aria-expanded` | 两面板 Esc 关闭；按钮 `aria-expanded` |
| P2-11 | P2 | 导出错误用裸 message | `errorText(toErrorInfo())` |
| P2-12 | P2 | 右键 / 中键也会打开表或过程 | 只响应左键 |
| P2-13 | P2 | 结束会话弹框手写 | 见 P1-15 |

### 发现未解决（留给用户决定）

P1-2（切换标签后库详情丢位置）已由用户指定并在第十二轮关闭，见下面「第十二轮」；余下的是 P2：

| # | 级别 | 问题 | 建议 |
|---|---|---|---|
| P2-1 | P2 | 「自动提交 / 手动提交」按钮同时改名又有 `aria-pressed`；计划的「让 AI 分析」是切换却无 `aria-pressed` | 二选一：固定名字 + `aria-pressed` |
| P2-4 | P2 | 原始枚举 / 代码直出（`运行状态：completed`、转义 mode 原文、历史只给 `error.code`、`[code] message`） | 句子在前、代码作次要文字 |
| P2-5 | P2 | zh / en 文案：大小写、「」、术语（库 / 数据库、产品 / 引擎）、`editor.shortcutHint` 只写 Ctrl+Enter、会话表头写死 `Id` | 一次文案清理 |
| P2-6 | P2 | Unicode 字符当图标（× / ✕ 混用、🔒 emoji） | 换 DSH 图标集（需要图标包的导出方式，另开一轮） |
| P2-7 | P2 | 视图切换（`aria-pressed` 按钮）与 tablist 挤在同一行；`radiogroup` 的按钮无方向键漫游；工具卡披露无 `aria-expanded` | 视图切换改成 `tablist`；radiogroup 补漫游 |
| P2-8 | P2 | 内联样式与样式表打架（表体 `th` 内联 `position: static`、工具栏借用 `.dc-header` 再改 padding、分隔线写死 1px、`.dc-dot` 的 50% 没配 `corner-shape`） | 样式表补 `.dc-grid-rowheader` / `.dc-toolbar` / `.dc-divider` |
| P2-9 | P2 | 结果区最多 6 行 chrome 才见数据；环境标签在下拉旁显示两次；「表 · db」重复库名；AI 面板两条 header；编辑区两个「应用」主按钮 | 合并网格工具条与 tab 条；去掉重复 |
| P2-14 | P2 | 设置页加载错误无重试；导入完成页「关闭」是主按钮 | 加「重试」；关闭用普通按钮 |
| P2-15 | P2 | 有列无行的空网格无空态文案；AI 分隔条不可键盘调整、无 `role=separator`；「有界结果仓上限」是内部术语；工具卡类别胶囊是原始英文分类名 | 逐条小修 |

### 未检视（需要截图：明暗两套 × 1280 / 1920）

- 对齐：工具栏在 1280 是否折成两行、分隔线是否落在行首；连接面板头（5 个控件塞 240 px）在大字号档是否溢出；`.dc-header` 与标签条的左缘是否对齐。
- 对比度：`label-tertiary` 作辅助文字、`dc-muted` 在 `bg-layer-2` 弹框底上是否 ≥ 3 : 1；`color-mix 12%` 的环境胶囊底色在暗色下是否可辨。
- 图标光学：▶ ■ ⤴ ＋ ⟳ › ← × ✕ ● ▾ 🔒 与文字基线、24 / 28 px 高度里的居中。
- 溢出：连接行、结果 tab、计划 SQL 行、工具卡摘要上的省略号截断点；460 px 弹框在长错误文案下的滚动；虚拟表格头 `sticky` 与行号列在横向滚动时的层叠。
- 焦点环：2 px + 1 px offset 在 `overflow: hidden` 的条里是否被裁；1 px 环在网格格子里是否可见。
- 工具卡内嵌网格与会话流的视觉关系；SQL fence 上「在工作台打开」是否压住 DSH 的复制按钮；原生 `<select>` 在系统深色主题下的外观（§3.1 边界已点名）。

**退出标准对照（§5）**：① UI/UX 评审：源码层面完成，P0 / P1 全部关闭（P1-2 在第十二轮），其余 P2 列入「发现未解决」待用户接受；② 整页评审：**未检视**（无截图）；③ 键盘走通五条流程：本轮修掉了评审指出的两处阻断，走查待用户实测；④ `check-manifest` 新规则全绿（样式 / 可访问名 / 体积）；⑤ 性能探针已埋，DevTools 读数待用户；⑥ 真实安装（尖刺 D）仍待做；⑦ 文档已回写（本记录、M4 设计、总体设计、DBeaver 对照、README）。

## 第十一轮：待办（用户刷新页面后验证）

1. **刷新页面**。结果区用键盘：Tab 到「数据 / 消息 / 计划」与「历史」，Enter / 空格能切换；「清空」先弹确认。
2. 表详情「数据」分区用键盘：Tab 进网格落在第一个可编辑格，方向键移动，Enter 开编辑，Tab 走到行末自动关编辑并把焦点交还格子，再 Tab 离开网格；Delete 标记删除。
3. 库详情里 Tab 能落到表名 / 过程名（真按钮），Enter 打开。
4. 不选连接直接点「执行当前」→ 结果区一句「先选择一个连接」；运行中再点 → 「上一次运行还没结束」。
5. 历史里「重新运行」另一条连接的记录 → 工具栏切到那条连接、历史面板收起、结果 tab 出现。
6. 同一工具条里 ghost / 普通 / 主按钮现在一样高；列头与列表行有 hover；截断提示是琥珀色而不是红色。

## 第十二轮：详情导航状态进 store（评审 P1-2，用户指定「先修一下」）

**做了什么**：第十一轮留下的唯一 P1——`EditorTabs` 只挂载活动标签，库详情的库 / 列表分区 / 打开的表或过程 / 表详情分区 / 表列表过滤框都是组件内 `useState`，切走再切回就从顶开始；而表详情的「生成 SQL」必然跳到新 SQL 标签，"看表 → 生成 → 回去"每次都要重新点。按评审建议把位置提到 store（按 connectionId 键），不选"所有连接标签都挂着只隐藏"（SQL 标签的 CodeMirror、隐藏面板的副作用与 a11y 都要多管一层，收益一样）。

### 落点

| 诉求 | 落点 |
|---|---|
| 位置活过标签切换 | 新建 `stores/detail-nav.ts`：`DetailNav { database, section, target, tableSection, tableFilter }`，`target` 是表或过程的可辨识联合（两者不能同时替换列表，类型上就保证）；`Workbench.detailNav` 取代 `detailRequests`。方法把不变量写在 store 里：`pickDatabase`（换库 = 关掉打开的详情、回到表列表、过滤随旧库走；再点同一个库保留过滤）、`setSection`、`openTable` / `openRoutine`（记下它来的列表，「←」落在那里；表从默认分区起，不继承上一张的分区）、`closeTarget`、`setTableSection`、`setTableFilter`、`showObject`（命中直接落位：库 + 表或过程 + 分区，视图与过程都按 `ObjectHit` 的 kind 分流）、`forget`；无变化的写不换快照、不通知 |
| 组件只读写 store | `ConnectionDetail`：五个导航 `useState` 与消费请求的 effect 删除，读 `detailNav[connectionId] ?? EMPTY_NAV`，点库 / 分区 / 表 / 过程 / 「←」都写 store；`TablesView` 的过滤框改为受控（`query / onQuery`）；`RoutineDetail` 吃目标类型（`routineKind`）。`TableDetail`：`initialSection` + 同表再命中的 `setSection` effect 换成受控的 `section / onSection`，`TableSection` 类型移到 store 模块 |
| 搜索命中 | `ConnectionPanel.openHit` → `detailNav.showObject(workingId, hit, alt ? 'data' : 'columns')` 再 `openConnection`：命中时 tab 挂没挂都一样（store 永远在）。`stores/detail-request.ts` 与 `ConnectionDetail` 里的消费逻辑整体删除，第六轮发现 52 的中继随之作废 |
| 删连接 | `confirmDelete` 在 `closeConnectionTabs` 之后 `detailNav.forget(id)`；断开 / 重连 / 编辑不清（浏览缓存会被清，列表绕着位置重载——DBeaver 的行为） |
| 不持久化 | 刷新页面从顶开始，与浏览缓存同一待遇；要持久化得动 Host 的 `editor` 存储结构，另开一轮 |

### 证据

- `npm run verify` 全绿：**389 条 node 测试 + 20 条组件测试 = 409**（新增 `test/client/detail-nav.test.ts` 6 条：无条目读默认且不写、换库关详情带过滤 / 同库保留过滤、目标与「←」的列表归属 / 列表点开从默认分区 / 一次只有一个目标、命中精确落位 / 视图与过程分流 / 不碰别的连接、`forget` 只丢自己、无变化不通知；新增 `test/client/connection-detail.test.tsx` 3 条 jsdom：**卸载再挂载后库 / 表 / 分区 / 过滤都在原位**、「←」后回到表列表且过滤仍生效、挂载前发出的命中落在它指的分区、UI 写回 store；删掉 `search-history.test.ts` 里的中继用例 1 条）。
- `check-boundaries` OK（`page → stores` 方向不变，`TableSection` 从 stores 取）；`check-manifest` OK：`lib/client.js` **787,301 B**（+528 B，预算 900 KB / 预警 850 KB）。
- 已 stage：`lib/client.js` 与 `stage/…/lib/client.js` SHA256 一致（`2D1231C1002CC51A…`），Host 半边重载于 23:52:02（诊断 `controller-open` + `tools-mounted`）。

### 发现

67. **位置与缓存是两层**：位置进 store 后，断开 / 编辑连接清掉的是浏览缓存（库 / 表 / 描述），位置留着；重连后 `ConnectionDetail` 的懒加载 effect 看到缓存空就绕着位置重载（库列表、所选库的表、打开的表的描述、所选分区的 DDL）。重挂时 `TableDataView` 的编辑会话本来就按表键在 `tableEdit` store 里，未应用的更改不会因切标签丢——这是 M3 的设计，这次顺手确认（`open` 对有更改的会话直接返回）。
68. **"换库带走过滤"是行为变化**：以前过滤框是 `TablesView` 的组件状态，换库时碰上缓存未命中会随组件卸载而清空、命中时又留着；现在统一为随库走（DBeaver 的树节点过滤也是每个节点各自一份），再点同一个库保留。

### 待办（用户刷新页面后验证）

1. **刷新页面**。双击一条连接 → 点一个库 → 点一张表 → 切到「外键」或「DDL」分区。
2. 点另一个 SQL 标签（或新建一个）再点回连接标签：**库、表、分区都该在原位**，不用重新点。
3. 表详情里「生成 SQL ▾」任选一项 → 跳到新 SQL 标签 → 点回连接标签：还在那张表那个分区。
4. 表列表的过滤框里输几个字（比如 `ord`）→ 点一张表 → 「←」：过滤框的字还在，列表仍只显示匹配的表。
5. 换一个库：表列表回到未过滤状态、打开的表关掉；再点回原来的库：表列表显示，之前打开的表不再打开（与以前一致）。
6. 连接搜索框里输对象名（≥ 2 字符）→ 点一条命中 / Alt + 点：详情 tab 打开（或切到已打开的那个）并落在「列」/「数据」分区；先点库再点命中，命中所在的库被选中。
7. 右键删除一条连接并确认，再新建一条同名的连接并打开：详情从顶开始，不落在被删连接的位置。

## 第十四轮：诉求 → 落点（D37，止读 + 续取 + 流式导出，用户提问驱动）

用户问：「目前查询语句是怎么处理的，如果表里有 1000 万数据，查询会默认拼接分页去查询吗，这个默认分页参数能不能配置，结果集里能不能有分页按钮？」查代码得到的答案分三层，前两层都是否、第三层只有「加载更多行」排空缓冲：

1. **不拼分页**：SQL 原样发给服务器，保护是事后截断（结果仓 1000 行 / 8 MB）；只有「查看数据」的 `SELECT * … LIMIT 200` 是插件自己拼的。
2. **不能配**：1000 是 `host/config.ts` 的硬编码，`resolveLimits(undefined)` 没有任何覆盖来源；`RunRequest.maxRows` 契约上有、客户端从不传，而且只能往下调。
3. **三个引擎没有真正止读**（本轮最重要的发现）：端口契约 `ExecuteOptions.maxRows` 的意图是「驱动到量即停、`truncatedByDriver` 置位」，但只有 Oracle 做了（`oracledb` `maxRows: n+1`）；MySQL `conn.query / execute`、PostgreSQL `client.query()`、SQLite 子进程 `statement.all()` 都是全量进 Host 内存，再整体映射一遍，最后结果仓只收 1000 行。千万行的 `SELECT *`：服务器全量执行并把全部行发到 Host，Node 侧攒成几 GB 的数组，60 s 超时只是放弃等待，内存峰值已经发生。

用户的三个决定（2026-12-21）：**「下一页」= 追加到当前结果末尾，不要上一页**；**不做本地 SQLite 缓存**（追加模型下浏览器本来就放不下千万行，边界是内存不是磁盘）；单结果预算 **10 万行 / 64 MB**（全局 4×）；流式导出 **这轮一起做**。

落点：

| 层 | 文件 | 做了什么 |
|---|---|---|
| 契约 | `shared/contracts.ts` | `ResultsPreferences`（`fetchSize` 50–5000 默认 200、`maxRows` 1 千–100 万默认 10 万、`maxMb` 8–4096 默认 64）、`ResultProgress / ResultAppend / ResultFetchEvent`、`StatementReport.hasMore / continuation`、`ResultPage.hasMore / truncationReason`、`ExportStreamRequest / ExportStreamEvent / StreamExportFormat` |
| 端口 | `host/ports/connector.ts` | `RowsOutcome.cursor?: ResultCursor`（`fetch(count)` 最多 count 行、`hasMore`、`close()`；`kind: 'cursor' \| 'offset'`） |
| PostgreSQL | `adapters/postgres/connection.ts` | 纯读走 `DECLARE "dc_<hex>" NO SCROLL CURSOR FOR <sql>` + `FETCH n+1`：后端状态是 `I` 就自己 `BEGIN`、关游标时 `ROLLBACK`（并把 `#inTransaction` 置回 false），用户事务里只 `CLOSE`；切了就留着游标，多出的那一行作为 pending 留给下一批；`EXPLAIN / SHOW` 等被解析器拒绝（42601 / 0A000）走原路 |
| MySQL | `adapters/mysql/connection.ts` | 纯读包成 `SELECT * FROM (<sql>) AS dc_limit LIMIT n+1`（1064 / 1149 走原路）；续取是 `LIMIT n+1 OFFSET m` 重查，同一条连接，`kind: 'offset'` |
| SQLite | `adapters/sqlite/runner.ts` `process.ts` `connection.ts` | 子进程 `iterate()` 惰性读到位即停；新增 `cursorOpen / cursorFetch / cursorClose` IPC，语句保留 mid-iteration（pending 保留原始 record），同一连接来新语句先重置游标（SQLite 对同表读写有 LOCKED）；`DC_CURSOR_CLOSED` → `database/result-source-closed` |
| Oracle | `adapters/oracle/connection.ts` | 纯读 `resultSet: true`，首批 `getRows(n+1)`，续取 `getRows(count)`（pending 行先出，不重取），结束即 `close()` |
| Domain | `domain/result-sources.ts`（新）、`runner.ts`、`result-store.ts`、`runs.ts`、`export-writer.ts`（新）、`service.ts`、`agent.ts` | `ResultSources` 保管每个结果的游标与运行连接的 release：`attach / hold / fetchMore / fetchAll / release / releaseRun / sweepIdle / closeAll`，最后一个游标关闭即 `release('clean')`，闲置 5 分钟清扫；runner 在 `statement/completed` 上报 `hasMore / continuation`，run 结束时有开着的游标就把 release 交给登记处、否则照常；`#account` 区分 `storeCut / driverCut`——能续取的切不再算 `truncated`；`RunRunner.stream` 是流式导出的唯一驱动读取（守住「没有第二条路」）；`RunRegistry` 记下运行的 database；service 读 `preferences.results` 定每次取回与预算（无提供者时仍 1000 行 / 8 MB），`resultPage / resultFetchMore / resultFetchAll / releaseResult / releaseResults / exportStream`；表数据网格的读、Agent 的读读完即释放游标 |
| 存储 | `storage/spec.ts` `repositories.ts` | `preferences.results` 节，`resultsOptions / saveResultsOptions` |
| Remote | `remote/controller.ts`、`client/remote/database.ts` | `resultFetchMore`、`fetchResults`（stream）、`releaseResult / releaseResults`、`resultsOptions / saveResultsOptions`、`exportStream`（stream）；结果仓 TTL 30 分钟、硬顶 100 万行 / 4 GB |
| Client | `stores/results.ts`、`views/DataGrid.tsx`、`views/VirtualTable.tsx`、`stores/preferences.ts`、`page/SettingsSection.tsx`、`page/ResultTabs.tsx` | tab 带 `hasMore / continuation / fetchingAll / sourceNotice`；`fetchNext`（取一批 → 从结果仓读回游标之后的行）、`fetchAll`（跟 `fetchResults` 流逐批读回，可被 signal 停止）、`drain`（只读结果仓，排序 / 过滤用）；新 run 替换、关 tab、清空都通知 Host 释放；网格页脚「还有更多 · 下一页 · 查看全部」、按偏移续取的引擎显示「翻页会重查」提示（悬停有解释）、进度 + 停止、源已关闭提示；`onEndReached` 滚到底自动追加；设置页「结果集」节（每次取回下拉、两个上限输入框，blur / Enter 提交并钳到范围）；导出菜单「流式导出（整表）」组，`base64Bytes` → `BlobPart[]` → 一次 Blob 下载 |

## 第十四轮：证据

- `npm run verify` 全绿：node **437**（430 过、7 skip = OB-Oracle）+ vitest **26**；`check-boundaries` OK；`check-manifest` OK（`index.js` 3,095,614 B 在预警线之上）。
- 新增测试：`test/adapters/cap.test.ts` 4（包装 / 游标语句与拒绝分类，纯函数）；`sqlite.test.ts` 的止读 + 续取（含「新语句重置游标 → result-source-closed」）；`postgres.test.ts`、`mysql.test.ts` 各一条（限真实实例，本机 PG 14 / PG 17 / MySQL 8 都在线，通过）；`test/host/result-sources.test.ts` 7；`runner.test.ts` +3；`test/host/continuation.test.ts` 5；`test/host/export-stream.test.ts` 4；`storage.test.ts` +1；`stores.test.ts` +3；`data-grid-continue.test.tsx` 3（jsdom）；`remote-descriptors.test.ts` 自动核对 7 个新 Remote。
- 预算改动：`sqlite-runner.js` 4 → 8 KiB（游标 IPC）。

## 第十四轮：发现（已回写设计）

69. **「驱动边读边记账」此前只有 Oracle 做到**：设计 §8 的原话是对的，实现欠债三个引擎；现在 `truncatedByDriver` 在四个引擎上都是真的，千万行的表只读 `maxRows + 1` 行。
70. **能续取的切不算截断**：`truncated` 从此只表示「撞到预算」，`hasMore` 表示「源还有」；Agent 道路没有续取，驱动切了仍是 `truncated`（并修掉 `AgentResultRows.truncated` 只看结果仓、漏掉驱动切的旧不一致）。
71. **游标续取不能多取一行**：首批 `FETCH n+1` 多出的那一行必须作为 pending 留给下一批，下一批只再取 `count` 行——PG 与 Oracle 的第一版都多取了 `count + 1`，丢了一行（PG 14 / 17 实测抓到）；SQLite 的 pending 必须是原始 record 而不是映射后的单元格。
72. **PG 自己开的事务块要自己撤标记**：`refresh()` 的语义是「见过开着的就不因状态变 I 而撤」，游标的块回滚后 `inTransaction()` 仍为 true；现在关游标时一并置回 false（块是游标的，期间连接上没跑过别的语句）。
73. **「没有第二条路」守住**：流式导出第一版在 service 里直接 `leased.connection.execute`，被 `test/regressions/p0.test.ts` 的源码扫描抓到；改为 `RunRunner.stream`（语句一次 + 游标逐批，finally 关游标），service 只做策略 / 写文件 / 发事件。
74. **MySQL KILL 后线程从列表消失是异步的**：`mysql.test.ts` 那条断言偶发红，改为最多等 3 s 轮询。
75. **客户端读回要越过 `nextCursor = null`**：续取的行加在结果仓里、tab 的 `nextCursor` 已经是 null；`loadMore` 在游标为空时从 `rows.length` 起读，`drainPages` 以「行数没涨」为停止条件。

### 复核补漏（用户问「还有遗漏项吗」之后，2026-12-21）

76. **租约事务里的游标会被 COMMIT / ROLLBACK 带走（PG）**：游标留在用户的托管事务里，事务一结束 PG 自动销毁游标，再「下一页」原来是红色的 `34000`；现在 `34000 / 25P02` 映射成 `database/result-source-closed`，客户端显示「结果源已关闭」提示（PG 14 / 17 实测）。
77. **`RunRegistry.sweep()` 从来没人调用**：运行状态表只增不减，本轮又加了 `database` 表；接进 30 秒清扫（30 分钟，与结果仓 TTL 一致）。
78. **「导出 → 全部」的语义一度被改掉**：它走 `fetchAll`，会先把源一路取到预算（10 万行）再导、文件仍是截断的；改回 `drain`（导出已取回的全部行，与以前一致），「整表」只走流式导出那一组，菜单文案改为「导出已取回的全部行」。
79. **插件详情页 `docs/DETAIL.md` 没有 M4 一条**，且仍写「有界结果仓（1000 行 / 8 MB）」：补了 M4 条目（止读 / 续取 / 流式导出 + 编辑器与网格各项），README 的 M4 状态行同步到第十四轮。
80. **Oracle 的 `resultSet` 路径原本没有对真实实例测过**：本机 Oracle 其实在线（之前几轮 10 条全绿），补了一条止读 + 续取用例（`CONNECT BY LEVEL` 5 行，首批 2、续取 2 + 1、读满不留游标、连接照常可用）。顺带发现被杀掉的一次 verify 在 Oracle 里留下了 `DC_PLAN` 残表，重跑计划测试即清理。

未改、留给你定的两点：**结果仓 TTL 是固定的 30 分钟**（设计 D11 / R4 测试钉死不滑动——对着同一个结果连续续取超过 30 分钟会 `result-expired`，要重新执行；改成读写即续期是一行改动 + 调一个测试）；**锁读（`SELECT … FOR UPDATE`）与非普通读仍走缓冲路径**（止读只包普通读；锁大表的场景罕见，但理论上仍会全量进内存）。

### 用户看过页面后的反馈（2026-12-21 晚）

81. **按钮改名**（用户决定）：「继续取回」→「下一页」，「全部取回」→「查看全部」。行为不变——仍是追加到当前结果末尾、没有上一页。locale、代码注释、各文档与测试标题同步；数据钩子（`data-dc-grid-fetch-next / fetch-all`）与方法名（`fetchNext / fetchAll`）不动。
82. **「按偏移重查」看不懂，也不可点**：它本来只是提示。含义是 MySQL / OB-MySQL 没有可暂停的游标，「下一页」是带着 OFFSET 重新执行同一条 SQL。文案改为「翻页会重查」，悬停说明后果（页码越深越慢；没有 ORDER BY 时可能重复或漏行；加 ORDER BY 可避免）。
83. **「还有更多」能否显示总条数**：现在**不查总数**——驱动多取 1 行判断「还有」，零额外开销。要显示总条数必须额外跑一次 `SELECT COUNT(*)`：大表上是全表扫描（与止读的初衷相反），带副作用函数的 SQL 会执行两次，非确定性查询的总数与实际行数也可能对不上。三个去向等你定：**A** 保持现状；**B** 设置项「显示总行数（先执行 COUNT）」默认关，开了页脚显示「已取回 200 / 12,345 行」、查看全部有精确进度（Host 加一层 COUNT 包装 + 测试）；**C** 只在表详情的「数据」tab 用统计信息的估算行数（适配器已有 `rowsEstimate`：MySQL `TABLE_ROWS`、Oracle `NUM_ROWS`、PG `reltuples`；零开销但不精确，SQLite 没有，PG 没 ANALYZE 过的表没有估算（适配器把负值略掉））。**DBeaver 的做法**是第四条 **D**：默认不查、页脚放一个「计算总行数」按钮，点了才跑 `COUNT(*)` 并把数字显示在旁边（[DBeaver 文档 · Result set navigation](https://dbeaver.com/docs/dbeaver/Navigation/)）——不点不付代价，点了是精确值；代价是一个新 Remote + runner 的一条计数道路 + 四方言的 `SELECT COUNT(*) FROM (<sql>)` 包装拒绝分类，约 150–200 行 + 测试。建议 D（或 D + C）。
84. **`index.js` 拆分记为待办**（用户：后面看是否优化整体架构时一并处理）——见文末「待办：`index.js` 拆分」。
85. **点「下一页」报 `client api: database/resultFetchMore expected 3 argument(s), got 2`**（用户重启后实测）：DSH 的 Gateway 按位置绑定参数、**拒绝短参数表**——controller 里标成可选的 `count` 在线上仍是一个位置，调用点 `api.resultFetchMore(runId, resultId)` 少传一个就死，而 store 测试用的是假 api，永远发现不了。修：调用点显式传 `undefined`（Host 侧 `count ?? 每次取回`）；`DatabaseApi` 里 6 个 `?:` 可选参数改成 `… | undefined` 的必填类型，让编译器守每个调用点；`remote-descriptors.test.ts` 加一条静态检查——用 TS AST 扫 `src/client` 下所有 `api.<method>(…)` 的实参个数，必须等于描述符声明的参数个数（流式再 +1 个 signal），先红后绿。

改完 `npm run verify` 全绿：node **437**（430 过 + 7 skip）+ 组件 **26**；build / boundaries / manifest OK。`client.js` **812,458 B**（文案变长 + 85 的修复），`index.js` 3,095,614 B 与上一轮一样大（Host 源码只动了注释，不进包）。已 stage（SHA-256 前 12 位：`client.js` `AD4E6A6B9A2E`、`index.js` `3CC77A7F7762`）。81–82、85 只动了客户端，**不需要**再重启 DSH——刷新页面一次即可；Host 半边仍是你上次重启时装的那份。

## 第十四轮：待办（**重启 DSH** 后页面刷新一次再验证——Host 半边变了）

1. **重启 DSH**（本轮改了 Host 半边），刷新页面。设置页底部应多出「结果集」一节：每次取回 200 行、单结果行数上限 100000、单结果大小上限 64。
2. 对一张大表跑 `SELECT *`（本机 MySQL 的任意大表，或 `SELECT * FROM generate_series(1, 1000000)`）：应很快出前 200 行，页脚「已取回 200 行 · 还有更多 · 下一页 · 查看全部」；MySQL 连接上还应有「翻页会重查」提示（悬停有解释）。
3. 点「下一页」→ 行数增加一批；滚到底 → 自动追加；点「查看全部」→ 页脚「正在取回… 已取回 N 行 · 停止」，点停止后停在当前行数、「还有更多」仍在。
4. 把行数上限改成 1000（设置页，Enter 提交）后再跑同一查询，「查看全部」应停在 1000 行并显示 ⚠ 已截断。
5. 导出菜单多出「流式导出（整表，不受上限限制）」：选 CSV → 「正在导出… 已写入 N 行 · X MB · 取消导出」→ 完成后下载 `export-<时间>.csv`，Excel 打开中文不乱码；选 INSERT 先问表名。
6. 开着结果 5 分钟不动再点「下一页」：提示「结果源已关闭，重新执行」（连接已归还）；关掉结果 tab 或跑新查询后，Host 侧该连接应已关闭（MySQL 可在会话列表里看）。

## 待办：`index.js` 拆分（用户 2026-12-21 记录，后续评估整体架构时处理）

**现状**：`lib/index.js` 3,095,614 B——上限 3,276,800 B（3,200 KiB），预警线 3,072,000 B（3,000 KiB）已经过了，`check-manifest` 硬检查。构建是 esbuild `bundle: true`、**不压缩**，只把 `@deepseek-ai/*` 与 `zod` 留在外部（profile 里有副本），四个驱动全打在里面（`mysql2` 打进来的原因：profile 没有它的副本，见 `scripts/build.mjs`）。

| 来源 | 字节 | 占比 |
|---|---|---|
| `oracledb`（只有 JS 侧；原生 `.node` 运行时另加载） | 1,060,997 | 34.3% |
| `mysql2` | 618,520 | 20.0% |
| `iconv-lite`（`mysql2` 的字符集表） | 551,773 | 17.8% |
| 插件自己的 `src/` | 348,791 | 11.3% |
| `aws-ssl-profiles`（`mysql2` 带入） | 185,318 | 6.0% |
| `pg` + `pg-*` | ≈ 140,000 | ≈ 4.5% |
| `sql-escaper`、`long` 等 | 其余 | |

（数字来自 esbuild metafile 的 `bytesInOutput`，2026-12-21。）

**候选方向**（都未决定，供评估整体架构时取舍）：

1. **压缩**：`minify: true` 实测 1,773,394 B（−43%），sourcemap 仍可生成。最省事；代价是 Host 堆栈要靠 sourcemap 读，且压缩会改掉函数 / 类名——Typert 的 Remote 元数据是否依赖它们**未核实**，要做就得回归一遍。
2. **驱动外置**：`mysql2 / pg / oracledb` 改为 external，随插件的 `node_modules` 走（`dependencies` 已声明；纯 JS 驱动 `install_bundle` 不触发 build script，`oracledb` 的原生二进制另说）。bundle 只剩 `src/` 约 350 KB；要先确认 DSH profile 的模块解析能从插件目录找到 `node_modules`。
3. **按引擎惰性加载 / 分块**：适配器改为首次连接时 `import()`，esbuild `splitting` 切成多个文件。解决的是 Host 启动时同步求值 3 MB 的时间，总量不变；`files` 要列全 `lib/`。
4. **真正的拆包**（总体设计 §3「拆包」行：`adapters/oracle` → 独立包）：架构改动最大，依赖方向已单向，等整体架构评估一起做。

**约束**：DSH 从包的 `exports` 加载 `lib/index.js`；`tools.js` 与 `index.js` 是两份独立产物（M2 发现：Domain 类身份不跨 bundle）；`lib/client.js` 的 `require("mysql2")` 被 `check-manifest` 禁止。
