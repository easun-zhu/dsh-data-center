> **历史记录** · 原文件 `docs/v2-四项能力恢复设计.md`（v2 四项能力恢复设计）· 首次提交 2026-12-21 · 状态：已实施；四项能力后来由 v3 细化（OB-Oracle 共用计划树路径；pinned-browse 不变）
> 本文冻结，不再更新；当前契约见 [架构概览](../architecture/README.md)。索引：[设计记录](README.md) · [验证记录](../verification/README.md)。

# v2 四项能力恢复设计

> 适用范围：`0.3.0-v2`。约束仍以 [架构改造方案](./dsh-data-center-架构改造方案.md) 为准：核心不识别数据库产品，所有物理连接只归运行时，目标/授权/审批由 Host 权威判定，不恢复旧 store/RPC/数据格式。

这次补回的四项能力都不是第二套数据库访问通道：

| 能力 | 归属 | 不改变的东西 |
|---|---|---|
| 富工具卡片 | Host 有界展示投影 + Client DSH `tool.call.toolview` | 规范工具结果仍归模型；审批仍走 DSH 标准审批卡 |
| 归一化计划树 | DriverPack 解析原始计划 → SDK `PlanOutcome.tree` → Client 通用视图 | 不重写优化器，不丢原始计划文本 |
| 唯一键选择确认 | Host 重述元数据并强制确认 → 现有编辑预览/事务通道 | UPDATE/DELETE 仍参数化、摘要绑定、单事务原子应用 |
| 可保留的浏览会话 / 断开 | `ConnectionSessions` 持有 `pinned-browse` 租约 | 不是通用连接池；事务、游标、导出继续用自己的租约 |

## 1. 富工具卡片

### 问题

v2 的四个 `db_*` 工具只有通用 JSON 文本展示。AI 调用后，用户很难从大段 JSON 里看出连接环境、逐条 SQL、影响行数、结果表格和计划树。

### 设计

- 工具成功返回时，DSH 的 `output.presentationMeta` 持久化一份**有界的展示投影**，`tool.call.toolview` 按键 `db_read` / `db_execute` / `db_explain` 渲染，`db_inspect` 保持 DSH 通用视图。
- `db_read` / `db_execute` 卡片展示连接名与环境色、逐条 SQL、分类、状态、影响行数 / 行数、耗时、错误，以及结果小网格。最多 100 行、单元格 200 字符；更大的结果只留在规范结果与模型文本里。
- `db_explain` 卡片展示 SQL、实际/估计模式与归一化计划树，原始计划文本仍在正常解释结果中。
- 卡片元数据是纯展示层：不携带凭据、结果 ID 句柄、完整 canonical `CellValue` 数组或可执行权限。工具错误没有成功元数据时，卡片从调用参数回退到 pending / error 摘要，不编造结果。
- 新共享类型在 `shared/tool-presentation.ts`；Host 投影在 `host/tool-presentation.ts`；Client 纯模型在 `workbench/tool-card-model.ts`，与 React 组件分开测试。

## 2. 归一化计划树

### 规范形状

`@dsh-data-center/driver-sdk/wire` 的 `PlanOutcome` 新增可选的 `tree: PlanTree`：

```ts
interface PlanNode {
  depth: number                 // 先序深度优先的层级
  operation: string             // 驱动原文里的算子/访问名，不翻译成虚构的统一算子
  table?: string
  index?: string
  estimatedRows?: number
  actualRows?: number
  cost?: number
  actualTimeMs?: number
}
interface PlanTable { name: string; index?: string; estimatedRows?: number; actualRows?: number }
interface PlanTree { nodes: PlanNode[]; tables: PlanTable[] }
```

可选字段的含义是“该驱动/模式没给就没有”，不用 0 冒充未知。节点数上限 60、表数上限 30；截断只影响展示树，原始文本/raw 保持完整。

### 驱动所有权

- MySQL / OceanBase-MySQL：DriverPack 的 `planner.ts` 解析 `EXPLAIN FORMAT=JSON` 的嵌套 block 或 OceanBase 的扁平算子数组。
- PostgreSQL：`planner.ts` 解析 `Plan` / `Plans` JSON，保留层级、估算/实际行数、成本、实际耗时。
- Oracle：DriverPack 解析自己请求的 `DBMS_XPLAN.DISPLAY(... 'BASIC +ROWS +COST +PREDICATE')` 文本表格，按缩进生成层级；仅有文本或无法识别时返回 `tree: undefined`。OceanBase-Oracle 没有独立的计划实现：它与 Oracle 共用同一条 `EXPLAIN PLAN` + `DBMS_XPLAN.DISPLAY` 路径（probe 读 `PLAN_TABLE`，不可读时降级为 `privilege` / `probe-failed`），当前无真租户环境，状态为“按 Oracle 模式启用、待真库复核”。
- SQLite 声明 `planner.estimated`：DriverPack 执行 `EXPLAIN QUERY PLAN`，`text` 为 detail 行原文，`raw` 保留 `id/parent/detail` 行，`tree` 按 `parent` 计算深度（`SCAN/SEARCH <table>`、`USING [COVERING] INDEX <idx>` 提取表与索引）；不声明 `planner.analyze`，probe 会实际执行一次 `EXPLAIN QUERY PLAN SELECT 1` 校验可用性。
- MySQL `EXPLAIN ANALYZE` 等文本模式在没有可靠结构时只显示原文；不把猜测的层级伪装成结构化事实。

核心 Host 只透传 SDK 形状，Client `PlanTreeTable` 只读 `tree`。没有 `tree` 时显示服务器原文与“未归一化”的提示；保留“查看原始计划”切换，raw 仍在 `<details>` 中。

## 3. 唯一键选择确认

### 为什么需要确认

主键或驱动给出的隐藏 `rowid` 可以默认可信；非主键唯一索引不一样：它可能是业务字段，可能可空（多个 NULL 不唯一）、部分索引或表达式索引。把它静默当成行定位键，既可能让编辑能力误开，也会让用户不知道 UPDATE/DELETE 到底凭什么定位一行。

### 元数据与确认

- `ObjectDescription.rowIdentityCandidates` 是可选的 `{ index, columns }[]`，只由驱动填写实际可用的候选：非主键、非部分/表达式索引、强制唯一、所有列非空。MySQL / PostgreSQL 在本版本填充；Oracle 只自动信任主键，其他对象仍只读；SQLite 仍用主键或 rowid。
- 客户端在“数据”页先载入前 200 行；无主键 / rowid 时必须先点“使用唯一键 `index`（列列表）”确认。确认前新增、编辑、删除、预览都禁用；可“更换定位键”。
- RPC `TableEditRequest` / `TableEditBatchRequest` 新增可选 `confirmedKey: string[]`。它是**人类选择意图**，不是授权来源。
- Host 在 preview 时重新 `describe`，用 `confirmedRowIdentity` 校验：有主键/rowid 用驱动身份；否则从当前候选匹配用户选中的列顺序；缺失返回 `database/row-key-required`，不匹配/没有候选返回 `database/row-key-invalid`。人工快照/过期候选无效。
- 选定身份会写入预览存储并进入摘要计算。`applyEdit` 在开启事务前再次 `describe` 并校验同一身份；键消失、变可空、变成部分索引或新增主键都使预览失效，不能沿用旧 `previewId`。
- 无任何稳定身份的视图/表只读，连 INSERT 也不通过编辑通道；不再允许无键插入绕过网格规则。唯一键确认后 INSERT 仍可直接用普通列值，不需要 key cell。
- 确认只对当前对象描述/候选集有效；候选集、对象引用或数据重述改变后客户端清除选择，由 Host 错误 `row-key-required` / `row-key-invalid` 触发重新确认。主键仍不需要确认。

UI 与 Host 共用现有 `previewEditBatch` → `applyEdit` 链路，无新增写入口；错误码新增到 `ERROR_CODES`，RPC 参数 schema 也限制列名数组。

## 4. 可保留的浏览会话与显式断开

### 边界

- **保存的连接**：`ConnectionRecord` 与凭据，长期存在，直到用户删除。断开不删除它们。
- **可保留的浏览会话（pinned-browse）**：连接页显示“已连接”的真实含义。Host `ConnectionSessions` 持有一条 `DriverSession`，只用于串行短元数据读取（命名空间、对象列表、描述、DDL、例行程序、搜索）。不承接事务或游标。
- **操作自己的租约**：SQL run 用 `ephemeral-run`；显式事务用 `transaction` 直到 COMMIT/ROLLBACK；未取完结果转交 `result-feed`；导出用 `task-run`；测试/能力探测用 `probe`。它们各自按既有 TTL、完成、取消和失效规则回收，不因为浏览会话被访问而续命，反之它们存在时浏览会话也不算空闲。

这不是连接池：每个连接最多一条 pinned 租约、全局最多 `browse.maxPinned`（默认 4）条；空闲的旧 pin 按 LRU 先回收，忙的 pin 不抢。所有 pin 计入现有 `maxSessionsPerConnection=4` / `maxOpenSessions=32` 配额。连接页空闲时保留一条 pin 是显式动作的有限资源，不保存到磁盘，不在 DSH 重启后自动恢复。

### 生命周期

1. **打开工作台 / DSH 启动**：不拨号。没有 pin 的连接显示“未连接”；打开页面只读取连接记录和元数据，不把 `selectedConnectionId` 当成必须连接的授权。
2. **选中连接 / 点“连接” / 首次需要它的操作**：`connectConnection(connectionId, expectedRevision?)` 通过 `ConnectionResolver` 解析权威定义并获取 `pinned-browse` 租约。同一连接并发请求共享一个 in-flight Promise；`expectedRevision` 过期不连接。成功后可读取能力快照。
3. **浏览元数据**：`CatalogService` 的短读通过 `ConnectionSessions.checkout(definition)`；若同代 pin 空闲，借用并把 `lastUsedAt` 推后；若忙或没有 pin，则开一个普通短 `browse` 租约，读完释放。驱动报 disconnect/protocol/unknown 时坏掉的 pin 销毁而不是复用。
4. **SQL 执行 / EXPLAIN**：使用各自专用租约。客户端在运行、EXPLAIN 前会按需连接；若连接失败，不执行 SQL。自动提交 run 完成且没有结果源时立即释放；还有下一批结果的最后一条语句把租约交给 `ResultSourceManager`，取完/关闭结果释放；结果源默认空闲 5 分钟关闭，结果缓冲独立保留默认 30 分钟，读已缓冲行不续期。
5. **手动事务 / 表编辑应用**：显式事务从 `beginTransaction` 到提交/回滚保留独立租约，默认空闲 5 分钟回滚回收；表编辑只在 preview 用短 `browse`，apply 用单事务，提交或回滚完成立即释放。
6. **空闲回收**：Kernel 每秒 `sweep(now)` 调用 `ConnectionSessions.sweep`。若 pin 正被借用或该连接还有别的活动租约，只推后 idle；否则 `now - lastUsedAt >= browse.idleMs`（默认 15 分钟）释放物理会话、移除状态。状态轮询、心跳不续期。空闲淘汰不会使 `generation` 永久失效。
7. **显式断开**：右侧菜单 / 连接详情头部 / `disconnectConnection` 执行连接级撤销：先 fence/close pin（进行中的连接尝试 final-check epoch 后丢弃晚到会话），再取消该连接的运行任务、结束结果源、回滚/销毁事务、取消导出；保留连接记录与凭据。运行中 SQL 不自动重放，再点执行会按需重新连接。
8. **连接记录/凭据/驱动变化或 DSH 关闭**：继续走已有 `invalidateConnection` / `evictDriver` / shutdown；pin 也立即 fence 并释放，旧审批、编辑预览和续取都按 generation 失效。

### API 与观测

- `listConnectionSessions(): ConnectionSessionView[]` 只返回 Host 内存里的连接态 pin（`state:'connected'`、generation、连接/最近使用/到期时间、busy）。
- `connectConnection(connectionId, expectedRevision?)` 返回同形的 view；`disconnectConnection(connectionId)` 关闭并结算该连接。
- Client 以 `listConnectionSessions` 作为 bootstrap 快照，并由 Host `watchControl` 失效流（连接/凭据/目录/任务/工作区事件）推动刷新，显式连接/断开成功后更新镜像，无常驻轮询；连接圆点、工具栏状态、详情页头都读取 Host 会话态，而不是“有 snapshot 就显示已连接”。`ConnectionView` / 存储域结构不因连接态而改写。
- `ConnectionSessions`（运行在 `SessionRuntime` 之上）提供 `pinned-browse` 租约种类和按连接活动租约计数（仅用于空闲判断）；`RuntimeConfig.browse` 提供 `maxPinned`（1–16，默认 4）。`diagnostics` 的 `openSessions` 等现有指标包含 pin，便于确认不会无限增长。

### 与旧版差异

旧版“选中即连接”保留为 UI 的显式动作；区别在于连接现在有默认 15 分钟 idle 回收、全局 pin 上限、可单独显式断开，并且不再用一条浏览连接承担执行。交互连接不需要用户拿到裸 DriverSession：客户端只持有连接 id 和可撤销的 Host 状态。

## 验证点

- `test/runtime-connection-sessions.test.ts`：连接去重、元数据复用 pin、idle 释放、重新连接、显式断开清理事务、定义变更失效 pin、LRU 上限。
- `test/plan-normalization.test.ts`：MySQL/OceanBase、PostgreSQL、Oracle 的计划归一化及文本回退。
- `test/edit.test.ts`：无确认拒绝、错键拒绝、合法确认、apply 前重新校验、无键只读。
- `test/tool-presentation.test.ts`：工具元数据有界投影、卡片模型、降级分支、计划元数据。
- Driver tests 额外覆盖候选唯一键来自真实驱动元数据；`npm run verify` 负责类型、构建、架构边界和清单。
