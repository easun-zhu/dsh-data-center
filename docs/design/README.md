# 设计记录索引

本页索引 `docs/design/` 下的六份设计记录。它们都是**冻结的历史记录**：每份文件顶部有横幅说明原文件名、首次提交日期与状态，正文保持提交时的内容，不再更新；文内相对链接按旧的 `docs/` 目录布局书写，不做维护，可能指向已经移动或删除的文件。记录与当前契约页冲突时，以当前页面为准——下表「当前落点」列告诉你去哪页看现行行为。

## 记录一览

「日期」是文件名里的 git 首次提交日；记录正文里的工作日期可能更早。

| 日期 | 记录 | 主题 | 状态 | 当前落点 |
|---|---|---|---|---|
| 2026-12-21 | [架构改造方案（v2）](./2026-12-21-architecture-refactor-plan.md) | DriverPack 化、能力由 Host 下发、统一运行时、四个存储域、生成式 RPC、垂直切片 | 已实施；运行时基础、控制面与 Driver SDK v2 部分被 vNext 实施计划取代，Driver SDK v3、事务状态与结果模型被驱动改造方案修订；§1.3 不变量与 §1.2 非目标仍为现行 | [架构概览](../architecture/README.md) |
| 2026-12-21 | [v2 四项能力恢复设计](./2026-12-21-v2-capability-restore-design.md) | 富工具卡片、归一化计划树、唯一键确认、可保留的浏览会话 | 已实施；四项能力后来由 v3 细化（OB-Oracle 共用计划树路径；pinned-browse 不变） | [受管运行时与会话](../architecture/runtime-and-sessions.md) |
| 2026-12-22 | [vNext 优化改造实施计划](./2026-12-22-vnext-implementation-plan.md) | 身份与秘密、单次授权、SessionRuntime 与 WorkScheduler、outbox 终态、Driver SDK v2、产物存储、客户端拆包 | 已实施（步骤 A–H 全部完成）；若干机制后被 v3 重塑（Driver SDK v2 → v3、事务状态、结果源分组） | [受管运行时与会话](../architecture/runtime-and-sessions.md) |
| 2026-12-24 | [驱动改造方案 v3（完整版）](./2026-12-24-driver-optimization-plan.md) | Driver SDK `apiVersion 3`：`results[]`、错误模型、值与列元数据、目录深度、sidecar、SDK 侧预留 JDBC 接口 | 已实施（13 步全部完成）；契约细节被 v3 收口方案修订（事务状态联合、结果源分组、`hasMore` 语义、`maxBytes` 必填） | [v3 审查收口方案](./2026-12-25-v3-review-closeout.md) · [驱动与数据库](../drivers/README.md) |
| 2026-12-25 | [驱动 v3 审查问题修复与最终收口方案](./2026-12-25-v3-review-closeout.md) | 冻结 v3 契约：会话 `authoring` 重切分、事务状态可判别联合、组级结果源、`hasMore` 唯一开关、`verify:release` 两轮门禁 | 已实施；与驱动改造方案冲突时以此为准 | [受管运行时与会话](../architecture/runtime-and-sessions.md) · [发布验证流程](../verification/release-verification.md) |
| 2026-12-27 | [JDBC 驱动接入设计（方案 A：Java sidecar）](./2026-12-27-jdbc-driver-integration.md) | 一个驱动组一个 JVM、信任链（识别 → 信任 → 测试加载 → 快照）、桥接协议、预设即数据 | 已实施；部分 RPC 名在实施后演化（`loadJdbcDriver` → `testJdbcDriver` + `saveJdbcDriver`） | [JDBC 桥内部](../drivers/jdbc-bridge.md) |

## 决策演进

- Driver SDK `apiVersion`：1（架构改造方案）→ 2（vNext 步骤 E）→ 3（驱动改造方案；收口方案冻结为 3，不出 v4）。
- 连接归属：`ConnectionManager` 单一所有者 → `SessionRuntime` + `LeaseTable` + `GenerationReaper`（vNext 步骤 C）。
- facet 访问：`DriverSession` 上的可选属性（`session.transaction?` …）→ 显式 `facets` 映射（vNext 步骤 E）。
- `dialect` 从 `ProductRuntime` 移到会话（驱动改造方案 §1.8），因为转义取决于会话状态（`sql_mode` / `search_path`）。
- 事务状态：`TransactionStatus` 布尔（`open` / `aborted`）→ 可判别联合 `none | open{aborted, isolation, readOnly} | ended{disposition}`（收口方案 §2.2）。
- 结果模型：一条语句一个结果 → `results[]` + `next()` → 组级 `ResultSource`（`fetchMore(sourceId)`、`run/terminal.sourceIds`）（收口方案 §2.3）。
- 导出格式：4 种（`csv / jsonl / json / insert`）→ 7 种（+ `markdown / html / xml`）；XLSX 被放弃。
- 预设挂载：静态 `tools` 行 → Host 按策略开关注册、`agent/created` 挂工具。
- RPC 命名：点分名（`connections.*`）→ 单一命名空间 `database` 下的平铺名。
- Client 体积：单一 `client.js` 850 KiB 预算 → 懒加载 chunk（`workbench / settings / editor / i18n-en`）。
- SQL 词法：静态 `SqlAuthoringProfile` 作门禁输入 → 只做编辑提示，执行按会话有效 `authoring` 重切分（收口方案 §2.1）。
- JDBC：预留设计（驱动改造方案 §6）→ 「设计阶段、不承诺」（收口方案 §0.3）→ 随 `driver-jdbc` 发布。
- SQLite 执行计划：vNext 声称恢复 `planner.estimated` → 后来反转，驱动不声明 `planner.*`。

## 不要再当作现状的内容

- `apiVersion` 1 或 2——现为 3，由 `z.literal(3)` 与 `validateManifest` 强制。
- `DriverSession` 上的可选 facet 属性——现为显式 `facets` 映射。
- `ConnectionManager` / `CapabilityCache` / `CursorManager`——现为 `SessionRuntime` / `GenerationReaper` / `LeaseTable` / `WorkScheduler`，应用层只依赖 `*-runtime-port.ts`。
- 切分器在 `shared/sql-boundaries.ts`——唯一副本在 `packages/driver-sdk/src/sql-boundaries.ts`（`@dsh-data-center/driver-sdk/sql`）。
- `TransactionStatus {open: boolean, aborted: boolean}` 与「`open=false` → 隐式提交」的 Host 推断——现只认 `status()` 回报的 `disposition`。
- `hasMore` 在四处交叉核对——现为唯一开关，含义是「续取此刻能取到更多」；不可续取的截断以 `truncated` 原因表达。
- 一条语句一个结果、`run/terminal` 带 `resultIds`、按 result id 释放——现为组级结果源与 `releaseResultSource`。
- `warnings?` 可选、`fetch` 返回空页——现为必填，无游标报 `unsupported / DC_NO_ACTIVE_CURSOR`。
- 存储域版本 1 多表、连接导入导出文件 `version: 2`——现为四域版本 2、连接文件版本 3。
- 公开 `generationId` 由凭据指纹派生——现为随机不透明 id，生产路径没有未加盐的秘密摘要。
- 点分 RPC 名、`client-chunks/` + `currentScript` URL 方案、`exporters` chunk——从未成为现状或已移除。
- 导出只有 4 种格式、`CellValue.json { value }`、`ObjectKind` 只有 6 种——现为 7 种、`json { raw }`、13 种。
- `transaction.savepoints` 作为未来 feature id——保存点以 `transaction.managed` limits 发布，能力 id 仍是 13 个。
- `dataCenterUi` / `registerClientFeature`、`catalog.snapshot` + Schema Diff——从未发布。
- 「dsh 设置 → 数据库工作台」——现为工作台页头的五个设置弹框。
- JDBC「仅设计、不承诺」与 RPC 名 `loadJdbcDriver / javaRuntime / setJavaHome`——已发布，RPC 现为 `testJdbcDriver / saveJdbcDriver / testJavaRuntime / setJavaSettings`。
- 「SQLite 恢复 planner」——已反转，SQLite 不提供执行计划。
- 真库测试「只显式 skip」——`npm test` 仍然如此，但 `verify:release` 缺必需 URL 直接失败。

## 阅读顺序

- 想知道某个机制为什么存在：先读 [架构改造方案](./2026-12-21-architecture-refactor-plan.md) 的 §1.2 非目标与 §1.3 不变量（这两节仍为现行），再按上表顺序看它怎样演进。
- 想核对 Driver SDK v3 契约的来龙去脉：[驱动改造方案](./2026-12-24-driver-optimization-plan.md) → [收口方案](./2026-12-25-v3-review-closeout.md) §2 冻结契约 → §6 不应再采用的修补方式。
- 想理解 JDBC 的信任链与 JVM 分组：[JDBC 驱动接入设计](./2026-12-27-jdbc-driver-integration.md) §2.2、§4、§9。
- 想知道当时的验证结论与环境：见 [验证记录索引](../verification/README.md)。

## 相关页面

- [架构概览](../architecture/README.md) — 当前分层与贯穿原则
- [受管运行时与会话](../architecture/runtime-and-sessions.md) — SessionRuntime、结果源、事务、任务的现行契约
- [驱动与数据库](../drivers/README.md) · [JDBC 桥内部](../drivers/jdbc-bridge.md) — 驱动侧现行契约
- [验证记录索引](../verification/README.md) — 同期的历史验证记录
- [文档首页](../README.md) — 页面一览与文档约定
