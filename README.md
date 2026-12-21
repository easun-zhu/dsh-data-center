# dsh-data-center

DeepSeek Harness（DSH）的数据库工作台插件：管理连接、在 SQL 编辑器里执行 SQL 并查看有界结果，右侧嵌入 DBA 会话，让 AI 在同一连接上查结构、看执行计划、经审批后执行写操作。当前支持 MySQL / OceanBase-MySQL、PostgreSQL、SQLite 与 Oracle（五种首发规格全部对真实实例验证），OceanBase-Oracle 模式代码完成、待有环境实测（M4）。

- 包版本 `0.2.0-m3`；要求 DSH `>=0.3.0-rc.3`、Node `>=24`
- 状态：**M3 代码完成**（首发版以 M3 完成为准），**M4 打磨进行中**（设计见 [M4 设计](docs/数据库管理插件-M4设计.md)）：`npm run typecheck` 与 463 条测试全绿（437 条 node 测试，其中 7 条 OB-Oracle 用例按环境 skip；26 条 jsdom 组件测试），六个环境（MySQL 8.4 / PostgreSQL 14 & 17 / Oracle 26ai / OceanBase 4.4 / SQLite）的集成测试全部在线通过；M2 / M3 的运行时行为逐轮在 DSH 里实测中，见下面的验证记录与 [支持矩阵](docs/数据库管理插件-支持矩阵.md)、[DBeaver 对照](docs/数据库管理插件-DBeaver对照.md)

## 功能

- **连接管理**：MySQL / PostgreSQL / SQLite / Oracle / OceanBase 表单；密码存 DSH 凭据存储，连接记录不含密钥——凭据引用按连接名生成（`DC_DB_<连接名>_PASSWORD`）只读展示，改名时密码随之迁移，也可不填密码、用同名环境变量提供，或勾选「无密码」（M4）；进页面时没有连接被选中，工具栏下拉「选择连接…」选一条即自动连接（左键点行、保存连接同样）；右键 断开 / 编辑 / 删除（删除要确认并顺带清凭据）；JSON 导入 / 导出（不含密码）。侧栏右缘可拖宽窄，底部按钮收起成竖条、再点展开（M4）。
- **工具栏**（两排）：第一排是目标与运行——连接 · 环境标签 · 库 │ ▶ 执行当前 · ▶ 执行全部 · ■ 停止，右侧是连接状态；第二排是工具与事务——执行计划 · 实际执行计划 · 格式化 · ⤴ 发给 AI │ 自动提交 / 手动提交 · 提交 · 回滚，右侧是事务状态。按钮文案全部走 locale，中英文跟随客户端语言切换。顶部一条发丝线横贯连接列表、工作区和 AI 面板；工具栏、编辑区、结果区和状态栏在左右和底部也用发丝线围起来，与两侧面板分界明确。
- **SQL 编辑器**：CodeMirror，高亮、表 / 列名补全、多标签；`Ctrl+Enter`（Web 运行时 `Alt+Enter`）执行选中的或光标所在的那条语句（编辑器里高亮当前语句，M4 第一轮），工具栏「执行全部」跑整个编辑区；「格式化」把选区或整个标签排整齐（自研打印器，语句边界与字面量不变，M4 第四轮）；「⤴ 发给 AI」把当前语句作为引用放进绑定对话的草稿；语句切分 / 分类 → 逐条执行 → 驱动层止读的结果仓（首次取「每次取回」行，默认 200；单结果最多 10 万行 / 64 MB，设置页可调）→ 可排序 / 过滤 / 复制的虚拟滚动表格（M4 第三轮）；取消、超时、结果过期。编辑区初始为空、可以全部关掉，不预置示例 SQL；打开的标签（文本、各自的库、详情标签、活动标签）在刷新 / 重启后原样恢复（存在 DSH 的 `preferences` 里，M3 第十一轮）。
- **对象浏览**：连接详情 tab 的库 → 表 → 列 / 索引 / 外键 / DDL（可复制），PostgreSQL 按 `schema.表`；会话列表；表列表带快速过滤（超过 300 张表自动虚拟化，M4 第十轮）。详情里的位置（库 / 分区 / 打开的表或过程 / 表分区 / 过滤）按连接记在 store 里：切换编辑器标签、或从表详情「生成 SQL」跳走再回来，都落在原位（M4 第十二轮）。
- **环境标签与搜索**（M4 第五、六轮）：连接可标环境（`prod / uat / dev`，≤ 30 字符）与五种色调——列表行色条 + 胶囊、工具栏、AI 面板、工具卡、**审批摘要行首**都看得到，`db_inspect` 与 persona 也知道生产目标要谨慎；连接列表的搜索框按名称 / 主机 / 端口 / 用户 / 库 / 环境过滤，输入 ≥ 2 个字符时同时对工作连接搜对象（表 / 视图 / 过程 / 函数，Host 下推 `LIKE`，PostgreSQL 限当前库），点表直接落到详情（Alt / ⌘ 点落到「数据」），命中的表立刻可补全。
- **结果标签**：一次运行独占结果区——再次执行就替换上一次的结果，一条脚本跑出多个结果集时才并排多个（「结果 1」「结果 2」，每轮从 1 编号）；不返回结果集的语句（INSERT / DDL / `CALL`…）或第一条就失败的运行给一个「消息」标签，列出每条语句的状态 / 影响行数 / 耗时 / 错误；运行前被拒绝（没选连接、切分错误）则保留旧结果。「执行计划」tab 是独立通道，新计划替换旧计划，与结果并排。结果区顶边可上下拖动改变高度（M4）。
- **结果网格**（M4 第三、七、十四轮）：列头三态排序（Shift 追加）、列头 / 行 / 单元格右键、过滤条（14 个运算符）、列的显示 / 隐藏、列宽拖动，只作用于已取回的结果；值查看器（文本 / JSON 折叠树 / 十六进制 / 图片，双击或 Enter）；只用键盘也能漫游（焦点格、方向键、Ctrl+C）。**续取**：结果集的游标留在那次运行的连接上——「下一页」追加一批、滚到底自动追加、「查看全部」循环追加到游标结束或撞到上限（显示进度、可停止）；PostgreSQL / Oracle / SQLite 是真正的服务端游标（同一结果集、不重复执行），MySQL / OB-MySQL 没有可暂停游标，按偏移重查并提示「无 ORDER BY 时行序不保证」；闲置 5 分钟游标自动关闭、连接归还，关闭 / 替换 tab 即释放。
- **执行历史**（M4 第六轮）：手动运行的 SQL 记在本机（500 条、每条截到 64 KB），结果区「历史」面板按连接看、放到新标签 / 重新运行 / 复制 / 删除；默认开，设置里可关、可清；AI 运行不记。
- **导出**：CSV（带 BOM）/ JSON / Markdown / INSERT（按引擎引用，先问表名）/ HTML / XML / XLSX（自写 OOXML），范围可选「当前视图」或「全部」（M3 第五轮、M4 第三、八轮）；**流式导出**（M4 第十四轮）：CSV / JSON / INSERT 由 Host 重新执行该结果集的语句、从游标直接写文件，每次只持有一批，不受单结果上限限制，千万行的表也能导；进度可见、可取消。
- **设置 · 结果集**（M4 第十四轮）：「每次取回」行数（50–5000，默认 200）、单结果行数上限（1 千–100 万，默认 10 万）、单结果大小上限（8–4096 MB，默认 64 MB），所有结果合计最多 4 个单结果预算；存在 DSH 的 `preferences.results` 里。
- **多行值编辑**（M4 第七轮）：编辑网格的格子右键或 Shift+Enter 打开多行编辑器（文本 / JSON / 十六进制），与内联输入走同一条预览 → 应用路径。
- **表数据编辑**（M3）：表详情的「数据」分区是可编辑网格——双击改格子、标记删除、插入行，「预览更改」列出将要执行的参数化语句，「应用」只跑预览过的那些并在一个事务里提交；行按主键（或 owner 确认过的唯一键）定位，UPDATE / DELETE 带原行全部列做乐观匹配，有冲突整批回滚；无键表只读。
- **库作用域**（M3）：工具栏与 AI 面板都有库下拉；每个 SQL 标签的运行目标 = 当前连接 + 标签自己的库。
- **AI 面板**（M2）：右侧嵌入完整 DSH 会话，`database-dba` 预设提供 `db_inspect / db_read / db_explain / db_execute` 四个工具；写操作走 Prepare → 一行摘要的原生审批卡 → 复核清单摘要后执行；`db_read / db_execute / db_explain` 有表格工具卡；```sql 代码块可「在工作台打开」。「新对话」旁可选工作区（M4）：默认跟随主视图当前会话所在的工作区，选定后会记住；只影响新建的对话。
- **主连接 + 只读对比连接**（M3）：在任何对话的输入框键入 `@` 选连接（Tab 进入该连接的库）。会话还没有连接时它成为主连接，否则成为对比连接——驱动层强制只读，AI 用工具的 `target` 参数指向它（例如 `@uat` 对比 `@sit`：同一张表为什么一边快一边慢）。
- **托管事务**（M3 第四轮，D12）：工具栏「自动提交 / 提交 / 回滚」属于当前 SQL 标签。自动提交下每次运行用自己的连接、结束即释放；切到「手动提交」后，该标签的下一次运行在一条钉住的连接上开启事务，之后的运行都落在它上面，直到提交或回滚（事务里的更改别人看不到）；关闭标签前先问提交还是回滚；空闲 5 分钟自动回滚并在工具栏提示。事务由 Host 持有、按标签寻址，从不持久化。
- **会话管理**（M3 第四轮）：会话列表每行「结束会话」（确认后 MySQL `KILL` / PostgreSQL `pg_terminate_backend`），自己的浏览连接置灰。
- **存储过程**（M3 第四轮）：库详情的「过程」分区列出存储过程 / 函数（类型、返回类型、注释），点开看服务器给的源码（`SHOW CREATE` / `pg_get_functiondef`）并可复制；`db_inspect` 的 `routines` 动作把它给 AI。
- **Oracle**（M3 第七轮）：node-oracledb Thin 模式打进 Host bundle（无 Instant Client，Electron 下可用）；连接的「数据库」字段是服务名，库列表显示 schema；`ALL_*` 视图元数据（主键索引被识别为 `primary`）、`DBMS_METADATA` 的 DDL、`ALL_SOURCE` 的过程源码；`DBMS_XPLAN` 的估计 / 实际计划；`V$SESSION` 与 `KILL SESSION`（需 `SELECT_CATALOG_ROLE` / `ALTER SYSTEM`）；NUMBER 与 CLOB 保真，日期到毫秒。
- **OceanBase-MySQL**（M3 第八轮）：复用 MySQL 适配器的口味路径，对 4.4 实测：版本门禁读 `ob_version()`、`FORMAT=JSON` 逐行拼成扁平算子数组（精简树按它的形状读）、会话走 `PROCESSLIST`、事务真值来自缓存（无 `innodb_trx`）、`EXPLAIN ANALYZE` 关闭；`CREATE / DROP PROCEDURE`、`DATABASE`、`TEMPORARY TABLE`、`USE` 这些预编译协议拒绝的语句改走文本协议（MySQL 同样受益）。
- **OceanBase-Oracle**（M4 第十三轮）：`oracle+oceanbase` 从 `deferred` 开启，复用 Oracle 适配器（node-oracledb Thin 经 OBProxy 2883 / observer 2881，用户名按 `用户@租户#集群` 的登录格式）。Oracle 专属的每一处读取都带回落：版本门禁读 `ob_version()`（没有则 `product_component_version` / `v$version`），`ALL_USERS.ORACLE_MAINTAINED`、`NESTED / DROPPED / IOT_TYPE` 过滤、`V$SQL` 关联、`DBMS_METADATA`（回落 `SHOW CREATE`）、`DBMS_XPLAN`（回落 `EXPLAIN` 结果集）、`SET TRANSACTION` 在服务器报"不认识"（ORA-00904 / PLS-00201）时改用更简单的语句并记住，权限问题照常报错；只有估计计划、没有 `EXPLAIN ANALYZE`。**未对真实租户验证**：`test/adapters/oceanbase-oracle.test.ts` 在设了 `DC_OB_ORACLE_URL` 的环境里跑。
- **SQLite**（M3 第六轮）：「数据库文件」就是一个连接（`:memory:` 也行）；每条连接一个子进程跑 Node 内置的 `node:sqlite`，取消即杀进程再拉起；整数保真、二进制 `hex:`；`PRAGMA` / `sqlite_master` 元数据（rowid 表的主键会被合成出来，编辑网格可用）；`EXPLAIN QUERY PLAN`；没有会话和存储过程。
- **计划**（M3 第五轮）：工具栏「执行计划 / 实际执行计划」把当前标签的一条语句交给 planner，结果区的「计划」tab 显示精简树、涉及的表和计划原文（导出见上面的「导出」）。
- **安全边界**：手动执行与 AI 执行共用唯一的执行路径（回归测试守护）；AI 危险操作开关在设置页；会话审批策略为 `never` 时需要确认的运行直接拒绝，不会被误读成用户拒绝。

## 当前进度

| 里程碑 | 范围 | 状态 |
|---|---|---|
| S0 | 集成风险尖刺：嵌入完整会话 / 预设 / 驱动冒烟 | ✅ |
| M0 | 垂直切片：MySQL 一条读路径、单包骨架与边界检查、唯一执行路径、P0 回归 | ✅ |
| M1 | 只读工作台：连接管理、PostgreSQL、CodeMirror 编辑器、对象树与 DDL | ✅ |
| M2 | AI 闭环：四个工具、审批门禁、AI 面板、工具卡 | ✅ 代码完成 · 🟡 实测中 |
| M3 | 管理与编辑：表数据编辑、库作用域、`@` 对比连接、托管事务 UX、会话管理、存储过程、导出、计划树、SQLite / Oracle 适配器、OceanBase-MySQL 验证、支持矩阵与 DBeaver 对照全部落地 | ✅ 代码完成 · 🟡 运行时实测中 |
| M4 | 打磨：主题 / 中英文 / 快捷键 / 性能 / 可访问性 / UX 评审，加上运行当前语句、网格排序过滤、格式化、环境标签等日常顺手项（[M4 设计](docs/数据库管理插件-M4设计.md)） | 🟡 第一至十轮已落地（2026-12-20）：执行当前 / 执行全部与当前语句高亮、主题与字号跟随 DSH、网格排序 / 过滤 / 复制为、格式化 / 生成 SQL / 发给 AI、环境标签与连接搜索、可访问性基线（键盘漫游、弹框焦点陷阱、按钮可访问名）、对象搜索 + 执行历史、值查看器 + 多行值编辑、HTML / XML / XLSX 导出、性能探针与体积预算；UX 评审（源码层面）P0 全部与 17 条 P1 已关闭；第十一至十四轮（2026-12-21）：详情导航状态进 store、AI 面板工作区选择 + Ctrl+Enter 修复、可拖可收的连接侧栏与结果区分隔条、**结果集止读 + 续取 + 流式导出**（D37）；`client.js` 812 KB / 预算 900 KB；⏳ 浏览器半边逐轮实测与截图评审中 |

## 开发

```powershell
npm install          # 依赖树含 @deepseek-ai/dsh-client-test-runtime（带来全部 DSH 类型）；zod 与 DSH 包钉同一版本
npm run verify       # typecheck + test + build + check
```

| 命令 | 作用 |
|---|---|
| `npm run typecheck` | `tsc --noEmit`（8 GB 堆；DSH 类型树大） |
| `npm test` | `node --test --experimental-strip-types test/**/*.test.ts`；MySQL / PostgreSQL 集成测试在 `DC_MYSQL_URL`（默认 `127.0.0.1:3308`）/ `DC_POSTGRES_URL` 不可达时 skip，SQLite 集成测试始终运行（子进程，临时文件），Oracle 集成测试在 `DC_ORACLE_URL`（默认 `127.0.0.1:1521/FREEPDB1`）、OceanBase 集成测试在 `DC_OB_URL`（默认 `root@test@127.0.0.1:2881/oceanbase`）、OceanBase-Oracle 在 `DC_OB_ORACLE_URL`（如 `oracle://USER%40TENANT%23CLUSTER@host:2883/service`）不可达时 skip |
| `npm run build` | esbuild：Host（`lib/index.js`、`lib/tools.js`，`@deepseek-ai/*`/`zod` 外置，`mysql2` / `oracledb` 打包）+ 浏览器半（`lib/client.js`，模块加载器契约） |
| `npm run check` | `scripts/check-boundaries.mjs`（设计 §2.1 依赖规则）+ `scripts/check-manifest.mjs` |
| `npm run stage` | 构建并按 `files` 白名单复制到 `stage/dsh-data-center/`，这是交给 DSH 安装器的目录 |

源码用 `.ts` 扩展名导入，Node 24 `--experimental-strip-types`（测试）与 esbuild（构建）读同一份文件。

## 安装到 DSH

1. `npm run stage`
2. `plugin_manager install_bundle` 指向 `stage/dsh-data-center`（安装器用 `pnpm link`，junction）
3. Host 半的改动：`plugin_manager set_plugin include:database enabled true`，然后**重启 DSH**；`client.js` 走 Client HMR

卸载：`plugin_manager remove_bundle dsh-data-center`。

## 目录

```
src/shared/    两边共用：错误码表、语句类别、版本、能力、线上契约（JSON-safe）
src/host/      index.ts · tools.ts · config.ts · agent-tools.ts · remote/ · domain/ · ports/ · adapters/{mysql,postgres,sqlite,oracle}/ · storage/
src/client/    index.ts · remote/ · stores/ · views/ · page/ · editor/ · grid/ · exporters/
test/          domain/ · host/ · adapters/ · client/ · shared/ · regressions/（P0）
docs/          总体设计、架构评审、S0 / M0–M4 验证记录、M4 设计、支持矩阵、DBeaver 对照、DETAIL.md（插件页说明）
prototype/     隔离区：preflight（领域底稿）、s0（尖刺包与驱动冒烟），不参与构建
scripts/       esbuild 构建（Host / Client / SQLite runner）、边界 / 清单检查、stage
```

依赖方向（`check-boundaries` 强制）：`shared` 只依赖 zod；Host `remote → domain → ports ← adapters`，`storage` 只实现 Domain 的仓储接口；Client `page → views/stores → remote → shared`；跨模块只经 `index.ts`；Client 不碰 Host，`mysql2` 只出现在 `adapters/mysql`。

## 文档

- [总体设计](docs/数据库管理插件-总体设计.md)——决策记录与分期（§14）
- 验证记录：[S0](docs/数据库管理插件-S0验证记录.md) · [M0](docs/数据库管理插件-M0验证记录.md) · [M1](docs/数据库管理插件-M1验证记录.md) · [M2](docs/数据库管理插件-M2验证记录.md) · [M3](docs/数据库管理插件-M3验证记录.md) · [M4](docs/数据库管理插件-M4验证记录.md)——每轮的诉求 → 落点、证据与发现
- [支持矩阵](docs/数据库管理插件-支持矩阵.md)：五种首发规格逐项的能力与限制（依据来自在线集成测试）· [DBeaver 对照](docs/数据库管理插件-DBeaver对照.md)：常用功能逐项对照
- [架构评审 v0.3](docs/数据库管理插件-架构评审-v0.3.md) · [v0.3 复核](docs/数据库管理插件-v0.3复核.md) · [开工前修正验收](docs/数据库管理插件-开工前修正验收.md) · [问题分析](docs/数据库管理插件-问题分析.md)
