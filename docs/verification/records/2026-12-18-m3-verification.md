> **历史记录** · 原文件 `docs/数据库管理插件-M3验证记录.md`（数据库管理插件 — M3 验证记录）· 首次提交 2026-12-18 · 状态：验证记录（已完成）
> 本文冻结，不再更新；当前契约见 [发布验证流程](../release-verification.md)。索引：[设计记录](../../design/README.md) · [验证记录](../README.md)。

> **历史文档（v1 / 0.2.0-m4）**：仅记录当时的架构、功能与验证，不是 v2 的规范或接口依据。v2 以 README.md 与 [架构改造方案](./dsh-data-center-架构改造方案.md) 为准。

# 数据库管理插件 — M3 验证记录

对应 [总体设计 v0.4 §14 M3](数据库管理插件-总体设计.md)（管理与编辑，首发版：表数据人工编辑、库作用域、存储过程 / 会话管理 / 导出 / 计划树、Oracle 与 OceanBase-MySQL）。本记录按轮次追加；每轮写明用户诉求、落点、验证证据与发现。前置 [M2 记录](数据库管理插件-M2验证记录.md)。

## 状态

| 项 | 状态 |
|---|---|
| **第一轮（2026-12-18）库作用域（D20）**：SQL 标签的库下拉、`/db <连接> <库>` 与分组选择器、AI 面板的库下拉、`SessionBinding.database`、运行器按库开连接 | ✅ 代码完成并回写设计 D20，187/187；诉求、落点与发现见 [M2 记录发现 32–33](数据库管理插件-M2验证记录.md)（当时记在 M2 文档里）。⏳ 待用户重启后实测 |
| **第二轮（2026-12-18）表数据人工编辑（D17）**：表详情的「数据」分区（可编辑网格）、Host 的 `readTableRows / previewTableEdit / applyTableEdit`、参数化执行通道、唯一键确认、预览摘要、单事务应用 + 乐观冲突回滚 | ✅ 代码完成：typecheck、测试 **209/209**（新增 22 条：Domain 5、Host 7、Client 6、适配器集成 2 + 单元断言、browse 1），build/stage/check 全绿，已 `set_plugin`；MySQL 8.4 / PostgreSQL 14 / 17 的 Docker 实例都跑过真实的「读 → 预览 → 参数化应用 → 旧值不再匹配」。⏳ **运行期待用户重启 DSH 验证** |
| **第三轮（2026-12-18）主连接 + 只读对比连接，`@` 选连接、`/db` 移除（D21）**：composer 的 `@<connection>[/<database>]` 来源（DSH `inputTriggers`）、绑定集合（primary / comparison，各自的库）、工具的 `target` 参数、对比连接驱动层强制只读、面板上的对比连接芯片 | ✅ 代码完成：typecheck、测试 **214/214**（新增：绑定集合与恢复、`target` 解析 / 拒绝 / 只读强制 / stale、`@` 来源的候选与 pick、ai store 的对比行），build/stage/check 全绿，已 `set_plugin`；⏳ **运行期待用户重启 DSH 验证**（`@` 菜单是浏览器半边的真实交互，Node 里只能测纯函数） |
| **第四轮（2026-12-19）托管事务 UX（D12）、会话管理、存储过程**：工具栏「自动提交 / 提交 / 回滚」、每标签一个事务租约、运行留在钉住的连接上、关闭标签先问提交还是回滚、空闲超时回滚经 `watch` 流到达；会话列表「结束会话」（MySQL `KILL` / PG `pg_terminate_backend`）；库详情「过程」分区 + 源码查看；`db_inspect` 新增 `routines` 动作 | ✅ 代码完成：typecheck、测试 **235/235**（新增 21 条：TxManager 的查找 / 流式租约 / 丢弃 / 事件 4、service 的事务 / 租约上的运行 / 拒绝 / 取消 / 事件 / kill / 过程 7、客户端镜像 4、MySQL / PostgreSQL 集成 4、`db_inspect routines` 断言），build/stage/check 全绿，Host 半边已在运行中的 DSH 里重载（诊断 12:44:35）；⏳ **浏览器半边待用户刷新页面验证** |
| **第五轮（2026-12-19）导出、计划树**：结果区的「导出 ▾」把整个有界结果写成 CSV / JSON / Markdown / INSERT 语句（INSERT 按引擎引用，先问表名）；工具栏「EXPLAIN / EXPLAIN ANALYZE」→ `explainManual`（一条语句；估计计划接受读写，ANALYZE 只接受普通读）→ 结果区新增「计划」tab：精简树（操作 / 表 / 索引 / 行 / 成本）+ 涉及的表 + 计划原文 | ✅ 代码完成：typecheck、测试 **245/245**（新增 10 条：导出器 5、结果仓的计划 tab / `fetchAll` 2、`explainManual` 1、计划视图的纯函数 2），build/stage/check 全绿（边界检查加了 `client/exporters`），Host 半边已重载（诊断 12:56:17）；⏳ **浏览器半边待用户刷新页面验证** |
| **第六轮（2026-12-19）SQLite 适配器**（`sqlite+native`，首发五种规格之一）：每条连接一个子进程跑 `node:sqlite`（取消 = 杀进程再拉起），BigInt 保真、二进制 `hex:`、`PRAGMA` / `sqlite_master` 元数据、`EXPLAIN QUERY PLAN`、事务真值取 runner 的 `isTransaction`；连接表单对 SQLite 只问「数据库文件」 | ✅ 代码完成：typecheck、测试 **255/255**（新增 10 条：适配器集成 8 条——始终运行，无需服务器；连接规则 2 条），build 多出 `lib/sqlite-runner.js`（2.7 KB）并用 DSH 自带的 Electron 以 Node 模式 fork 验证通过（SQLite 3.54.1），stage/check 全绿，Host 半边已重载；⏳ **表单与运行待用户刷新页面验证** |
| **第七轮（2026-12-19）Oracle 适配器**（`oracle+native`）：node-oracledb 6.10 Thin 模式打进 Host bundle（2.9 MB），取消 = `break()`，NUMBER 走 `fetchAsString` 保真、日期由 JS Date 按本地时钟格式化到毫秒、RAW / BLOB `hex:`、CLOB 文本；`ALL_*` 视图按 owner（schema）读元数据，`DBMS_METADATA.GET_DDL` 取 DDL，`ALL_OBJECTS` / `ALL_SOURCE` 列过程与源码；`EXPLAIN PLAN` + `DBMS_XPLAN.DISPLAY` / 实跑 + `DISPLAY_CURSOR`；`V$SESSION` 列会话、`ALTER SYSTEM KILL SESSION`；连接的 `database` 字段 = 服务名 | ✅ 代码完成：typecheck、测试 **264/264**（新增 9 条：Oracle 集成 8 条 + 切分器 `/` 修复与规则断言），对 Docker `gvenzl/oracle-free:23-slim`（26ai Free，23.0.0.0.0）实测全通；用 DSH 自带 Electron 44.11.5 以 Node 模式加载 oracledb Thin 连通验证；bundle 2.9 MB；Host 半边已重载；⏳ **表单与运行待用户刷新页面验证** |
| **第八轮（2026-12-19）OceanBase-MySQL 对真实实例验证**（`mysql+oceanbase`）：复用 MySQL 适配器的口味路径，对 Docker `oceanbase/oceanbase-ce`（4.4.2.1，MySQL 模式）实测：`ob_version()` 过版本门禁、`EXPLAIN FORMAT=JSON` 按行拆开的文本、会话走 `PROCESSLIST` 回退、`KILL QUERY`、事务缓存（无 `innodb_trx`）、只读会话、元数据 / DDL / 过程；修了两处口味差异与一处两族共有的缺口 | ✅ 代码完成：typecheck、测试 **269/269**（新增 OB 集成 5 条 + 计划摘要 / 文本协议断言），Host 半边已重载；⏳ **运行待用户在 OB 连接上验证** |
| **第九轮（2026-12-19）M3 收口**：支持矩阵（五种规格逐项的能力与限制，依据全部来自在线集成测试）、DBeaver 常用功能对照、包版本 `0.2.0-m3`；退出标准逐条核对 | ✅ 文档完成，`npm run verify` 全绿；⏳ 第四至八轮的运行时实测仍待用户逐条验证（下面"待办"各轮） |
| **第十轮（2026-12-19）首次真实建连暴露的回归**：D21 的绑定行键 `<sessionId>::<connectionId>` 被 DSH 的 per-record 存储拒绝（键必须是 `[a-zA-Z0-9_-]+`），建完连接后工作台会话打不开 | ✅ `bindingKey` 改为转义后的 `<sessionId>__<connectionId>`；存储层有了执行 DSH 键规则的假存储域与首批测试（`test/host/storage.test.ts`），内存绑定假存储同样校验；typecheck / 测试 **274/274** / build / check 全绿；Host 半边已重载（诊断 13:57:33），且 staged bundle 在 **真实的** per-record 单元上走过用户路径（探针见下）；⏳ **用户刷新页面后复测** |
| **第十一轮（2026-12-19）用户实测反馈三条**：连接面板底部三个按钮去掉；编辑区记住上次的样子（`preferences.editor` + 两个新 Remote），首进不预置示例 SQL；允许全部关闭标签 | ✅ typecheck / 测试 **280/280** / build / check 全绿（`check-manifest` 新增补丁残留规则），已 stage，Host 半边已重载；顺手修掉工具栏两个字面量 `+`；⏳ **浏览器半边待用户刷新页面验证** |
| **第十二轮（2026-12-20）用户实测反馈：进页面不自动选连接，选中即连接**：工具栏下拉停在「选择连接…」，所有连接初始都是未连接；在下拉里选一条（或左键点一行、保存一条连接）就自动连接，不再需要右键 | ✅ typecheck / 测试 **282/282** / build / check 全绿（OceanBase 容器重启后崩溃循环，已重建），已 stage，Host 半边已重载；⏳ **浏览器半边待用户刷新页面验证** |
| 退出标准（节选）："编辑只对可稳定定位行开放并走预览/事务" | ✅ 规则在 Host（`assessTableEditability` + `previewDigest` + `applyTableEditPreview`），单测覆盖无键 / 可空唯一键 / 未确认 / 只读连接 / 非 owner / 过期摘要 / 0 行与 2 行冲突；⏳ UI 路径待实测 |

## 第二轮：诉求 → 落点（D17）

| 诉求 | 落点 |
|---|---|
| 先判定行身份：主键优先；否则只接受 owner 明确确认、真实唯一且键列全非空的候选键；无键表只读 | `domain/table-edit.ts` 的 `editMetadataOf(description, confirmedKey?)`：只收真实列、全列的完整唯一索引为候选（前缀 / 部分索引、函数键部位跳过），`confirmedByOwner` 只在请求的 `confirmedKey` 与候选完全一致时为真；`assessTableEditability` 决定 `primary-key / confirmed-unique / 不可编辑原因`。Client 的 `rowLocatorOf` 是同一规则的展示半边（列出候选、要求确认），Host 才是裁判 |
| 变更值全部参数化；UPDATE / DELETE 以原行全部列做乐观匹配 | `buildTableEditPreview` 生成 `UPDATE … SET c = ? WHERE 全列 = ?` / `DELETE … WHERE 全列 = ?` / `INSERT … VALUES (?)`，值只进 `params`；`ExecuteOptions.params` 是新的参数通道（用户 SQL 的切片从不带参数），`RunRunner.executeEdit` 是编辑语句唯一的出口（"no second road" 回归测试仍成立） |
| 先预览，再在一个事务里应用；影响行数不为 1 即冲突回滚 | `DatabaseService.previewTableEdit` 返回 `TableEditPreview`（语句 + 参数 + `digest`）；`applyTableEdit` **重新派生预览**（metadata 重读）并要求 `req.previewDigest` 与之一致（否则 `database/edit-stale`），再由 `applyTableEditPreview` 在 `TxManager` 的一笔 `table-edit` 租约里逐条执行，任何一条影响行数 ≠ 1 → `database/edit-conflict`（附 `index`）并整批回滚 |
| 连接只读时不能编辑；非 owner 不能编辑 | 两个入口都 `requireOwner`；`capabilities.readOnly` → `database/policy-denied`（`readOnly: true`） |
| 编辑网格：双击改单元格、标记删除、插入行、预览、应用 | `page/TableDataView.tsx`（表详情的新「数据」分区，表默认打开这一页）：工具栏 ＋ 插入行 / 放弃更改 / 预览更改 / 应用 / ⟳；行首标记点击 = 标记删除（新行则直接移除）；改动的格子高亮；键列与生成列锁定；预览面板逐条列出语句与参数；冲突 / 过期 / 只读 / 需确认唯一键各有本地化文案 |
| 网格的数据来源仍是唯一执行路径 | `readTableRows` 内部走 `runManual`（`SELECT * FROM db.table LIMIT 200`，`shared/identifiers.ts` 的 `tableRowsSql`）并从结果仓取第一页，以「列 → 值」对象返回；Host 的 `onEvent` 不向浏览器广播，所以结果区不会多出 tab |
| 状态镜像 | `stores/table-edit.ts`：每个打开的表一个会话（`rows` 现值、`originals` 原值、`deleted` 标记、`confirmedKey`、`preview`、`error`、`applied`）；`operationsOf` 把差异变成 Host 要的 `EditOperation[]`（插入行省略留空的 auto_increment / 生成列；全空的新行不算更改）；`parseCellInput` 按被替换值的类型解析输入（`NULL` → null，数字 / 布尔列要合法字面量）；连接断开 / 编辑 / 删除即丢弃会话 |

## 发现（已回写设计）

1. **参数通道是适配器层的新能力**：`ExecuteOptions.params?: readonly unknown[]`。MySQL 走 `conn.execute(sql, values)`（二进制协议，与既有事实一致），PostgreSQL 走 `extended` 协议并带 `values`（服务端按列推断参数类型：integer / numeric / bytea / jsonb / boolean 都在 Docker 上验证通过）。用户 SQL 的切片永远不带参数。
2. **MySQL 的 JSON 列在 `=` 比较里不会把字符串参数转成 JSON**（`prototype/s0/scripts/probe-mysql-edit-where.mjs`：`doc = ?` → 0 行，`doc = CAST(? AS JSON)` → 1 行；其它类型——INT / DECIMAL / DATETIME / VARBINARY(Buffer) ——都能直接匹配）。Domain 的 `bindAs` 只对 MySQL 的 `json` 类型列在 WHERE 里包 `CAST(? AS JSON)`；赋值（SET / INSERT）由 MySQL 隐式转换，不包。
3. **PostgreSQL 的 json / jsonb 与数组列被 `pg` 解析成 JS 值**，`toCell` 原来会 `String(value)` 成 `[object Object]`（结果网格里也一直是错的）。现在 `toCell(value, oid)`：按 OID 114 / 3802 保留 JSON 文本，数组列用 PostgreSQL 数组字面量（`pgArrayLiteral`：`{a,"b c","x,y"}`，含 `, { } " \ ` 空格、空串、`NULL` 的元素加引号），这样 `col = $1` 能把值原样绑回去；MySQL 的 `toCell` 对 JSON 列（mysql2 解析成对象）同样 `JSON.stringify`。
4. **前缀 / 部分唯一索引不是行标识**：`IndexObject.partial`（MySQL `STATISTICS.SUB_PART`，PostgreSQL `pg_index.indpred`），`deriveRowIdentity` 与 `editMetadataOf` 都跳过——`UNIQUE(code(5))` 或 `… WHERE code IS NOT NULL` 唯一只在那一部分里成立。
5. **生成列 / identity 列不可写**（`isGeneratedColumn`：MySQL `VIRTUAL/STORED GENERATED`、PostgreSQL `generated … as identity / STORED GENERATED`），但它们是用户看到的行的一部分，仍参与乐观 WHERE；插入时留空的 auto_increment / 生成列由 Client 省略（否则 `edit-key-null`）。
6. **"no second road" 回归测试要求只有 runner 调 `Connection.execute`**：编辑语句经 `RunRunner.executeEdit` 离开（它把 `hex:` 解成 Buffer 绑回去、把结果集当成错误），service 里的执行器只调它。
7. **租约 owner 多了一种**：`TxOwner = EditorTabOwner | { kind: 'table-edit'; editId }`；`TxManager.begin(owner, connectionId, database?)` 带库打开连接——PostgreSQL 的目录按库，表名不能带库限定，只能把连接开到那个库里。
8. **预览摘要 `digest`**（sha256 over engine · 限定表名 · 定位键 · 每条语句的 operation/sql/params）：apply 时 Host 重新派生预览并比对，改过的编辑、变过的表结构都会 `database/edit-stale`（新错误码，§11 已加）。这与 AI 路径的 `approval-stale` 同一思路，但这里是 owner 自己的预览，不涉及审批卡。
9. **「查看数据」在 PostgreSQL 上原本是坏的**：它拼出 `"db"."schema"."table"` 三段名，PostgreSQL 不接受。现在两处都用共享的 `tableRowsSql`（MySQL 带库前缀，其它引擎只带 schema）并以 `database` 参数打开运行连接。顺手修掉的既有 bug。
10. **网格一次只取 200 行**（`TABLE_ROWS_PAGE`，DBeaver 的默认 fetch size），Host 再以自己的 `maxRows` 封顶；截断有提示。没有分页、过滤、排序——留给后续轮次；超过 200 行的表只能编辑加载到的那部分。
11. **值的往返规则**：`parseCellInput` 按被替换值的类型——原值是字符串或 NULL 就原样当文本（空串就是空串，`NULL` 才是空值）；原值是数字就要求合法数字（空 = NULL）；原值是布尔接受 `true/false/1/0/t/f/yes/no/是/否`。MySQL 的 BIGINT / DECIMAL / 日期以字符串回来、以字符串绑回，服务端精确比较。
12. **限制**：PostgreSQL 数组列现在能匹配，但几何类型、`money`、自定义类型未验证（匹配不上会表现为 `edit-conflict`，安全但不可用）；`bit` 列以 `hex:` 回 Buffer；编辑只覆盖加载到的那 200 行。

## 待办（用户重启 DSH 后验证）

1. 打开 `local84` → 双击一个库 → 点一张**有主键**的表：默认落在「数据」分区，列出前 200 行；工具栏有 ＋ 插入行 / 放弃更改 / 预览更改 / 应用。
2. 双击一个非键单元格改值 → 该格高亮、状态行显示「1 行有更改」；点「预览更改」→ 面板列出 `UPDATE \`db\`.\`table\` SET … WHERE 全列…` 与参数；点「应用」→ 网格刷新为新值，状态行显示「已应用 1 条语句」。到别处（如 `SELECT`）确认库里确实变了。
3. 点行首数字标记删除一行，再点「＋ 插入行」填两格 → 预览应列出 DELETE 与 INSERT（auto_increment 的 id 留空即省略）→ 应用。
4. 改一格后不要应用，去另一个会话把这一行改掉，再回来应用 → 应报「有行在预览之后被修改或删除，本次更改已全部回滚」，网格保留你的更改。
5. 一张**没有主键但有唯一键**的表：分区顶部提示确认唯一键，未确认前所有格子只读；点「使用唯一键（…）」后可编辑，预览的 WHERE 以该键定位。
6. 一张没有主键也没有非空唯一键的表 / 视图：提示只能查看；把连接改成只读再试 → 「该连接是只读的」。
7. MySQL 上试一个 JSON 列的表（如 `{"k": 1}`）：改别的列并应用应成功（靠 `CAST(? AS JSON)` 匹配）；列里有 BLOB 的行也应能匹配。
8. 点头部的「查看数据」：PostgreSQL 连接上现在应正常落到结果 tab（之前三段名会报错）。

## 重启后实测（2026-12-18 16:07，用户反馈两条）

13. **「新对话」报 `client api: database/bindSession expected 3 argument(s), got 2`**：DSH 的浏览器网关（`dsh-api-gateway/src/client/index.ts` `prepareInvocation`）要求**实参数量与描述符声明的参数个数完全相等**（`undefined` 也算一个实参，只有 `cancellation` 的 AbortSignal 可以多一个）。第一轮给 `bindSession` 的描述符加了第三个参数 `database`，而 `AiSessions.open` 仍传两个 → 每次新建会话都在网关被拒。修法：调用处显式传 `null`（= 连接默认库）；`test/client/ai-store.test.ts` 的假 Remote 现在按同一规则校验实参数，这类失配以后在 Node 里就会被抓住。
14. **新建 PostgreSQL 连接报 `Credential "DC_DB_LOCAL_PASSWORD" is not configured`**：查盘——`storages/dsh_data_center/connections/` 里只有 `local84` 一条记录，`~/.dsh/.credentials.yaml` 当天没有写入、里面只有 `DC_DB_LOCAL84_PASSWORD`：新连接**从未保存成功、密码也从未存入**，也就是表单里的「密码」是空的（测试 / 保存时 Host 按 `passwordRef` 去凭据存储与环境变量取值，都没有）。行为本身正确，错的是文案：之前给的是 auth-failed 的通用提示「请核对主机和端口…」。改动：Host 的这个错误带 `field: 'password'`；表单在「密码」输入框下显示「凭据 {ref} 还没有值：在「密码」里填一次…或先设置环境变量 {ref}」并聚焦到密码框，测试结果行用同一句；密码框的占位符改为说明留空即读环境变量 `{ref}`。

⏳ 以上两处已 stage + `set_plugin`，待用户重启后复测：新建 PG 连接时填密码（或先设 `DC_DB_LOCAL_PASSWORD`）；AI 面板「新对话」应正常建会话并绑定。

15. **`/db` 在工作台里是多余的**（用户反馈："编辑区切换连接，旁边的 AI 会话就会切换，那还需要 `/db` 吗？"）。如实回答：工作台面板的会话在创建时就绑定、随工具栏的连接切换会话，`/db` 在那里确实没有必要；它服务的是**普通会话**（主视图里选了 DBA 预设、没有工具栏，`/db` 是唯一的绑定途径）和**收窄到一个库**（与面板的库下拉等价）。对已绑定的会话 `/db <另一连接>` 之前报"失败：不能切换连接"，现在改为一段指引（工具栏切换连接 / 新对话 / `/db <本连接> <库>`），命令描述与输入提示也写明了可选的库名；D15 不变（会话从不改指向另一连接，历史属于那条连接）。设计 §5.2 已改写。

## 第三轮：诉求 → 落点（D21）

用户追问的场景：同一系统的 sit / uat 两个测试库，"为什么 sit 正常、uat 很慢"，希望一个会话里 AI 能同时看两个库；并对交互提出要求——**不要命令**，选连接 / 选库要像选文件、选会话那样用 `@` 直接挑。

| 诉求 | 落点 |
|---|---|
| 一个会话能处理多个连接，但授权面不能因此失控 | **主连接 + 对比连接**：主连接仍只有一个（D15：从不换、可写、走审批）；对比连接由用户用 `@` 亲手加进会话的目标集合，**驱动层强制只读**（`ConnectionRegistry.open(…, { forceReadOnly: true })` → MySQL `SET SESSION TRANSACTION READ ONLY` / PostgreSQL `default_transaction_read_only`），`db_execute` 对它在 prepare 之前就拒绝（`database/policy-denied`，点名连接）。`target` 只接受会话绑定集合里某个连接的已保存名字，模型选不了用户没给它的服务器 |
| 不要 `/db` 这类命令；`@` 直接选连接 / 库 | `/db` 连同它的卡片、选择器、结果条一起移除。DSH 自带输入触发流水线（`dsh-client-ui-input-trigger`，`ctx.inputTriggers.registerSource(source)`，`ui-reference` 的 `@file` 与 `ui-plugin-manager` 的 `@plugin` 同一机制）：本包注册 `@` 来源 `dsh-data-center`（`stores/mention.ts`）——`candidates` 列出已保存连接（`drill: true`，Tab / 行尾箭头进入该连接的库；`header` 面包屑"连接 › 名字"），`onPick` 返回 `{ insert: ReferenceInsert }`（草稿里是 `@连接` / `@连接/库` 的引用 chip）并调 `addSessionConnection`；drill 返回 `{ text: '@名字/', continue: true }` 让菜单继续列库；`codec.serialize` 给模型的是带坐标的文本（连接名、引擎、地址、库，并说明用 `target` 指它）；`lexicon` 返回连接名让手敲的 `@名字` 也能被装饰。`dsh.client.inject` 加 `@deepseek-ai/dsh-client-ui-input-trigger`（与 ui-plugin-manager 一致） |
| 已绑定会话里的"切换"是什么 | 切换 = 换会话（工具栏连接下拉），不是改绑；`@另一连接` 在已绑定会话里 = **加为对比连接**，不是失败。面板工具栏下方把对比连接显示为 `@名字 ×` 芯片，× 调 `removeSessionConnection` |
| 绑定记录 | `SessionBinding.role: primary \| comparison`；`ai_sessions` 一行 = 会话 × 连接（键 `<sessionId>::<connectionId>`；**第十轮改为转义后的 `<sessionId>__<connectionId>`**，`::` 被 per-record 存储拒绝）；旧行（sessionId 为键、无 role）读作主连接；同一会话两行主连接时 `boundAt` 新的保留、另一行降为对比（`SessionBindings.restore`）。`SessionBindings` 新增 `add / remove / bindingsOf / resolveTarget(sessionId, target?, nameOf)`；`bind` 仍是"主连接只绑一次" |
| 工具 | 四个工具的 schema 都加可选 `target`（tool-schema 子集内，`additionalProperties: false` 的白名单同步）；`validateToolShape` 校验它是非空字符串；`AgentGateway.prepare` 先解析绑定（`#resolveBinding`）再开连接——不在集合里的名字在任何拨号之前被拒并列出现有目标；执行期 `#assertBound` 复核该绑定仍在且角色未变，否则 `approval-stale`；结果里的 `connection.role / readOnly` 告诉模型它看的是哪一类连接 |
| 人设 | `cordis.patch.yml` 的 persona 改写：主连接 + `@` 对比连接、`target` 的用法、对比连接只读、没绑定时请用户 `@` 一个 |

## 第三轮发现

16. **DSH 的 `@` 是一条可插拔的流水线**：`InputTriggerSource { trigger, name, candidates, onPick, header?, lexicon?, codec? … }`，pick 结果三种：`{ claim }`（命令）、`{ insert: ReferenceInsert }`（引用）、`{ text, continue? }`（纯文本，目录下钻用）。`@` 必须在空白之后才是触发字符（`activeAtToken` 的词边界规则），名字带空格要用 `@"名字"` 引用语法；`lexicon` 是同步热快照（返回 `undefined` 表示未预热），`candidates` 可异步。
17. **"只有全局 source 层"**（README 已知限制）：来源不能按会话遮蔽，所以 `@` 菜单在任何会话里都会出现连接分组——这是想要的（普通会话也能这样绑定），未绑定的会话里候选照常列出，pick 后由 Host 决定它成为主连接。
18. **浏览器网关的实参数规则**（发现 13）在新增 Remote 上同样适用：`setSessionDatabase` 加了第三个参数后，客户端显式传 `null`（= 主连接）；`addSessionConnection` 的 `database` 同理。
19. **`ai_sessions` 的旧记录不需要迁移**：per-record 布局下列出所有行即可，`restore` 去重并补 `role`；旧行留在盘上无害（下一次 `put` 用新键写主连接，旧行在下一次启动时按 `boundAt` 规则被覆盖或降级）。

## 待办（第三轮，重启后验证）

1. 工作台面板（已绑定会话）的 composer 里键入 `@`：菜单出现「连接」分组列出 `local84` 等（行尾有"主连接"标记），Tab 进入后列出该连接的库；选中一个库 → 草稿里出现 `@local84/app` 的 chip。
2. 在同一草稿里再 `@` 另一个连接（比如新建的 PG `local`）→ 面板工具栏下方出现 `@local` 芯片（只读）；发消息「对比 @local 和主连接的 orders 表结构」→ AI 应分别 `db_inspect describe`，工具卡上两个连接的结果都出现，且 PG 那边的 `connection.role` 是 `comparison`。
3. 让 AI 在对比连接上跑一条 `UPDATE`（`target: "local"`）→ 工具失败并说明对比连接只读；在主连接上照常走审批。
4. 点芯片上的 × → 对比连接移除；再让 AI 用它 → `invalid-request` 列出现有目标。
5. 主视图里新开一个会话、选「Database workbench」预设、`@local84` 发消息 → 该会话以 `local84` 为主连接，工具可用（这是 `/db` 原来唯一的用途，现在由 `@` 承担）。
6. `/` 菜单里不再有 `db`；输入 `/db` 回车会当作普通消息发给模型。

## 第四轮：诉求 → 落点（D12 事务 UX · 会话管理 · 存储过程）

设计 §14 的 M3 范围里还剩「存储过程、会话管理、导出、计划树、脚本与事务 UX」与 Oracle / OceanBase-MySQL / SQLite 三个规格；本轮做前三项（事务 UX、会话管理、存储过程），导出与计划树在第五轮，适配器在第六至八轮。

| 诉求 | 落点 |
|---|---|
| 工具栏的 `[自动提交][提交][回滚]`（草图 §4） | `TxManager` 新增 `txOf(owner) / list() / peek() / withLeaseIterable / discard / onEvent`；service 的 `beginTx / commitTx / rollbackTx / transactions / onTxEvent`；Remote 同名方法加 `watch` 流；客户端 `stores/transactions.ts`（租约镜像 + 每个标签的提交模式，不持久化）；`Toolbar.tsx` 的模式开关与 提交 / 回滚，`StatusBar` 的事务段，`EditorTabs` 关闭持有事务的标签时弹 提交 / 回滚 / 取消 |
| 一个 SQL 标签一个事务 | 规则在 `service.beginTx`（第二个 → `database/tx-busy`，`details.reason = already-holds-transaction`）；`TxManager` 保持通用——一个 owner 可以持多笔租约（表数据编辑的 owner 正是如此，R5 用例也依赖这一点） |
| 事务里的运行 | `runManual` 带 `tabId` 时查该标签的租约：另一连接 / 另一库 → `tx-busy`（`reason: other-connection / other-database`，附两边的连接或库）；脚本里的裸 `BEGIN/COMMIT` → `policy-denied`（`raw-transaction-control`，D12：它们有自己的脚本租约，不能叠在托管事务上）；执行经 `withLeaseIterable`（租约在整次运行期间 busy，同一标签的第二次运行排队），release 是空操作——提交 / 回滚由用户决定；取消 / 超时后 driver 状态 unknown → 运行结束后 `discard`（回滚 + 销毁连接，租约消失，`tx/destroyed`） |
| 手动模式的第一次运行开事务 | 客户端 `runSql`：手动模式且无租约时先 `beginTx(tabId, connectionId, database)`，失败则把错误显示在结果区、什么都不执行；之后的运行带 `tabId` 落在租约上 |
| 切回自动提交 | 先提交该标签持有的租约（DBeaver 的行为）；提交失败则保持手动模式，错误在状态栏 |
| 空闲超时 | service 每 30 s `sweepIdle()`（`txIdleMs` 默认 5 分钟），`tx/rolled-back` 经 `watch` 流到达，工具栏显示「事务已回滚」；刷新后 `transactions()` 回填镜像，提交模式回到自动 |
| 结束会话 | `SessionAdmin.kill(id)`：MySQL 文本协议 `KILL <id>`（id 校验为整数后拼入），PG `SELECT pg_terminate_backend($1)`；自己的浏览连接拒绝（`invalid-request`，列表里该行 `self: true` 且按钮置灰）；MySQL `ER_NO_SUCH_THREAD` → `object-not-found`，PG 返回 false 同样处理；Remote `killDbSession`；会话列表每行「结束会话」→ 确认框（写明会中断语句、回滚事务）→ 刷新列表 |
| 存储过程 | `MetadataReader.listProcedures(database) / getRoutineSource(ref)`：MySQL `information_schema.ROUTINES`（类型、返回类型、注释）+ `SHOW CREATE PROCEDURE/FUNCTION`（`Create Procedure` 列）；PG `pg_proc`（`prokind IN ('p','f')`，trigger / aggregate 不列）带 schema、`pg_get_function_result`、注释、语言 + `pg_get_functiondef`；`BrowseConnections.listProcedures / getRoutineSource`、Remote、库详情新增「过程」分区（名称 / 类型 / 返回 / 注释），点开看源码（可复制，PG 走侧连接读别的库）；`db_inspect` 新增 `routines` 动作（`scope.database` 必填，其余 action 不接受它） |
| `KILL` 的归类 | 分类器补 `KILL: maintain`（设置页的「维护操作」文案早已包含"结束会话"，之前却是 `other`） |

## 第四轮发现

20. **PostgreSQL 适配器的 `Client` 没有 `error` 监听器**：被 `pg_terminate_backend`、failover 或网络断开后，pg 会在空闲连接上 `emit('error')`，没有监听器就是 Host 进程的未捕获异常——集成测试一跑就炸出来。`dial` 现在 `client.on('error', () => undefined)`，丢失由下一次查询报告。mysql2 的 promise 连接自带错误处理，没有同类问题。
21. **`discard` 不能在租约 busy 时调用**：runner 的 release 回调在 `withLeaseIterable` 仍持有 busy 期间触发，`discard` 按规则拒绝（`tx-busy`）。改为 `#runOnLease`：记下 unknown，等 `withLeaseIterable` 退出（busy 归零）再 discard；运行本身照常以 `release: 'destroyed'` 结束，`tx/destroyed` 紧随其后。
22. **租约路径读能力不能走 `BrowseConnections.capabilities`**：没有持有浏览连接时它会开一条临时连接（开在连接的默认库），服务测试数连接时多出一条；改为 `TxManager.peek` 直接读钉住连接的能力，不多开连接。无租约路径照旧读运行连接自己的能力。
23. **「一个标签一个事务」放在 service 而不是 TxManager**：TxManager 的 R5 用例允许一个 owner 持有多笔租约（表数据编辑的 owner 就是这样），限制放错层会把它们打坏；TxManager 只管租约，"谁可以有几个"是领域规则。
24. **`watch` 流的实参**：描述符零参数、`cancellation: { parameter: 'signal' }`，客户端只多传一个 AbortSignal——符合网关的实参数规则（发现 13）。流断了（Host 重载、传输断开）客户端 2 s 后重开；每个事件都带完整快照，所以不需要重放，`transactions()` 只在启动时回填一次。
25. **MySQL 的 `SHOW CREATE PROCEDURE` 需要 `SHOW_ROUTINE`**（或 `mysql.proc` 的 SELECT）：没有权限时 `Create Procedure` 列为 NULL，适配器报 `permission-denied` 并说明；`information_schema.ROUTINES` 的列表本身照常可见。PG 的 `pg_get_functiondef` 对过程（11+）和函数都可用。
26. **PG 的 `pg_terminate_backend` 对已消失的 pid 返回 false**（带一条 warning）而不是报错，适配器把它映射成 `object-not-found`，与 MySQL 的 `ER_NO_SUCH_THREAD` 一致。

## 待办（第四轮，刷新页面后验证）

1. 工具栏：SQL 标签右侧出现「自动提交」「提交」「回滚」；点「自动提交」变为「手动提交」（高亮）。连接详情标签没有这三个按钮。
2. 手动模式下运行 `UPDATE …` → 工具栏显示「事务中 · app · 1 条语句」、状态栏显示「事务：1 条语句」、标签旁有 ●；在别处（如另一个工具 / 连接）查不到这行更改；点「提交」→「事务已提交」，再查能查到；回滚同理。
3. 手动模式下切换库下拉再运行 → 被拒绝并提示事务在另一个库；点「手动提交」切回 → 先提交持有的租约。
4. 关闭持有事务的标签 → 弹「提交并关闭 / 回滚并关闭 / 取消」。
5. 连接详情 → 「会话」：每行「结束会话」，自己的会话置灰；先在别处开一个连接（如另一个标签运行一条慢查询），在这里结束它 → 列表刷新后消失、那边报连接丢失。
6. 「过程」分区：MySQL 库里有过程 / 函数时列出；点开看源码并可复制；没有时显示空提示。
7. AI 面板：让模型 `db_inspect` 的 `routines` 动作列出一个库的过程。

## 第五轮：诉求 → 落点（导出 · 计划树）

| 诉求 | 落点 |
|---|---|
| 结果区的 `[导出]`（草图 §4；设计 §2 `exporters/ CSV/JSON/MD/INSERT`） | `client/exporters/index.ts`：纯函数，只依赖 `shared` 的类型。CSV（RFC 4180：CRLF、引号加倍；带 UTF-8 BOM 让 Excel 把中文当 UTF-8 读；NULL 默认空）；JSON（对象数组，格子按网格里的类型：数字 / 布尔是原生值、BIGINT 等仍是字符串、NULL 为 null）；Markdown（转义 `\|`、换行 `<br>`）；INSERT（标识符按引擎引用——MySQL 反引号、PostgreSQL 双引号，`db.table` 分段引用；字面量按引擎——MySQL 布尔 `1/0`、二进制 `X'..'`，PostgreSQL `TRUE/FALSE`、`'\x..'::bytea`；字符串 `'` 加倍；每条语句 100 行的多行 VALUES）。文件名 `export-<时间戳>.<ext>`。`check-boundaries` 加 `client/exporters`（只依赖 shared） |
| 导出的是全部已缓存行 | `results.fetchAll(key)`：先按 `nextCursor` 把 Host 有界结果仓里剩余的页全部拉完，再格式化；下载由 `ResultTabs` 的 `downloadFile`（Blob + `<a download>`）做——store 里不碰 DOM |
| INSERT 要知道表名 | 选「INSERT 语句…」先弹框填表名（占位 `app.orders`，Enter 确认），引擎取这次运行的连接 |
| 工具栏的 `[EXPLAIN]` | `DatabaseService.explainManual`：owner 入口；一条语句（多了 `invalid-request`）；估计计划接受 read / insert / update / delete，其余类别 `invalid-request`；`analyze=true` 只接受普通读（锁读和写 → `policy-denied`，`reasons[0].code = analyze-write`），连接没有 `explainAnalyze` → `version-unsupported`；再过 `decideManual`（只读连接不能解释写）；经 `planner` facet，`queryTimeoutMs` 超时；JSON 时附 `summarizePlan` 的精简树；连接像运行一样归还（计划失败 / 被打断 → dirty / unknown → 销毁）。Remote `explain(req)` |
| 结果区的 `[计划]` tab（设计 §12 视图注册表的 `plan`） | `ResultTab.kind: 'data' \| 'plan'` + `plan` 字段；`results.startExplain` 先放一个 loading 的计划 tab，返回后填入；`views/PlanView.tsx`（注册表 `plan`，`DataGrid` 只配 `data`）：头部（EXPLAIN / EXPLAIN ANALYZE 标签、语句、耗时、「查看计划原文 / 精简树」切换）、精简树表格（缩进按深度）、涉及的表芯片；`format: 'text'`（MySQL 的 ANALYZE 树）或无 summary 时直接显示原文；`prettyPlan` / `indentOf` 放在 `views/planFormat.ts` 以便纯 Node 测试 |

## 第五轮发现

27. **`ExplainResult` 已被 Agent 的结果占用**：工作台的结果命名为 `WorkbenchExplainRequest / WorkbenchExplainResult`（按 connectionId 寻址，Agent 的那个带 `connection: AgentConnectionView`）。
28. **语句数量的判定要在连接之后**：切分器需要连接的转义语义（`stringEscapes`），所以「一次一条」「能否解释」这两类拒绝发生在连接打开之后——形状类的拒绝（空 sql、布尔 analyze、未知连接）仍在拨号之前；两条被拒的连接照常归还、不触 planner。
29. **CSV 的 BOM 是刻意的**：Excel on Windows 没有 BOM 会把 UTF-8 当 ANSI 读，中文全乱；其它工具（psql、pandas）都忽略 BOM。`toCsv` 的第三个参数可以改 NULL 的显示文本。
30. **INSERT 导出的二进制**：网格里二进制是 `hex:` 字符串，导出时按引擎写成 `X'..'`（MySQL）或 `'\x..'::bytea`（PostgreSQL）才能原样导回；布尔同样按引擎（MySQL 没有 TRUE/FALSE 字面量语义？有，但 tinyint 列更常见，`1/0` 两边都安全）。

## 待办（第五轮，刷新页面后验证）

1. 跑一条有多行的查询 → 结果区右上「导出 ▾」→ CSV：用 Excel 打开中文不乱码、引号和换行的格子正确；JSON 的 NULL 为 null；Markdown 的 `\|`。
2. 「INSERT 语句…」→ 填 `app.orders` → 生成的 `.sql` 能在同一个库执行（先在测试库上试）。
3. 工具栏「EXPLAIN」：编辑器里一条 `SELECT` → 结果区出现「EXPLAIN · N ms」tab，精简树可读，「查看计划原文」显示格式化的 JSON；`EXPLAIN ANALYZE` 对同一条 SELECT 显示真实计划。
4. 编辑器里两条语句再点 EXPLAIN → 结果 tab 显示「一次只接受一条语句」；`UPDATE` + ANALYZE → 被拒并提示用运行。
5. 没有主键 / 唯一键的表导出 INSERT 照常（导出不依赖行身份）。

## 第六轮：诉求 → 落点（SQLite 适配器）

| 诉求 | 落点 |
|---|---|
| `sqlite+native`，Node 内置 `node:sqlite`，**每条连接一个独立子进程**（设计 §7.2，S5：`worker_thread` 的 `terminate()` 要等 `sqlite3_step` 跑完） | `adapters/sqlite/runner.ts`（子进程，单独打包成 `lib/sqlite-runner.js`）+ `adapters/sqlite/process.ts`（`SqliteProcessClient`：IPC 请求 / 应答、挂起表、杀进程、代际计数）+ `adapters/sqlite/connection.ts`（`SqliteConnection`：execute / cancel / tx / metadata / planner / caps）+ `errors.ts` + `index.ts`；`createAdapterRegistry` 注册 |
| 取消 = 杀进程重启；内存库数据随之丢失需提示 | `cancel()` → `client.kill()`：正在执行的语句立即以 `database/cancelled` 结束（内存库时 `details.lostInMemoryDatabase = true`）；下一次查询自动 fork 新 runner 并重新 `open`——文件库数据还在，`:memory:` 则是空库 |
| 整数保真（BIGINT 不丢精度）、二进制 | runner 里 `setReadBigInts(true)`：整数作为 BigInt 读出再转字符串、REAL 为 number、BLOB 为 `hex:`、NULL 为 null；参数经 IPC 用 structured clone 传，`Buffer` / `Uint8Array` 原样绑定 |
| 元数据：`PRAGMA` + `sqlite_master`，无会话 / 过程 | `listDatabases` → 单一的 `main`；`listTables` → `sqlite_master`（表在前、视图在后）；`describeTable` → `table_info`（列、可空、默认值、主键位）+ `index_list` / `index_info`（`origin` pk / u / c → primary / unique / nonUnique，`partial`）+ `foreign_key_list`；**rowid 表的 `INTEGER PRIMARY KEY` 没有索引列出它**，适配器据 `table_info` 合成 `PRIMARY`，这样 `deriveRowIdentity` 得到 `primary-key`、编辑网格可用；`getDdl` → `sqlite_master.sql`（视图同样）；没有 `sessions` / `listProcedures` facet |
| 计划 | `EXPLAIN QUERY PLAN <sql>` → 文本（`detail` 列逐行）；`analyze=true` → `version-unsupported` |
| 事务真值 | runner 的 `{ kind: 'transaction' }` → `db.isTransaction`；`refresh()` 走它 |
| 连接模型：SQLite 没有主机 / 端口 / 用户 | DBeaver 的做法——「数据库」字段就是文件路径（`:memory:` 也行）。`connection-rules`：`sqlite` 要求 `database`，不判 host / port / user；`requiredConnectionFields(engine)`；Host 的 `validateConnectionInput` 把三者归一为 `'' / 0 / ''`、TLS 归 `disabled`；`ResolvedConnection.path` 由 registry 从记录的 `database` 给出，适配器只认它；`connectionTarget(view)` 统一列表行 / 状态栏 / 详情标题 / 导入弹框 / `@` 候选 / 工具文本的地址显示（SQLite 显示路径）；表单对 SQLite 只显示「数据库文件」输入框 |
| 不存在的文件 | runner 先 `existsSync`：默认 `new DatabaseSync(path)` 会静默创建空库，表单里的手误不该变成一个新文件——`SQLITE_CANTOPEN` → `database/connection-refused`（附 `path`） |
| 边界与打包 | `check-boundaries`：`node:sqlite` 只允许出现在 `host/adapters/sqlite`；`scripts/build.mjs` 第三个入口 `sqlite-runner`；源码目录（测试）里 `process.ts` 回退到 fork `runner.ts`（strip-types） |

## 第六轮发现

31. **node:sqlite 的事实**（`prototype/s0/scripts/probe-node-sqlite-api.mjs`，Node 24.18 / SQLite 3.53.1；DSH Electron 44.11 以 Node 模式 → 3.54.1）：`db.isTransaction` 可用；`stmt.columns()` 给声明的列类型（表达式列为 null）；`setReadBigInts(true)` 让整数走 BigInt、REAL 仍为 number、BLOB 为 `Uint8Array`；`run()` 回 `{ changes, lastInsertRowid }`，而 INSERT 的 `columns()` 为空——这就是"结果集 vs 状态"的判别；错误带 `errcode`（扩展码，主码在低字节）。
32. **IPC 默认的 JSON 序列化会把 `Buffer` 变成 `{type:'Buffer', data:[…]}`**，`node:sqlite` 报 "cannot be bound"；`fork(..., { serialization: 'advanced' })` 用 structured clone，`Uint8Array` 原样过。
33. **一个将死的 runner 只能让自己那份挂起请求失败**：被杀的旧进程的 `exit` 在替代进程已经为下一次查询 fork 之后才触发，若 `#failAll` 不分归属，会把新进程的请求也拒掉。挂起表现在记着自己的 child。
34. **PRAGMA 不接受绑定参数**，标识符只能拼进去——用共享的 `quoteIdentifier('sqlite', …)`（双引号）；`NOTHING` 是 SQLite 关键字（`ON CONFLICT DO NOTHING`），测试里的别名撞上了。
35. **在 Electron 里 fork Node 子进程**：`process.execPath` 是 Electron，加 `ELECTRON_RUN_AS_NODE=1` 它就以 Node 运行并照常接 IPC（`NODE_CHANNEL_FD`）；纯 Node 环境下这个变量被忽略。用 DSH 自带的 Electron fork `lib/sqlite-runner.js` 验证：open → `3.54.1`，close 后干净退出。
36. **Windows 下文件锁**：`close()` 先发 `close` 让 runner 关库再等进程退出（2 s 兜底 kill），否则测试删临时目录会 `EPERM`。

## 待办（第六轮，刷新页面后验证）

1. 新建连接选「SQLite」→ 表单只剩「数据库文件」（路径或 `:memory:`）→ 测试 → 显示 `SQLite 3.x`；填一个不存在的路径 → 测试报"文件不存在"而不是静默创建。
2. 打开一个 `.db` → 库列表只有 `main` → 表 / 视图 / 列 / 索引 / 外键 / DDL 正常；点一张有 `INTEGER PRIMARY KEY` 的表的「数据」→ 可以编辑（合成的 PRIMARY 让它能定位行）。
3. 跑一条慢查询（如递归 CTE）→「停止」→ 立即取消，再查表数据仍在；`:memory:` 连接取消后再查 → 表没了（符合预期，UI 提示归 M4）。
4. 工具栏 EXPLAIN → `EXPLAIN QUERY PLAN` 的文本；ANALYZE → 提示 SQLite 没有。
5. 手动提交模式下 `UPDATE` → 提交 / 回滚生效。

## 第七轮：诉求 → 落点（Oracle 适配器）

| 诉求 | 落点 |
|---|---|
| `oracle+native`，oracledb Thin（无 Instant Client，与 ABI 无关，S5） | `package.json` 加 `oracledb@^6`（打包进 Host bundle，像 mysql2 一样；`@types/oracledb` 只给类型）；`adapters/oracle/{index,connection,errors}.ts`；`check-boundaries`：`oracledb` 只允许出现在 `host/adapters/oracle` |
| 一次 execute 一条语句；PL/SQL 块保留内部与结尾的 `;` | runner 执行切分器的 `rawSql`；切分器修复：PL/SQL 块后面的 SQL*Plus `/` 终止符归入块的终止符，不再并进下一条语句（发现 37） |
| 值保真 | 模块级 `oracledb.fetchAsString = [NUMBER, CLOB, NCLOB]`、`fetchAsBuffer = [BLOB]`（S5：连接级的 `fetchAsString` 不生效）；日期**不**放进 fetchAsString——Thin 下会变成 `Date.toString()`（发现 38），改为 JS Date → `dateText()` 按**本地时钟**格式化成 `YYYY-MM-DD HH24:MI:SS[.SSS]`（Oracle 送来的 DATE 没有时区，客户端按本地构造，本地 getter 还原同一面值）；打开连接时 `ALTER SESSION SET NLS_*`（DBeaver 做法）；`extendedMetaData` 取列的 Oracle 类型名 |
| 取消 | `connection.break()`：ORA-01013 几百毫秒内，连接仍可用（实测 350 ms） |
| 元数据按 owner | `ResolvedConnection.service`（记录的 `database`，拨号用）与 `TableRef.database`（= schema）分开：库列表 = `all_users` 里 `oracle_maintained = 'N'` 的 schema；表 / 视图 = `all_tables` / `all_views` + `all_tab_comments`；列 = `all_tab_columns` + `all_col_comments`，类型名拼成 `NUMBER(10,2)` / `VARCHAR2(50)` / `TIMESTAMP(6)`；主键位来自 `all_constraints` P；索引 = `all_indexes` + `all_ind_columns`，**支撑主键的那个索引标为 `primary`**（Oracle 把主键当唯一索引，`deriveRowIdentity` 需要它），函数索引标 `partial`，排序 primary → unique → 其它；外键 = `all_constraints` R + 两边 `all_cons_columns`；DDL = `DBMS_METADATA.GET_DDL`（视图同样）；过程 / 函数 = `all_objects`，源码 = `all_source` 逐行拼接 |
| 计划 | 估计：`EXPLAIN PLAN FOR` + `DBMS_XPLAN.DISPLAY(NULL, NULL, 'BASIC +ROWS +COST +PREDICATE')`；实际：注入 `/*+ GATHER_PLAN_STATISTICS */` 真跑一次 + `DISPLAY_CURSOR(NULL, NULL, 'ALLSTATS LAST')`；两者都答 `PLAN_TABLE_OUTPUT` 一列文本 |
| 会话 | `V$SESSION`（排除自己的 sid）+ `V$SQL` 取语句；`kill` = `ALTER SYSTEM KILL SESSION 'sid,serial#' IMMEDIATE`（ALTER 不接受绑定，两个整数来自上一次列表）；**能力探测**：`SELECT COUNT(*) FROM v$session` 失败 → `sessions: false`、`explainAnalyze: false`（`DISPLAY_CURSOR` 也要读它），UI 不再提供；无权限时列表报 `permission-denied` 而不是 `object-not-found` |
| 事务 | `SET TRANSACTION READ WRITE` 开启（Oracle 没有 BEGIN），真值取驱动的 `connection.transactionInProgress` |
| 错误 | ORA 号在 `errorNum` / `code`（`ORA-00942`），NJS 的连接失败在 `code`（`NJS-503`）：1013 → cancelled；12170 → timeout；12xxx 监听器族 → connection-refused；NJS-5xx → connection-refused；01017 / 28000 族 → auth-failed；00942 → object-not-found；01031 / "insufficient privileges" / "no SELECT privilege" → permission-denied |
| 连接表单 | Oracle 的 `database` 字段是服务名且必填（`requiredConnectionFields('oracle')`、规则）；表单标签改「服务名」、占位 `FREEPDB1 / XE / ORCLPDB1` |

## 第七轮发现

37. **切分器的 Oracle `/`**：`BEGIN … END;\n/\nSELECT 2 FROM dual` 原本被切成 `"BEGIN…END;"` 和 `"/\nSELECT 2 FROM dual"`——SQL*Plus 的块终止符并进了下一条语句，执行必报错。现在块后独占一行的 `/` 归入块的终止符；同一行紧跟的 `/` 不是终止符，照旧留给下一条。
38. **Thin 模式下 `fetchAsString` 的 DATE**：把 `oracledb.DATE` 放进 `fetchAsString`，DATE 列回来的是 `"Sat Dec 19 2026 00:00:00 GMT+0800 (中国标准时间)"`——驱动的"字符串"是 `Date.toString()`，不是 NLS 格式。所以只对 NUMBER / CLOB 用 fetchAsString，日期拿 JS Date 自己格式化；代价是 TIMESTAMP(6) 只到毫秒（`.789`，微秒丢失）。要微秒得按列名 `fetchInfo`，而列名在执行前不知道——留待 M4 看是否值得一次元数据预读。
39. **位置绑定 `:1` 写两次算两个占位符**（NJS-098）：`UNION` 两边都用 `:1` 的查询在 Thin 下报"2 bind placeholders but 1 bind value"。元数据查询全部改为命名绑定 `{ owner }`。
40. **`RAW` 在 23ai 是保留字**（ORA-03050）；测试列名改成 `raw_data`。
41. **Oracle 的主键不是索引列表里的 `primary`**：`all_indexes` 里它只是一个 UNIQUE 索引（名字通常是 `SYS_C00…`），`deriveRowIdentity` 找不到 `primary` 就会把有主键的表判成 `unique-key` 或 `none`。适配器按 `all_constraints` P 的列序列匹配那个唯一索引并标成 `primary`，再排在最前。
42. **`DISPLAY_CURSOR` 与 `V$SESSION` 同一个权限**：Free 镜像的 `APP_USER` 没有 `SELECT_CATALOG_ROLE`，`dbms_xplan.display_cursor` 报 "User has no SELECT privilege on V$SESSION"。能力探测在连接时问一次 `v$session`，没有就关掉 ANALYZE 和会话列表；本机容器给 `dc` 加了 `SELECT_CATALOG_ROLE` 以覆盖完整路径（`GRANT SELECT_CATALOG_ROLE TO dc`）。
43. **版本串**：`product_component_version` 的 product 在 26ai 是 "Oracle AI Database 26ai Free"、version `23.0.0.0.0`（镜像标签 23 与之不符也无妨，下限 19 按数值比较）；`v$version` 的 banner 作为 `versionComment`。
44. **oracledb 能被 esbuild 整包打进去**（96 个文件、零警告、2.9 MB bundle）：Thick 模式的二进制只在 `initOracleClient()` 里按运行时路径 `require`，Thin 永远不碰它；用 DSH 自带的 Electron 44.11.5 以 `ELECTRON_RUN_AS_NODE` 加载并连通容器验证。
45. **Oracle 没有会话级只读开关**：只读连接只靠 Domain 策略拒绝写（语句出不了 Host），驱动层不像 MySQL / PG 那样加固——记在支持矩阵里。

## 待办（第七轮，刷新页面后验证）

1. 新建连接选「Oracle」→ 「服务名」必填（占位 FREEPDB1）→ 测试 → 显示 `Oracle 23.0.0.0.0`。
2. 库列表显示 schema（`DC` 等，不含 SYS / SYSTEM）；点开 → 表 / 视图；表详情的列类型 `NUMBER(10)` / `VARCHAR2(20)`、主键位、索引（PRIMARY 在前）、外键、DDL（`DBMS_METADATA` 原文）。
3. 「过程」分区列出 `DC_TOUCH_ORDERS` 等；点开看 `ALL_SOURCE` 拼出的源码。
4. 运行 `SELECT 1 FROM dual`、`SELECT SYSDATE FROM dual`（日期文本）、一条 PL/SQL 块（`BEGIN NULL; END;`）；慢查询「停止」→ ORA-01013 取消。
5. 工具栏 EXPLAIN → `DBMS_XPLAN` 文本；EXPLAIN ANALYZE 需要账号有 `SELECT_CATALOG_ROLE`，没有时提示能力关闭。
6. 「会话」分区：有 `SELECT_CATALOG_ROLE` 的账号能列出会话；「结束会话」需要 `ALTER SYSTEM` 权限（本机的 `dc` 没有，会报权限错误——这是预期）。
7. 编辑网格：`NUMBER` 主键的表能编辑（值按字符串往返）。

## 第八轮：诉求 → 落点（OceanBase-MySQL）

| 诉求 | 落点 |
|---|---|
| 对真实 OB 验证口味路径（S0 只做到驱动冒烟） | `test/adapters/oceanbase.test.ts`：`DC_OB_URL`（默认 `root@test@127.0.0.1:2881/oceanbase`）不可达时 skip；Docker `oceanbase/oceanbase-ce:latest`（`MODE=SLIM`，1 分钟内 boot） |
| `EXPLAIN FORMAT=JSON` 是按行拆开的文本（`Query Plan` 列） | `explainLines` 原来只认 `EXPLAIN` 列 → 在 OB 上拼出空计划；现在读第一列（`EXPLAIN` / `Query Plan`），`planFormatOf` 按首个非空字符判断 JSON 文档还是文本；`summarizePlan` 加 OB 分支：扁平的 `{ID, OPERATOR, NAME, "EST.ROWS"}` 数组 → 每个算子一个节点（深度 0），`NAME` 当表 |
| OB 没有 `innodb_trx` | `tx.refresh` 对 `oceanbase` 口味直接返回，保留 Domain 看到的 BEGIN / COMMIT 缓存；否则每条运行后 refresh 报错 → completion `unknown` → 连接被销毁 |
| `CREATE PROCEDURE` 等被预编译协议拒绝（ER_UNSUPPORTED_PS，MySQL 与 OB 都是） | M0 的发现只给 `begin` 切片开了文本协议；现在 `TEXT_PROTOCOL`（CREATE / DROP / ALTER PROCEDURE、FUNCTION、DATABASE、SCHEMA、TEMPORARY TABLE，USE）走 `query()`：这些切片不带用户参数（运行的切片从不带参数）、切分器已把过程体当整块，文本协议的单语句是安全的；普通 DDL 留在二进制协议（S5 验证过） |
| 连接表单 | 「OceanBase (MySQL)」选项一直在，默认端口 2881；用户 `root@租户`（URL 编码 `%40`） |

## 第八轮发现

46. **OB 4.4.2.1 的 `FORMAT=JSON` 是逐行的 JSON**：8 行拼起来是一个合法 JSON——不是 MySQL 的嵌套 `query_block`，而是扁平算子数组；`planFormatOf` 把它判成 `json`（与 S0 的"非单一文档"说法不矛盾：单行不是文档，拼起来才是）。精简树按 OB 的形状读。
47. **`BIGINT PRIMARY KEY` 在 OB 上不会自动生成 id**（MySQL 也一样，测试写错而非差异）；`BIGINT AUTO_INCREMENT PRIMARY KEY` 在 OB MySQL 模式可用。
48. **JSON 列的文本被 OB 规范化**：存进去 `{"k": 1}` 读出来 `{"k":1}`；编辑网格的乐观匹配用的是读出来的值，不受影响。
49. **`CREATE PROCEDURE` / `DROP PROCEDURE` 走文本协议后仍受"必须选库"约束**：没有默认库时要写 `db.proc`；工作台的 SQL 标签总是带库打开连接，所以用户不会碰到，测试里碰到了。
50. **OB 的 PROCESSLIST 与 MySQL 的列一致**（ID / USER / HOST / DB / COMMAND / TIME / STATE / INFO），`toSession` 不需要分叉；`KILL QUERY` 与 MySQL 同样可用，被杀的连接随后报 "connection lost" 类错误（映射成 `connection-refused` / `driver`）。

## 待办（第八轮，刷新页面后验证）

1. 新建连接选「OceanBase (MySQL)」→ 主机 127.0.0.1、端口 2881、用户 `root@test`、留空密码 → 测试 → 显示 `OceanBase (MySQL mode) 4.4.2.1`。
2. 跑 `SELECT ob_version(), version()` → 两列都对；工具栏 EXPLAIN → 结果区「计划」tab 显示 OB 的算子表（TABLE GET 等）和拼好的 JSON 原文；EXPLAIN ANALYZE 被拒并提示能力关闭。
3. 「会话」分区走 PROCESSLIST；结束另一个连接的会话。
4. 手动提交模式下 UPDATE → 提交 / 回滚生效（事务真值来自缓存）。
5. 编辑器里直接 `CREATE PROCEDURE … END` 运行成功（文本协议）；`CREATE TABLE` 照常。

## 第九轮：M3 收口

| 诉求 | 落点 |
|---|---|
| 首发五种部署规格的能力与限制清楚 | [支持矩阵](数据库管理插件-支持矩阵.md)：能力总览表 + 各引擎的事实（协议、值保真、取消、元数据、DDL、过程、会话、计划、事务、只读、编辑、TLS、已知限制），每条依据指向 S0 / M3 发现号或测试名 |
| DBeaver 常用功能对照过一遍 | [DBeaver 对照](数据库管理插件-DBeaver对照.md)：连接管理、导航、SQL 编辑器、结果网格、数据编辑与事务、DBA 视图六组逐项对照（✅ / 🟡 / ⏳ / ✗），加上本插件有而 DBeaver 没有的部分与结论 |
| 版本 | `package.json` → `0.2.0-m3`；README 状态改为「M3 代码完成」 |

### 退出标准核对（设计 §14 M3）

| 退出标准 | 结果 | 依据 |
|---|---|---|
| 首发五种部署规格（MySQL / PostgreSQL / SQLite / Oracle / OceanBase-MySQL）的能力与限制清楚 | ✅ | 支持矩阵；`test/adapters/` 对 MySQL 8.4、PostgreSQL 14 & 17、SQLite（Node 24 / Electron）、Oracle 26ai、OceanBase 4.4.2.1 全部在线通过 |
| 编辑只对可定位行开放并走预览/事务 | ✅ | D17：`assessTableEditability` / `previewDigest` / `applyTableEditPreview`，主键或全列非空唯一键，预览后单事务应用 + 乐观冲突回滚；SQLite 的 rowid 主键与 Oracle 的主键索引都被识别为 `primary` |
| DBeaver 常用功能对照过一遍 | ✅ | 对照文档；差距集中在 M4 打磨项（网格排序 / 过滤 / 分组、格式化、对象搜索、ER 图、环境标签） |

**M3 的代码与文档到此完成。** 首发版的运行时验证分两层：Host 侧由集成测试覆盖（六个环境在线跑）；浏览器侧的真实交互（`@` 菜单、事务按钮、结束会话、过程分区、导出下载、计划 tab、SQLite / Oracle / OB 表单）需要用户在 DSH 里按各轮"待办"逐条点一遍——这是接下来唯一剩下的工作，发现的问题按惯例回写到本记录。

## 第十轮：首次真实建连暴露的回归（`ai_sessions` 的键）

用户在 DSH 里第一次创建连接，建完后 AI 侧边栏报：`工作台会话打开失败。 [database/internal] unit 'dsh_data_center': per-record key 'session-1b40d56d-…::94189eb6-…' is not path-safe (must match /^[a-zA-Z0-9_-]+$/)`。

| 诉求 | 落点 |
|---|---|
| 建完连接，工作台会话要能打开 | **根因**：D21 把绑定行的键改成 `<sessionId>::<connectionId>`，而 DSH 的 per-record 存储把键直接当文件名（`storages/dsh_data_center/ai_sessions/<key>.json`），`putRecord / deleteRecords / backupRecord` 前校验 `/^[a-zA-Z0-9_-]+$/`——冒号被拒，`put` 在落到内存之前就抛出，`bindSession` 整个失败。**连接本身已经保存成功**（`connections/94189eb6-….json` 在盘上），只是绑定没写进去，`ai_sessions/` 目录从未建成。**修复**：`bindingKey` 改为 `<sessionId>__<connectionId>`，每个 id 先经 `keySegment` 转义（`[a-zA-Z0-9-]` 之外的字符写成 `_` + 4 位十六进制码元），转义后的段里不会出现 `__`，分隔符无歧义、两两不同；DSH 发的会话 id（`session-<uuid>`、无横杠 / 裸 uuid、`webhook-…`、ACP 外部 agent 的 id）与我们的 uuid 原样通过 |
| 为什么 269 条测试没拦住 | 所有 service 测试用的是 `InMemoryBindingStore`（它的 Map 键也照抄了 `::`），`host/storage/` 下的四个仓库实现没有任何测试经过 DSH 的键规则。现在：`test/helpers/fake-domain.ts` 提供在 `put / delete / update` 上执行同一条规则的内存存储域；`test/host/storage.test.ts` 用报错里的那对 id 走通 `put → list → remove`，并对 10×10 组含 `:` `/` `..` `_` 中文、emoji、空串的 id 断言键 path-safe 且两两不同，旧行（sessionId 为键）与新键不冲突；`InMemoryBindingStore` 改用真实 `bindingKey` 并做同样校验。反向验证：换回 `::` 时 6 条测试失败 |
| 其余四张表的键 | 复核：`connections` 键 = uuid、`policy` / `preferences` 键 = `default`、`diagnostics` 键 = 13 位时间戳 + `-` + 4 位序号，都在规则内；只有 `ai_sessions` 的键由外部 id 拼成 |
| 旧数据 | D21 之前的行以 sessionId 为键，转义后的 id 不会长出 `__`，与新键不冲突；盘上没有需要迁移的行 |
| Host 半边对真实存储的验证 | `prototype/s0/scripts/probe-per-record-bindings.mjs`：用 DSH 自带的 Electron（Node 模式）把 staged bundle 的 `apply` 跑在 asar 里的真实 storage hub + `storage-json` 后端 + `storage-domain` 上（临时目录），按 Gateway 的方式绑定 owner 调用方，走 Remote 方法 `saveConnection → bindSession`：**成功**，行落在 `ai_sessions/session-1b40…__<uuid>.json`；同一单元对旧键 `session-…::<uuid>` 报的错与用户看到的一字不差；`a:b/../x`、`会话 😀` 等外来 id 转义后落盘正常。此前的探针都给 bundle 一个假存储域，这正是 `::` 能走到用户那里的原因 |

## 第十轮发现

51. **per-record 的键就是文件名**：`dsh-storage` 后端契约写明 `per-record` 布局下每个键必须是 `[a-zA-Z0-9_-]+`，`storage-json` 在 `putRecord / deleteRecords / backupRecord` 前校验、加载时跳过不合规的文件。凡是把外部 id 拼进键的地方都要过 `keySegment`；测试里的内存假存储必须执行同一条规则，否则"全部通过"只说明没走到真实约束。

## 待办（第十轮，刷新页面后验证）

1. ✅ 刷新页面后再进数据工作台：AI 侧边栏打开工作台会话不再报错；`%DSH_HOME%\storages\dsh_data_center\ai_sessions\session-5bb73892-…__94189eb6-….json` 已于 14:36:03 落盘（用户随后进入工作台实测并提出第十一轮的三条反馈）。
2. 刚才建的那条连接仍在列表里（它已经保存成功），不需要重建。
3. 发一条消息让 AI 跑 `SELECT 1`，确认工具以这条连接为主连接可用。

## 第十一轮：用户实测反馈三条（底部按钮 · 编辑区记忆 · 允许清空）

用户在 DSH 里实测后提出：① 连接管理的侧边栏底部三个按钮去掉；② SQL 编辑区要能记住上次打开的样子，且第一次进去不要有一个带默认 SQL 的编辑页；③ 允许全部关闭 SQL 编辑区，现在全部关闭后会自动新建一个。

| 诉求 | 落点 |
|---|---|
| ① 底部按钮去掉 | `ConnectionPanel` 的页脚（连接 / 断开、编辑、删除）整块移除。三个动作仍在右键菜单（`dsh-data-center.connection.*`）和详情标签头部的连接 / 断开按钮里；"未选择连接"的提示状态栏本来就有 |
| ② 记住上次的样子、首进不预置 | 设计 §12 早已写明 editor「持久化到 `preferences`」，但 `DomainPreferences` 从未接到 Remote 上，客户端至今没有任何持久化。现在：`preferences` 记录多一个 `editor` 字段（`EditorLayout`：标签顺序 + 活动标签；SQL 标签存文本与各自的库，详情标签存 connectionId），Host 加 `editorLayout / saveEditorLayout` 两个 Remote（记录级校验：≤100 个标签、单标签文本 ≤100 万字符，超出 `invalid-request` 拒存而不截断——截断会把 SQL 改坏）；客户端 `stores/editor-persistence.ts`：打开时恢复一次、且只恢复进空的 store，恢复落地前绝不保存（否则空的初始状态会把用户留下的标签覆盖掉），之后每次变更防抖 600ms 保存，`pagehide` 与 `dispose` 冲刷，保存失败不打扰用户；详情标签只在连接还存在时恢复，连接列表可能晚于恢复到达，列表就绪后再清一次孤儿标签。编辑区初始为空、不再预置 `SQL 1` 示例标签；空态显示「还没有打开的 SQL 标签」+「新建 SQL」 |
| ③ 允许全部关闭 | `EditorStore.activeId` 改为 `string \| null`，`closeTab / closeConnectionTabs` 不再补一个新标签；`active()` 空时返回 `undefined`；`EditorTabs` 对空态渲染占位而不是 `return null`。SQL 标题编号取"当前仍打开的最大编号 + 1"，恢复与新开的标签不会重名 |
| 为什么落在 `preferences` 而不是 `localStorage` | DSH 没有给插件浏览器端的持久化服务（`cordis_inspect` 的客户端 Service 目录只有 layout / locale / sessions / slots / theme / timer / uiWorkspace / workspaces，theme / locale 偏好是 DSH 内部机制）；`localStorage` 按源（含端口）隔离，而 DSH 的 Web GUI 端口可能是临时的（本次是 64744）；DSH 实践文档对插件自有数据的指引是"放进存储服务"。走 Host 的 `preferences` 表，刷新、重启、换端口都能恢复 |

## 第十一轮发现

52. **工具栏里有两个字面量 `+`**：第五轮给 EXPLAIN / ANALYZE 按钮打补丁时把 diff 标记带进了 JSX（`Toolbar.tsx` 79–80 行行首的 `+`），JSX 把它渲染成文本，两个按钮前各挂一个加号——用户实测前没人看见。已去掉；`check-manifest` 新增"补丁残留"规则（行首 `+ `、冲突标记、`*** Begin/End Patch`），对 `src / test / scripts / locale` 全扫，用探针文件验证会报错（`test/zz-residue-probe.ts:2: patch-tool residue`）。
53. **空编辑区牵涉的四处"活动标签"读取**：`Toolbar / EditorTabs / StatusBar / DatabasePage` 都用 `find(...) ?? tabs[0]` 兜底，空时得到 `undefined`，各自已有守卫；只有 `EditorTabs` 原来 `return null` 会把整个编辑区收没，改成渲染空态。
54. **保存的边界值不是随便定的**：一个记录就是一个 JSON 文件（`preferences/default.json`，每次写入原子替换 + fsync），粘贴一个几十 MB 的脚本进去不该跟着每次防抖写几十 MB——超限拒存比截断安全（截断会把 SQL 改坏，拒存只是下次不恢复）。

## 待办（第十一轮，刷新页面后验证）

1. 连接管理侧边栏底部不再有按钮；右键菜单的连接 / 断开 / 编辑 / 删除照常可用；双击连接照常打开详情标签。
2. 第一次进工作台：编辑区为空，显示「还没有打开的 SQL 标签」+「新建 SQL」；点「+」或「新建 SQL」开一个空标签，标题 `SQL 1`。
3. 开两三个标签、写点 SQL、给某个标签选库、再双击一个连接打开详情标签，切到其中一个 → 刷新页面（或重启 DSH 后再进）→ 标签、文本、库、详情标签和活动标签都原样回来。（🟡 盘上证据：`preferences/default.json` 于 2026-12-19 20:03:34 写入了第一条编辑区记录——一个空的 `SQL 1`；2026-12-20 11:52 DSH 重启后由它恢复。多标签 / 文本 / 库 / 详情标签的组合恢复仍待实测）
4. 把所有标签关掉 → 编辑区回到空态，不会自动新建标签；此时工具栏的 EXPLAIN / ANALYZE / 提交 / 回滚置灰或隐藏，运行按钮无动作（没有标签可跑）。
5. 删除一个连接后再刷新：它的详情标签不再出现。
6. 工具栏 EXPLAIN / ANALYZE 按钮前不再有 "+"。

## 第十二轮：进页面不自动选连接，选中即连接（2026-12-20）

用户反馈：打开软件进到插件页面，所有连接都应该是未连接的，那 SQL 编辑区上面的连接选择也应是「选择连接」占位；下拉选了某条连接后就自动去连接，不需要右击侧边栏去连接。

| 诉求 | 落点 |
|---|---|
| 进页面时没有连接被选中 | `ConnectionsStore.load()` 原来会把第一条连接当成选中项；现在列表到达时什么都不选（刷新列表只保留仍存在的上次选择）。删除当前选中的连接后也回到未选中。AI 面板在未选中时本来就有「先选择一个连接」的占位，状态栏有「未选择连接」，运行 / EXPLAIN 在未选中时置灰 |
| 下拉停在占位项 | 工具栏的连接下拉多一个固定占位项 `connections.pick`「选择连接…」（没有任何连接时仍显示「还没有连接」）；选回占位项只清空工作连接，**不断开**——断开是显式的（右键 / 详情 tab 头部） |
| 选中即连接 | 新增 `ConnectionsStore.activate(id)`：设为工作连接，未打开就拨号。三条路径都走它：工具栏下拉、左键点侧边栏的一行（右键只高亮，不连接）、表单保存后（表单立刻关闭，连接在后台进行，行首圆点跟着变）。双击仍是 选中 → 连接 → 打开详情 tab。工具栏右侧状态随连接走：正在连接… / 错误原文（红）/ 选择库… / 就绪，`data-dc-link-state` 暴露给测试 |
| 两次手势只拨一次 | 原来的 `connect()` 没有在途去重：单击 + 双击、或正在连接时再选一次，会同时拨两次（Host 侧虽有共享，客户端状态会写两遍）。现在每条连接同时只有一次拨号（`dials`），后来的手势共享它；**断开时的在途拨号被作废**（`tokens`）：它晚到的结果不再写回状态，Host 那边它打开的连接会被再断一次 |

## 第十二轮发现

55. **OceanBase 容器在机器重启后崩溃循环**（RestartCount=27，`OBD-2002: Failed to start 127.0.0.1 observer`，对 2881 的 TCP 能连上但立刻被关）：`oceanbase/oceanbase-ce` 从卷上的旧数据起不来，测试报 "Connection lost: The server closed the connection"（而不是按设计 skip——skip 只看 TCP 可达）。处理：删容器与卷 `dc-oceanbase-data` 后原样重建（`MODE=SLIM`，镜像自带 `test` 租户），约 1 分钟重新就绪。其他四个容器（MySQL 8.4 / PG 14 / PG 17 / Oracle）重启后都正常。
56. **"选中"在本插件里就是"工作连接"**：工具栏、编辑器补全的命名空间、AI 面板的会话绑定、状态栏都跟着 `selectedId` 走，所以"选中但不连接"是一个会让每一处都要解释的状态。第十二轮把它收敛成一条规则：选中即连接，断开只在显式动作里。DBeaver 的"单击只选中"在这里没有对应物——它的选中是树的导航态，不是工作连接。

## 待办（第十二轮，刷新页面后验证）

1. 进页面：所有连接行首都是空心圆点；工具栏下拉显示「选择连接…」，库下拉置灰，运行置灰，状态栏「未选择连接」，AI 面板显示「先选择一个连接」。
2. 下拉选一条 → 状态栏「正在连接…」→「选择库…」或「就绪」，行首圆点变绿并带版本号；不需要右键。
3. 左键点侧边栏另一行 → 同样自动连接；右键只高亮、不连接，菜单四项照常。
4. 新建一条连接并保存 → 表单关闭后它被选中并自动连接；故意填错端口保存 → 行首红点，工具栏右侧显示错误原文。
5. 下拉选回「选择连接…」→ 工作连接清空，但那条连接在侧边栏仍是绿点（未断开）；右键 → 断开连接 后变回空心。
6. 双击一行：只拨一次号（侧边栏只闪一次「正在连接」），详情 tab 打开。
