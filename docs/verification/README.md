# 验证记录索引

本页索引 `docs/verification/records/` 下的八份历史记录：开工前修正验收、总体设计 v0.3 复核，以及 S0 与 M0–M4 六轮验证。它们都是**冻结的历史记录**，描述的是单包结构的 v1 插件（`0.2.0-m4` 时代，DSH `0.3.0-rc.3` / `rc.4`），不是当前 DriverPack 工作区的验证依据；每份文件顶部有横幅，文内链接按旧的 `docs/` 目录布局书写，不做维护。**当前的发布验证流程见 [发布验证流程](./release-verification.md)**，日常命令见 [构建与检查](../development/build-and-checks.md) 与 [测试](../development/testing.md)。

## 目录

- [时间线](#时间线)
- [各记录要点](#各记录要点)
- [这些记录不覆盖什么](#这些记录不覆盖什么)
- [反复出现的坑](#反复出现的坑)
- [新增一条发布验证](#新增一条发布验证)
- [相关页面](#相关页面)

## 时间线

「日期」是文件名里的 git 首次提交日；括号里是记录正文的工作期。环境列来自各记录自己的环境段落。

| 日期 | 记录 | 范围 | 环境（DSH / Node / 库） | 结论 |
|---|---|---|---|---|
| 2026-12-18（工作 12-17） | [开工前修正验收](./records/2026-12-18-prekickoff-acceptance.md) | 六个阻塞评审项的 DSN-free 领域参考实现（`prototype/preflight/`）+ 已采纳的 P1 / P2 / P4 + v0.4 复核修订；68 个 `node:test` 用例 | 无 DSH、无数据库；Node 24.22.3（安装器的 Electron 以 Node 模式运行）+ `--experimental-strip-types` | 68/68 通过；明确不是 S0——没有插件、没有 profile 改动、没有驱动 |
| 2026-12-18（工作 12-17） | [总体设计 v0.3 复核](./records/2026-12-18-v0.3-review.md) | 对架构评审 R1–R6、设计 v0.3 D8–D17、preflight 原型与 v0.2 残留的桌面复核；跑原型测试、对分类器做反例、`cordis_inspect` 审批与 `tools/pre-execute` | DSH `0.3.0-rc.2`；Node 24.22.3 | 方向正确；复现 1 个 P0（转义语义）、纠正 2 个 DSH 假设、3 项产品决策，当日修复或采纳；放行进入 S0 |
| 2026-12-18（工作 12-17） | [S0 集成风险验证](./records/2026-12-18-s0-verification.md) | 真实 profile 里的 spike bundle：Typert 一元 / 流、嵌入式对话、预设 + 子路径工具、设置与存储不重载、驱动冒烟、UI 边缘、审批文案 | DSH `0.3.0-rc.3`；Electron 44.11.5；Node 24.22.3 与 24.18；MySQL 8.4.13 与 5.7.44、PostgreSQL 14.25 / 17.12、OceanBase CE 4.4.2.1、Oracle 26ai Free、`node:sqlite` | S1–S5、S7 通过；S6 部分通过（Web 运行时保留不带 Alt 的 Enter 组合键；test-runtime 需要 tsconfig paths）；S5 通过并回写 6 项设计修订；两套运行时冒烟 28/28 |
| 2026-12-18（工作 12-17） | [M0 垂直切片](./records/2026-12-18-m0-verification.md) | 单包骨架 + 边界 / manifest 检查；owner 的 MySQL 读路径；策略、事务与脚本租约、有界结果、取消；preflight 迁入；P0 反例进回归 | DSH `0.3.0-rc.3`；Docker `mysql:8.4`；测试 113/113 | 通过，含用户在 DSH 里跑通「新建连接 → 测试 → 保存 → 运行 SELECT → 表格」；15 条发现回写 |
| 2026-12-18（工作 12-17 → 12-18） | [M1](./records/2026-12-18-m1-verification.md) | 连接列表 + 右键菜单 + 详情标签（r1）、表详情列 / 索引 / 外键 / DDL（r2）、PostgreSQL 适配器（r3）、CodeMirror 6 编辑器（r4）、导入导出 + 虚拟化网格（r5） | DSH `0.3.0-rc.3`；MySQL 8.4；PostgreSQL 14 / 17；测试 125 → 157 | 每轮代码完成；r1 由用户重启后实测，r2–r5 在记录关闭时待验 |
| 2026-12-18 | [M2](./records/2026-12-18-m2-verification.md) | AI 闭环：四个 `db_*` 工具 + `tools/pre-execute` 审批门、`/db` 命令、会话绑定、DBA 人设、`planner` facet；右侧 AI 面板；五次重启诊断 `/db`；D20 库作用域 | DSH `0.3.0-rc.3 → rc.4`（记录中途升级）；MySQL 8.4；PostgreSQL 14 / 17；测试 174 → 187 | Host 侧单元证明；`/db` 链路五次重启后查清；用户确认「目前正常了」；面板内审批卡可见性待验 |
| 2026-12-18（工作 12-18 → 12-20） | [M3](./records/2026-12-18-m3-verification.md) | 十二轮：库作用域、表编辑、`@` 主 / 对比连接、托管事务 UX、会话与例程、导出与计划树、SQLite、Oracle、OceanBase-MySQL、收口、per-record key 回归、UI 反馈、「选中即连接」 | DSH `0.3.0-rc.4`；MySQL 8.4、PostgreSQL 14 / 17、Oracle 26ai Free、OceanBase CE 4.4.2.1、SQLite（Electron fork）；测试 187 → 282 | 代码与文档完成（支持矩阵 v1、DBeaver 对比、`0.2.0-m3`）；Host 侧退出条件满足；浏览器侧逐轮补验 |
| 2026-12-20（工作 12-20 → 12-21） | [M4](./records/2026-12-20-m4-verification.md) | 十四轮：执行当前 / 全部、主题 / 字体、网格、格式化 / 生成 SQL / 发给 AI、环境标签、a11y、搜索 / 历史、值查看器、HTML / XML / XLSX 导出、性能与预算、UX 评审、导航 store、停读 + 续取 + 流式导出 | DSH `0.3.0-rc.4`；MySQL 8、PostgreSQL 14 / 17、Oracle 本地 Docker；测试 296 → 437 node + 26 vitest；版本 `0.2.0-m4` | `verify` 全程通过；UX 评审 P0 + 17 P1 已修；截图评审未做；DevTools 性能读数待验；`index.js` 拆分推迟 |

## 各记录要点

### 开工前修正验收

- 目标：为架构评审的六个「开工前」项提供可执行、无 DSN 的验收基线，供 S0 / M0 对照；明确不是产品、不是 S0。
- 验证了：caller 与授权（R1）、分类器只作保守风险标签、带 revision 的策略存储（R3）、有界结果存储（R4）、事务租约（R5）、四引擎 × 原生 / OceanBase 的产品模型、只含四个 `db_*` 的工具面、表编辑（P4）。
- 修订：`prepareRun` 改为纯函数（冻结清单 + SHA-256 摘要 + 一行 `displayReason`）、`requireConfirmable` 处理 `never`、`stringEscapes` 选项（`unknown` 且含反斜杠 → `split-error`）、`REPLACE` 拆成 delete + insert、脚本级连接租约、`oracle+oceanbase` 标 `deferred`。
- 边界：身份与策略存储尚未接真实的 `PeerScope` / `ToolRunContext` / storage domain；审批卡会把多行原因折叠成一行；分类器不是完整解析器。

### 总体设计 v0.3 复核

- 目标：独立桌面复核 v0.3 的架构评审、设计、验收文档与原型，决定 S0 能否开始。
- 降级的 S0 项：`ToolRunContext` 已带 `callId` / `agent.id` / `signal`；`ctx.approval.request` 可在工具 `execute` 内调用；`never` 策略确定性地拒绝每次审批；非 owner 的 Remote 调用被 Gateway 拒绝；`settings.section` 可注册，`Config.volatile()` 更新不需要重载插件。
- 发现并当日修复（+12 测试）：P0-1 转义语义——`\'` 被当成所有方言的转义，让 `DROP` 可以绕过审批，改为按连接探测的连接级事实；P1-2 审批模型过重 → 纯函数 prepare；P1-3 多语句只读脚本没有执行路径；P1-4 一刀切拒绝裸 `BEGIN / COMMIT / ROLLBACK`；P1-5 非 DBA 预设无法绑定连接；P2-6 若干分类与版本比较问题。
- 产品决策：低于最低版本的服务器推荐能力门禁而非硬阻断；接受「一会话一库」的限制；M3 作为首个发布。

### S0 集成风险验证

- 目标：在真实安装的 spike bundle 上证明七条 DSH 集成假设。
- 找到的根因：React 19 未捕获的渲染错误会卸载整个 DSH（白屏）→ 错误边界必需；`locale: NS` 槽位已经收到 `t`，再 `inject` 会重复；一个非法工具 schema 让整个预设 `agent-preset/invalid`；`retain` 必须传 `facets: { conversation: true }` 才会组装转写；Host 字段 `workbench` 遮蔽了同名方法。
- 驱动冒烟（两套运行时 28/28）：转义语义按服务器而异；`node:sqlite` 只能靠杀子进程取消；Oracle Thin 在 Electron 44 下可连；OceanBase 的 `version()` 是陷阱，用 `ob_version()`；每个驱动都要显式的值保真开关。
- 回写的设计修订：SQLite 走子进程 + `serialization: 'advanced'`；MySQL 家族始终走二进制协议；PostgreSQL `queryMode: 'extended'`；取消是 runner 的状态而不是服务器码；TLS 策略与版本来源按引擎。
- 推迟：生成式严格 RPC；侧栏折叠 / 拖拽分隔 / 大整数显示。

### M0 垂直切片

- 目标：正式单包骨架，一条 owner 的 MySQL 读路径，没有第二条执行路径。
- 验证了：边界与 manifest 检查；MySQL 适配器（连接、二进制 `execute`、能力探测、`KILL QUERY` 取消、只读会话、错误映射）；`RunRunner` 唯一循环；Remote `ctx.database`；113/113；用户在 DSH 里端到端跑通。
- 发现（15 条）：凭据引用必须是环境变量名；MySQL 预备协议拒绝 `BEGIN` / `CREATE DATABASE` → 这几类走文本 `query()`；`defineDomain` 下 zod 类型实例化过深 → 固定 zod 到 DSH 发布的版本；CJS 驱动打进 ESM Host 需要 `createRequire` banner；junction 安装不会把依赖装进 profile → 驱动必须打包；Remote 控制器不得用 `#private`。
- 推迟到 M1 / M4：结果标签取数、CodeMirror、网格虚拟化、CRUD 与导入导出、`ctx.shortcuts.register`。

### M1

- 目标：连接列表 UX、表详情、PostgreSQL 适配器、CodeMirror 编辑器、导入导出与虚拟化网格。
- 验证了：DSH 官方 `ctx.contextMenus` 服务；行身份由 Domain 从 `TableFacts` 派生；PostgreSQL 扩展协议 + `ReadyForQuery` 事务真值；CodeMirror 6；JSON 导入导出（只含定义与凭据引用）；虚拟化网格。
- 教训：驱动错误不得映射两次；PostgreSQL「不可见 ≠ 不存在」；`STATISTICS.EXPRESSION` 仅 MySQL 8.0.13+；缓存键用 `db\0table`；DSH 的 CodeMirror 不共享，需要自带；「断开仍可查询」改成「运行先连接」。
- 重新定义：「连接池」降为性能项——后来在 v3 完全放弃。

### M2

- 目标：AI 闭环与客户端 AI 面板，然后五次重启诊断 `/db`，再到 D20 库作用域。
- 验证了：`test/host/agent.test.ts` 17 例；四个工具 schema 过 `assertSupportedJsonSchema`；`tools/pre-execute` 是带 `next()` 的 waterfall；`never` 从 `approval.overrideOf(session) ?? config.policy ?? 'ask'` 读出并在弹卡前拒绝。
- 修复：存储表名必须匹配 `^[a-z][a-z0-9_]*$`（`aiSessions` → `ai_sessions`）；`pg` 把 `EXPLAIN (FORMAT JSON)` 解析成对象；Gateway 严格按位置绑定参数（`expected 3 argument(s), got 2`）。
- 被取代：`/db` 在 M3 r3 移除，改用 `@` 提及。

### M3

- 目标：首个发布所需的管理与编辑能力。
- 验证了：表编辑（`editMetadataOf`、参数化预览、digest 重算、单租约）；D21 主连接与只读对比连接；托管事务 UX；会话管理与例程；CSV / JSON / Markdown / INSERT 导出；SQLite、Oracle、OceanBase-MySQL 适配器；收口文档。
- 修复：per-record 存储键就是文件名（`::` 非法）→ `bindingKey` + `keySegment` 转义，假存储强制同一规则；PG `Client` 缺 `error` 监听会让 Host 崩溃；Oracle 的主键在 `all_indexes` 里只是一个 UNIQUE 索引；SQL*Plus 的 `/` 归属块终结符；NJS-098 改命名绑定。
- 留给用户：各轮「刷新页面后验证」清单，后来逐条补验。

### M4

- 目标：打磨——运行、主题、网格、格式化、a11y、搜索 / 历史、值查看器、额外导出格式、性能与预算、UX 评审、停读与续取。
- 验证了：快照测试钉住切分器迁移；主题走 DSH token；格式化器自研（`sql-formatter` 286.9 KB 超预算）；`useModalLayer`；`remote-descriptors.test.ts` 用 AST 校验参数；停读修复——此前只有 Oracle 遵守 `maxRows`。
- 修复：UX 评审 2 P0 + 19 P1 + 15 P2，修了全部 P0 + 17 P1 + 6 P2；`RunRegistry.sweep()` 从未被调用 → 30 s / 30 min 清扫。
- 推迟：截图级 UX 评审；DevTools 性能读数；总行数按钮；`index.js` 拆分；结果存储 TTL 固定 30 分钟；P2 清单。

## 这些记录不覆盖什么

- v2 / v3 重构之后的一切：DriverPack 工作区、`apiVersion 3`、可判别联合的事务状态、`maxBytes`、`continuable`、JDBC 桥、预设能力开关、`check:preset-drift`、浏览器 E2E、拆包客户端、四个 v2 存储域。这些见 [设计记录索引](../design/README.md)。
- 自 v1 起放弃的东西（不要在文档里复活）：`/db` 命令（→ `@` 提及）、XLSX 导出与 `fflate`、vitest / jsdom 组件测试、`src/shared/sql-split.ts`、`prototype/` 目录、`check-boundaries.mjs`（→ `check-architecture.mjs`）、单一 `client.js` 与 900 KB 预算、独立入口 `lib/sqlite-runner.js`。
- 真实的发布门禁：两轮 `verify` + 文档检查 + 浏览器 E2E，缺必需真库 URL 即失败——这是收口方案之后的产物，见 [发布验证流程](./release-verification.md)。

## 反复出现的坑

- 「槽位树 active」不等于「渲染」：每个槽位入口都要真实渲染一次；重复 `t` 的 bug 在 S2 与 M0 各漏过一次。
- 错误边界必须包住每个第三方入口——React 19 会卸载整个 DSH 根。
- Host 半边改动要重启 DSH；原地更新后已打开的页面要刷新才能拿到新 client。诊断从磁盘读（存储记录、diagnostics 表、会话事件日志），不信 UI 回显。
- 需要诊断之前就先写诊断：M2 的 `/db` 花了五次重启，一张几十行的 diagnostics 表让下一次变成「先读表」。
- 用真实现物探测：`::` 键 bug 与命令注册竞态只有把 staged bundle 对着真实存储 / 注册表跑才复现；假存储要执行与真实后端相同的规则（路径安全的键、参数个数）。
- DSH Gateway 严格按位置绑定参数——可选参数也占位（`expected 3 argument(s), got 2` 出现过两次）；显式传 `null` / `undefined`，并用 AST 测试守住。
- `#private` 字段在 cordis Proxy `this` 下会触发 V8 品牌检查——用 TypeScript `private`，并写进架构检查。
- 工具 schema 是 JSON schema 子集（`type` 单字符串、`enum` / `const` 标量、`additionalProperties` 布尔、`items` 单 schema）；一个坏 schema 让整个预设失效，且只在会话创建时暴露。
- 审批绑定一次调用：不建 ticket / store；prepare 是纯函数，`tools/pre-execute` 返回 `ask`；`never` 要在问之前识别并作为策略事实报告；`displayReason` 一行。
- 转义语义是连接事实不是方言常量：探测 `sql_mode` / `standard_conforming_strings`，`unknown` 且含反斜杠就拒绝；并配合协议层防线。
- 多语句是必须主动关闭的服务器行为：OceanBase 文本协议无视开关执行多语句，只有预备路径拒绝。
- 取消是 runner 的状态而非服务器错误码；`node:sqlite` 只能杀子进程取消，`Worker.terminate()` 会等语句结束。
- 值保真需要每个驱动显式开关，UI 只能信列元数据。
- 驱动必须在预算处停止读取——三个引擎整整一个版本都在静默缓冲完整结果集；要测「一千万行」的行为而不只是正确性。
- 「没有第二条执行路径」可以强制：回归测试扫描源码里 runner 之外的 `connection.execute(`，它抓到过流式导出的捷径。
- 存储键在 per-record 布局下就是文件名；域名与表名要匹配 `^[a-z][a-z0-9_]*$`；外部 id 进键必须经 `keySegment`；zod 固定到 DSH 发布的版本。
- 先量预算再动手：`sql-formatter` 287 KB → 自研；`fflate` 9 KB → 保留（后来随 XLSX 一起放弃）。
- 决策抄用户原话而不是设计散文：`/db` 被 `@` 取代、「继续取回 → 下一页」都来自实际使用。

## 新增一条发布验证

- 新记录放在 `./records/`，文件名 `YYYY-MM-DD-<主题>.md`，日期取首次提交日。
- 文件顶部加两行横幅，格式照抄任一现有记录（如 [S0 验证记录](./records/2026-12-18-s0-verification.md)）的前两行：第一行是 `> **历史记录** · 原文件 … · 首次提交 … · 状态：验证记录（已完成）`，第二行声明本文冻结、不再更新，并链接到发布验证流程、设计记录索引与本页。
- 正文记录目标、环境（DSH / Node / 数据库版本）、跑了什么、发现与修复、推迟项；记录只增不改。
- 门禁顺序与模板见 [发布验证流程](./release-verification.md)；日常命令见 [构建与检查](../development/build-and-checks.md) 与 [测试](../development/testing.md)。
- 带日期的历史记录不进 `docs/README.md` 的「按需索引」，也不进 `scripts/check-docs.mjs` 的当前文档列表。

## 相关页面

- [发布验证流程](./release-verification.md) — 当前的两轮发布门禁
- [构建与检查](../development/build-and-checks.md) · [测试](../development/testing.md) — 日常命令与真库矩阵
- [设计记录索引](../design/README.md) — 同期的历史设计记录
- [文档首页](../README.md) — 页面一览与文档约定
