> **历史记录** · 原文件 `docs/数据库管理插件-M1验证记录.md`（数据库管理插件 — M1 验证记录）· 首次提交 2026-12-18 · 状态：验证记录（已完成）
> 本文冻结，不再更新；当前契约见 [发布验证流程](../release-verification.md)。索引：[设计记录](../../design/README.md) · [验证记录](../README.md)。

> **历史文档（v1 / 0.2.0-m4）**：仅记录当时的架构、功能与验证，不是 v2 的规范或接口依据。v2 以 README.md 与 [架构改造方案](./dsh-data-center-架构改造方案.md) 为准。

# 数据库管理插件 — M1 验证记录

对应 [总体设计 v0.4 §14 M1](数据库管理插件-总体设计.md)。本记录按轮次追加；每轮写明用户诉求、落点、验证证据与发现。前置 [M0 记录](数据库管理插件-M0验证记录.md) 已收口（goal 完成）。

## 状态

| 项 | 状态 |
|---|---|
| **第一轮（2026-12-17，用户反馈驱动）** 连接列表：右键菜单（连接 / 断开连接 / 打开 / 编辑 / 删除）、删除二次确认、双击打开详情 tab（库 / 表 / 会话）、行首状态点 | ✅ 代码完成：typecheck、测试 125/125（新增 browse 7 · client stores 3 · MySQL 集成 2）、build/stage/边界/清单全绿；用户已重启 DSH 并实测，反馈见发现 8、9 |
| BrowseConnections（Host 持有的浏览连接；运行仍各开专用连接；断线即丢弃；编辑/删除/断开即丢弃） | ✅ `test/host/browse.test.ts` |
| MySQL 元数据 / 会话：`information_schema.SCHEMATA/TABLES`，`performance_schema.threads` → 无权限回退 `information_schema.PROCESSLIST` | ✅ 对 Docker `mysql:8.4` 实测（root 与仅 SELECT 权限的账号各一条） |
| 删除连接顺带 `credentials.unset`（引用未被其他记录共用时） | ✅ `registry: delete keeps a credential another connection still references` |
| **第二轮（2026-12-18）** 表详情：点表进入 列 / 索引 / 外键 / DDL（`SHOW CREATE TABLE`，可复制）、`rowIdentity` 标签、「查看数据」预览 | ✅ 代码完成：typecheck、测试 **131/131**（新增 browse 2 · client stores 1 · MySQL 集成 1 + 折叠单测 1；Docker 8.4 实测）、build/stage/check 全绿；⏳ **UI 待用户验证**（Host 新增 2 个 Remote 方法，**需重启 DSH**） |
| **第三轮（2026-12-18）** PostgreSQL 适配器：连接 / 执行 / 取消 / 事务真值 / 只读会话 / 目录（库、schema.表、列 / 索引 / 外键 / DDL 拼装）/ 会话；表单里 PostgreSQL 可选、端口随产品切换 | ✅ 代码完成：typecheck、测试 **151/151**（新增 PostgreSQL 集成 9×2 版本 + 纯函数 2；对 Docker `postgres:14`（下限）与 `postgres:17` 实测，含无表权限角色）、build/stage/check 全绿；⏳ **UI 待用户验证**（Host 新增适配器，**需重启 DSH**） |
| **第四轮（2026-12-18）** SQL 编辑器换成 CodeMirror 6（`client/editor`）：SQL 高亮、方言随产品、表 / 列名补全（来自浏览缓存）、运行快捷键、主题走 alias 变量 | ✅ 代码完成：typecheck、测试 **152/152**（+1 `sqlNamespaceOf`）、build/stage/check 全绿；纯 client 改动，走 HMR；⏳ **UI 待用户验证** |
| **第五轮（2026-12-18）** 连接 导入 / 导出（JSON，只有定义和凭据引用；导入前逐条判定 新增 / 覆盖同名 / 无效）+ 结果网格虚拟化（`client/grid`：固定行高、按样本定列宽、只渲染可见窗口） | ✅ 代码完成：typecheck、测试 **157/157**（+3 导出格式 · 2 网格布局）、build/stage/check 全绿；纯 client，走 HMR；⏳ **UI 待用户验证** |
| 其余 M1 范围：连接池（`TxManager.runScript` 的脚本租约 M0 已有；池本身是性能项，UI 不可见） | ⏳ 未开始 |
| 侧栏对象树 | ⏸ 用户先用一阵再定 |
| SQLite | ⏸ 用户暂时不要（2026-12-18） |

## 第一轮：用户诉求 → 落点

| 诉求 | 落点 |
|---|---|
| 右键自定义菜单：连接、断开连接、编辑、删除 | `client/page/contextMenu.ts`（目标类 `dcConnection`、动作类型、回退绑定）、`client/index.ts`（向 `contextMenus` 服务注册一份贡献，动作走 workbench：连接/断开走 connections store，编辑/删除变成 `requestEdit`/`requestDelete`，面板据此开弹框）、`ConnectionPanel.tsx`（行上展开 `getTriggerProps(target)`） |
| 删除要二次确认 | `client/page/Modal.tsx` 的 `ConfirmDialog`（Enter 确认、Esc/遮罩取消、失败显示在框内）；`ConnectionPanel` 的 `credentialNote` 按"凭据是否被其他连接共用"写文案 |
| 右键之后不再双击编辑；双击像 DBeaver 一样打开库/表/会话 | `Workbench.openConnection`（选中 → 需要时 `connect` → `editor.openConnection` 开 tab）；`stores/editor.ts` 的 tab 分 `sql` / `connection` 两类；`page/ConnectionDetail.tsx`（左库、右表/会话，懒加载、刷新） |
| Host 侧 | `domain/browse.ts`（BrowseConnections）、`service.ts`（connect/disconnect/connectionStates/listDatabases/listTables/listDbSessions，全部 owner 门禁）、`remote/controller.ts` 同名 Remote、`adapters/mysql/connection.ts` 的 `metadata` / `sessions` 两个 facet、`ports/connector.ts` 端口类型、`shared/contracts.ts` 线上类型、`storage/repositories.ts` + `domain/connections.ts`（删除时 `unset` 凭据） |

## 发现（已回写设计）

1. **DSH 有官方的右键菜单服务，不要自己画**：`@deepseek-ai/dsh-client-ui-context-menu` 提供 `ctx.contextMenus`（register / open / notify），负责右键、Shift+F10、ContextMenu 键、焦点、视口定位与弹层。用法与 DSH 自己的 17 个 UI 包一致（ASAR 里逐个 `package.json` 核对过，如 `dsh-client-ui-chat`、`dsh-client-ui-sidebar-files`、`dsh-web-app` 都在 `dsh.client.inject` 里声明它）：本包 `dsh.client.inject` 加上它，`ctx.inject(['contextMenus'], scope => scope.effect(() => scope.contextMenus.register({...}))})` 注册贡献，目标类别通过对 `ContextMenuTargetMap` 做 `declare module` 增补（`dcConnection`）。
2. **行上的手势绑定来自 Slot 作用域的全局 prop `useContextMenu`**：该服务用 `provideRoot` 把 `useContextMenu` 注入每个 Slot 作用域，渲染器会把它作为 prop 传给我们的 `DatabasePage`（和 `t` 一样）。因此 `DatabasePageProps.useContextMenu` 为可选 prop；服务未挂载时回退到普通 `onContextMenu` → 入口注入的 `ctx.contextMenus.open()`，再没有就保留原生菜单。**只从该包导入 `ContextMenuTriggerProps` 一个类型**：它的 `.d.ts` 还引用 `dsh-client-shortcuts` / `dsh-client-config` / `dsh-client-ui-dockkit`，这些包 workspace 里没装（tsc 靠 `skipLibCheck` 不报，但别依赖），其余用本地类型切片。
3. **`CredentialProvider.unset(ref)` 存在**（ASAR `dsh-credentials/src/index.ts:243`；"移除不存在的引用是空操作；环境回退层可能重新生效"）。删除连接时若引用未被其他记录共用就 `unset`，否则保留；没有凭据服务时值来自启动环境，不属于本包，不删。注意顺序：先删记录再尽力 `unset`——记录已删而 unset 失败只是留下一个孤儿密钥，反过来则可能丢密钥而留记录。
4. **会话列表的两条源**：MySQL 8 走 `performance_schema.threads`（`TYPE='FOREGROUND' AND PROCESSLIST_USER IS NOT NULL`，否则会混进 event_scheduler 等守护线程）；账号没有 `performance_schema` 的 SELECT 时报 `ER_TABLEACCESS_DENIED_ERROR`，回退到仍在 8.4 里的 `information_schema.PROCESSLIST`，只看得到自己的会话（Docker 实测：仅 SELECT 权限的账号恰有 1 条，就是自己）。
5. **驱动错误不能映射两次**：`#named()` 现在把驱动错误映射成 `DomainError`，`sessions.list` 的回退判断若再 `mapDriverError(error)` 会把 `DomainError.code`（`database/driver`）当成厂商码，丢掉真正的 `ER_TABLEACCESS_DENIED_ERROR`，回退永远不触发。集成测试（受限账号）抓到后改为 `error instanceof DomainError ? error : mapDriverError(error)`。
6. **元数据查询不触犯"唯一执行路径"**：`no second road` 扫描只禁止 `domain/` 里出现 `connection.execute(`，适配器内部用 `conn.query` 读 `information_schema` 不算；Domain 只通过 `Connection.metadata` / `Connection.sessions` 两个 facet 读元数据，不含用户 SQL。
7. **ASAR 脚本小坑**：Electron 的 asar 补丁版 `fs.readdirSync(dir, { withFileTypes: true })` 返回的是字符串数组，`Dirent.isDirectory` 不存在——遍历 ASAR 用 `statSync`。另：DSH 的包在 `app.asar/dsh/node_modules/@deepseek-ai/`，所以 `DSH_INSTALL_DIR` 要指到 `…/@deepseek-ai/dsh-desktop-runtime`（`dsh-ls.cjs` 的 `dirname(anchor)` 才是包目录）。
8. **`useContextMenu` 是钩子形状的函数，不是绑定对象**（UI 第一轮用户报告 `TypeError: a.getTriggerProps is not a function`）：服务注入 Slot 作用域的是一个 prop，调用 `useContextMenu()` 才得到 `{ getTriggerProps }`（包的 `types.d.ts`：`type UseContextMenu = () => ContextMenuBindings`）。我把 prop 当成了绑定对象，tsc 没抓到是因为本地切片类型是我自己写的。教训：**对外部 API 做手写切片时，逐个成员对照原 `.d.ts` 抄签名，不凭 README 的叙述推断。** 已改为 `UseContextMenuLike = () => ContextMenuBindingsLike`，面板顶层调用一次。
9. **"断开连接后还能查询"是设计使然，但用户看来是漏洞**：断开只释放 Host 持有的浏览连接，运行 SQL 从 M0 起就各自开专用连接（像「测试」一样），所以照样有结果。按 DBeaver 的直觉改成 **▶ 运行在未连接时先连接**（`Workbench.runSql`）：连接失败把错误显示在结果区、不执行；顺带修了 BrowseConnections 并发 connect 不去重（两次手势会开两条、泄漏一条）。

## 第二轮（2026-12-18）：表详情 → 落点

| 诉求 / 范围 | 落点 |
|---|---|
| 点一张表看它的列、索引、外键 | `page/TableDetail.tsx`（替代右侧列表，「←」返回；父组件按 `db\0table` 设 `key`，换表即重置视图）；`stores/browse.ts` 新增 `descriptions / descriptionErrors / loadingDescriptions`，懒加载、随连接 forget |
| DDL 原文 | `getDdl` → MySQL `SHOW CREATE TABLE`（视图返回 `Create View` 列）；`<pre>` 显示 + 复制按钮（`navigator.clipboard`）；切到 DDL 分区才请求 |
| Host | `shared/contracts.ts`（`TableRef`、`ColumnObject`、`IndexObject`、`ForeignKeyObject`、`TableFacts`、`TableDescription`、`RowIdentity`）、`shared/identifiers.ts`（`quoteIdentifier` / `qualifiedTable`，`table-edit.ts` 改用它）、`ports/connector.ts`（`MetadataReader.describeTable?` / `getDdl?`）、`adapters/mysql/connection.ts`（COLUMNS / STATISTICS / KEY_COLUMN_USAGE 三条查询 + `foldIndexRows` / `foldForeignKeyRows`）、`domain/browse.ts`（`describeTable` / `getDdl` / `deriveRowIdentity`）、`service.ts` + `remote/controller.ts` 两个同名 Remote、`shared/errors.ts` 新增 `object-not-found` |
| 「查看数据」 | `TableDetail` 头部按钮：`SELECT * FROM db.table LIMIT 200` 经 `workbench.runSql`（未连接先连接、走唯一执行路径），结果出现在结果 tab；标识符用 `shared/identifiers.ts` 按引擎加引号 |

## 第二轮发现

10. **适配器只报事实，行标识规则放 Domain**：`describeTable` 的端口返回 `TableFacts`（列 / 索引 / 外键原样），`BrowseConnections.describeTable` 再用纯函数 `deriveRowIdentity` 加 `rowIdentity`——有主键 → `primary-key`；某个唯一索引且全部列 NOT NULL → `unique-key`；否则 `none`（视图恒 `none`）。这样"MySQL 允许可空唯一键重复 NULL"的事实只需一处实现，M3 的 `assessTableEditability` 可直接拿这个结论（它另要求 owner 确认非主键候选）。
11. **"看不见"就是"不存在"**：`information_schema` 只显示账号有权限的对象，所以 `describeTable` 对不存在的表和无权限的表都报 `database/object-not-found`（附 database、table），不去猜是哪种；Docker 实测仅 SELECT 权限的账号对 `mysql.user` 得到的正是它，对自己的表则正常。`getDdl` 对不存在的表仍是驱动的 `ER_NO_SUCH_TABLE`（`database/driver`），UI 两种都能显示。
12. **`STATISTICS.EXPRESSION` 不是到处都有**（MySQL 8.0.13 起才有函数索引键部分）：先带 `EXPRESSION` 查，遇到 `ER_BAD_FIELD_ERROR` 再去掉它重查；没有这一列时函数索引的键部分为空（COLUMN_NAME 为 NULL），折叠后就是空 `columns`，不会报错。`foldIndexRows` / `foldForeignKeyRows` 抽成纯函数做了无服务器单测。
13. **`SHOW CREATE TABLE` 同时服务视图**：对视图返回 `Create View` 列（`CREATE ALGORITHM=UNDEFINED … VIEW \`db\`.\`v\` …`，带库限定名），不需要 `SHOW VIEW` 之外的额外权限路径；`SHOW` 语句没有参数位，标识符用 `shared/identifiers.ts` 加引号而不是绑定。
14. **缓存键不能用 `db.table`**：MySQL 允许库名、表名含 `.`，`a.b`+`c` 与 `a`+`b.c` 会撞键；客户端缓存键用 `db\0table`（`tableKey`），React `key` 同样。

## 第三轮（2026-12-18）：PostgreSQL → 落点

| 范围 | 落点 |
|---|---|
| 适配器 | `host/adapters/postgres/{adapter,connection,ddl,errors}.ts`，注册进 `adapters/index.ts`；`check-boundaries` 改为"驱动 → 唯一目录"表（`mysql2` → mysql，`pg` → postgres）；`pg@^8.23` 作为 dependency 与 mysql2 一样打进 `lib/index.js`（profile 里没有它的副本） |
| 执行 | 每条语句 `queryMode: 'extended'` + `rowMode: 'array'`（S5：`values: []` 不触发扩展协议）；有 `fields` 即 `rows` 结果，否则 `status`（`rowCount`）；列类型由 OID 反查 `pg.types.builtins`（`INT8`、`VARCHAR`…）；日期类 OID 保持原文、bytea → `hex:` |
| 取消 / 超时 | 第二条连接 `pg_cancel_backend(pid)` → 57014 → `database/cancelled`，原连接继续可用；`#race` 与 MySQL 同构 |
| 事务真值 | `tx.refresh()` 读 `client.getTransactionStatus()`（ReadyForQuery 的 'T' / 'E' / 'I'），同步、无往返 |
| 只读会话 | `SET default_transaction_read_only = on`，写语句由服务器拒绝（25006） |
| 目录 | `pg_database`（非模板）→ 库；`pg_class` × `pg_namespace`（排除 `pg_catalog` / `information_schema` / `pg_toast%`）→ `schema.表`；列 / PK 位置 / 索引 / 外键全部按 oid 查（`pg_attribute`、`pg_index`、`pg_constraint`），不把用户给的表名拼成 `regclass` 文本；索引键部分用 `pg_get_indexdef(oid, n, true)`（函数索引得到表达式），只取 `indnkeyatts` 以内的键列 |
| 跨库浏览 | `#forDatabase()`：目标库 ≠ 连接库时用同一凭据开侧连接并缓存，`close()` 一并关闭；侧连接失败按错误码映射（`3D000` 库不存在 → `object-not-found`，`42501` → `permission-denied`） |
| DDL | `ddl.ts`：`buildTableDdl(facts)`（列 + identity / STORED GENERATED + PK/FK 约束 + `CREATE [UNIQUE] INDEX` + `COMMENT ON`，标识符一律双引号）、`buildViewDdl(facts, pg_get_viewdef(oid, true))` |
| 会话 | `pg_stat_activity` 只列 `client backend`；`command` 放 state（active / idle / idle in transaction…），`state` 放 wait_event，时间为 active 自 `query_start`、否则自 `state_change` |
| 契约 / UI | `TableObject.schema?`、`TableRef.schema?`、`TableFacts.schema?`（MySQL 不填）；`tableKey(ref)` 带上 schema；表列表与详情头部显示 `schema.table`；「查看数据」按 `db.schema.table` 加引号；表单里 PostgreSQL 可选，端口默认值随产品切换（3306 ↔ 5432，用户改过就不动） |

## 第三轮发现

15. **事务真值不能用时间戳技巧**：原想用 `transaction_timestamp() <> statement_timestamp()` 判断是否在显式事务块里（隐式单语句事务两者相等）。扩展协议下不成立——事务可在 Bind 时开始，而 `statement_timestamp()` 在 Execute 时再设一次，隐式事务也会不同（PG 14 / 17 实测 `true`）。改为读 pg 客户端已收到的 ReadyForQuery 状态 `getTransactionStatus()`（'T' 在事务块、'E' 失败的事务块、'I' 空闲），这才是服务器自己的答案，而且不用往返。
16. **PostgreSQL 的目录按库分开**：`pg_class` 只看得到当前库。MySQL 的"库 → 表"列表在一个连接上就能全览，PG 做不到；DBeaver 也是对每个库懒连接。适配器内部用侧连接解决（同凭据、随父连接关闭），Domain 的 BrowseConnections 不需要知道。
17. **`pg_class` 不隐藏无权限的表**（与 MySQL 的 `information_schema` 相反）：只有 USAGE 权限的角色照样能列出表、看大小（`pg_total_relation_size` 不检查权限）、读列 / 索引 / DDL；只有读数据才 `42501`。所以第二轮发现 11 的"看不见 = 不存在"只对 MySQL 成立，PG 的 `object-not-found` 只在关系真的不存在（或库不存在 `3D000`）时出现。
18. **`WITH ORDINALITY` 的序号是 bigint**：`pg_get_indexdef(oid, integer, boolean)` 不接受，要 `k.ord::int`；多数组 `unnest(a, b) WITH ORDINALITY` 只能写在 FROM 里（外键的 conkey / confkey 配对用它）。
19. **DDL 是拼出来的，接受服务器的反解析形态**：生成列表达式来自 `pg_get_expr`，得到的是 `upper((code)::text)` 而不是用户写的 `upper(code)`；默认值带 `::character varying` 转型。这与 DBeaver 的 PG DDL 一样，追求"能重建"而非"逐字还原"。

## 第四轮（2026-12-18）：CodeMirror 编辑器 → 落点

| 范围 | 落点 |
|---|---|
| 编辑器组件 | `client/editor/SqlEditor.tsx`：`basicSetup` + `sql({ dialect, schema, defaultSchema, upperCaseKeywords })` + 自定义主题 / 高亮（全是 `--dsw-alias-*` 变量）+ 运行键（`Mod-Enter`、`Alt-Enter`，回调经 ref 读，键位不用随渲染重配）；外部 `value` 与文档不同才同步（切 tab、持久化文本），自己的键入不回灌；方言 / 命名空间变化经 `Compartment` 重配 |
| 补全数据 | `stores/browse.ts` 的 `sqlNamespaceOf(entry)`：`库 → schema.表 → [列]`，表列出即可补表名，打开过的表才补列名；`EditorTabs` 用 `useMemo` 跟随浏览缓存 |
| 边界 | `check-boundaries`：`client/page → client/editor`，CodeMirror 的包只允许出现在 `client/editor`（模块级 bare 规则优先于半边规则） |
| 页面 | `EditorTabs.tsx` 的 SQL tab 渲染 `<SqlEditor>`（textarea 删除）；连接的 engine / database 决定方言与 `defaultSchema` |

## 第四轮发现

20. **DSH 的 CodeMirror 不共享**：`@codemirror/*` 只出现在 `dsh-client-ui-sidebar-documentpreview` 的源码里，且它的 `lib/client.js`（199 KB）只从浏览器模块表 `require` react / primitives / store——CodeMirror 是打进去的，第三方包拿不到，必须自带（`codemirror` + `@codemirror/lang-sql` 等 8 个包）。代价是 client.js 从 85 KB 涨到 542 KB（minified；gzip 约 150 KB），可接受，但要记着以后别再往里加编辑器实例以外的大依赖。
21. **CodeMirror 的主题可以是 CSS 变量**：`EditorView.theme` 与 `HighlightStyle.define` 生成的都是普通 CSS，`color: 'var(--dsw-alias-...)'` 原样输出，所以不需要为明暗主题各写一套字面量，也不用等主题切换时重配。
22. **外部值与文档同步要看内容，不看引用**：每次键入都会经 `setText` 回到 React 再回到 `value`，若按引用比较会无限 dispatch；只在 `doc.toString() !== value` 时同步，自己的键入自然相等。

## 第五轮（2026-12-18）：导入导出 + 虚拟化网格 → 落点

| 范围 | 落点 |
|---|---|
| 文件格式与解析 | `shared/connection-export.ts`：`serializeConnections` / `parseConnectionsExport` / `toConnectionInput`，每条过 `connectionIssues`；`test/shared/connection-export.test.ts`（往返、不含密码和 id、逐条判定与位置、坏文件的三种回答） |
| 导出 | `ConnectionPanel` 头部「导出」：`state.items` → `toConnectionInput` → `Blob` → 临时 URL 下载 `dsh-data-center-connections-YYYY-MM-DD.json` |
| 导入 | `page/ImportDialog.tsx`：选文件 → 解析 → 汇总行 + 逐条状态（无效的列出规则原因，复用表单的 `connectionIssueText`）→「导入 N 条」→ 逐条 `connections.save`（同名带已有 id）→ 结果（成功数、失败的带错误码）；纯客户端，Host 保存时照常复核 |
| 虚拟化网格 | `client/grid/{VirtualTable.tsx,layout.ts,index.ts}`：行高 24px，窗口 = 可见区 + 8 行 overscan（`visibleRange`），上下用空白行撑高，`table-layout: fixed` + `<colgroup>`，列宽由表头与前 200 / 后 50 行样本决定（`columnWidths`，封顶 480px、64 字符后省略号，全文在 `title`）；`views/DataGrid.tsx` 只剩空态与页脚；`check-boundaries`：`client/views → client/grid` |

## 第五轮发现

23. **导出带引用不带密码，冲突按名字判**：连接的密码本来就不在记录里（§11），所以导出天然只有凭据引用；接收方共享环境变量或重新填密码。id 是本机 profile 生成的，文件里没有，所以"覆盖同名"用连接名匹配——同名即同一条，这是 DBeaver 导入的语义（它按 name + driver）。
24. **固定行高 + 样本定列宽，虚拟化才不跳**：表格若按内容自适应宽度，滚动时渲染的行子集一变列宽就变；所以先从样本算一次列宽写进 `<colgroup>`，单元格单行省略、全文进 `title`。`visibleRange` / `columnWidths` 做成纯函数单测（Node 里不碰 JSX）。
25. **M1 的"连接池"要重新定义范围**：`TxManager.runScript` 的脚本租约 M0 已经做了（R5/script lease 测试），剩下的是把 `PerRunConnectionProvider` 换成真正的池——性能项、UI 不可见，且 BrowseConnections 已经把"Host 持连接"的形状趟过一遍；建议放到有真实负载诉求时再做，或者并入 M2 的 `db_inspect`（工具会频繁短读）。

- 用户重启 DSH 后验证第二～五轮：点表 → 列 / 索引 / 外键 / DDL、复制、「查看数据」、「←」；新建 PostgreSQL 连接（Docker `dc-pg17` 在 5433 / `dc-pg14` 在 5432，`postgres/postgres`）→ 双击 → 库 → `schema.表` → 表详情；编辑器：高亮、`Ctrl+Enter` 运行、打开过一个库后输入表名前缀有补全、打开过表后补列名、明暗主题下配色正常；「导出」得到 JSON、「导入」选回它显示 N 条覆盖同名；跑一个几百行的查询滚动网格看列宽是否稳定；验证后把状态表的 ⏳ 改为 ✅。
- 会话列表目前只读；`kill` 随 M3。
- 侧栏对象树：用户决定先放一放，多试用后再定。
