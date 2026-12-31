# 对象浏览与数据编辑

本页说明连接详情标签里的对象浏览（库 / schema → 对象 → 列 · 索引 · 外键 · DDL · 数据）、连接级的「过程」与「会话」面板、表数据的在线编辑与乐观并发，以及无主键表怎么定位行。打开对象浏览的入口与连接侧栏见 [connections.md](connections.md)，结果网格的通用操作见 [results-and-export.md](results-and-export.md)。

## 目录

- [层级与对象类型](#层级与对象类型)
- [元数据与列信息](#元数据与列信息)
- [服务器会话](#服务器会话)
- [数据编辑](#数据编辑)
- [乐观并发](#乐观并发)
- [无主键表](#无主键表)
- [生成 SQL](#生成-sql)
- [相关页面](#相关页面)

## 层级与对象类型

对象浏览就是「连接详情」标签：左侧一栏是命名空间列表（库或 schema，标题取驱动 manifest 的 `namespaces[0].label`，没有就显示「库」），右侧是分区标签「表 · <命名空间>」；驱动声明 `catalog.routines` 时多一个「过程」，同时声明 `session.list` 与 `session.kill` 时多一个「会话」。导航位置（命名空间、分区、选中对象、对象分区）按连接持久化，重开标签回到原处。

对象列表的列：名称、类型、说明、命名空间、行数估算、注释。顶部有「在对象里查找：名称 / 类型」的文本筛选，列表里出现两种以上类型时再多一排类型 chip（「全部」加各类型及计数），chip 与文本筛选叠加。点一行进入对象详情。

| 类型 | 标签 | 「说明」列 | 「数据」分区与「生成 SQL」 |
|---|---|---|---|
| `table` | 表 | — | 有 |
| `view` | 视图 | — | 有 |
| `materialized-view` | 物化视图 | — | 有 |
| `foreign-table` | 外部表 | — | 有 |
| `sequence` | 序列 | `start · step · min · max · cycle`（产品给了哪项才显示哪项） | 无 |
| `trigger` | 触发器 | `BEFORE INSERT ON t`（时间 + 事件 + 表） | 无 |
| `type` | 类型 | — | 无 |
| `synonym` | 同义词 | `→ SCHEMA.NAME`，跨数据库链路加 `@dbLink` | 取决于底表 |
| `procedure` / `function` / `package` / `package-body` | 存储过程 · 函数 · 包 · 包体 | — | 无，在「过程」面板带签名列出 |
| `other` | 其他 | — | 无 |

带列的对象进入详情后有「列 · 索引 · 外键 · DDL · 数据」五个分区；同义词点进去直接打开它指向的对象：目标在当前列表里就按真实类型打开（名称与 schema 不区分大小写匹配），不在列表里按表引用描述；指向数据库链路的只提示「指向数据库链路，无法跳转」。「过程」面板列出名称、类型、签名（重载可分辨），点一行读源码；SQLite 不提供过程 / 函数，没有这个面板。

## 元数据与列信息

对象列表带注释与行数估算（只对 `table` 显示，形如 `≈1,234`），来源按驱动：

| 数据库 | 注释 | 行数估算 |
|---|---|---|
| MySQL / OceanBase-MySQL | `information_schema.TABLES.TABLE_COMMENT` | `TABLE_ROWS` |
| PostgreSQL | `obj_description(oid, 'pg_class')` | `reltuples`（序列不显示） |
| Oracle / OceanBase-Oracle | `ALL_TAB_COMMENTS.COMMENTS` | `ALL_TABLES.NUM_ROWS` |

这些是服务器的统计信息，不是精确计数。

侧栏的「搜索连接与对象」框输入 ≥ 2 个字符即调 `catalog.search`（`searchObjects`）搜当前连接的对象，最多返回 100 个命中，超出提示「结果已截断」；命中项直达对象详情。列表读取按 generation 缓存 `catalog.listCacheTtlMs`（默认 30 秒），自动提交 run 里提交过的 DDL、事务提交或对象详情的「⟳」会失效缓存。

对象详情的「列」分区列：名称、类型（逻辑类型 + 原生类型）、可空、键（行身份列显示 `primary-key` / `rowid` / `unique-key`）、标记（生成列 · 标识列）、可编辑、注释、默认值。列名悬停显示注释、默认值、精度 / 小数位 / 长度 / 无符号、来源表列。「索引」分区显示名称、类型（主键 · 唯一 · 普通 · 全文 · 空间，部分索引加标注）、列（含排序方向）、方法；「外键」分区显示名称、列、引用表与列；「DDL」分区显示驱动返回的 DDL，可「复制」，驱动未声明 `catalog.ddl` 时提示「当前驱动未提供 DDL」。

没有列类型的对象（序列、触发器、类型等；只有表 / 视图 / 物化视图 / 外部表带列）不显示「数据」分区、「查看数据」与「生成 SQL…」下拉。

## 服务器会话

「会话」分区列出服务器上的其它会话：Id（工作台自己的标「当前」）、用户@主机、库、命令、时间、状态、等待（wait event）、被阻塞（阻塞者 id，悬停显示阻塞者）、语句。Host 用一条短会话读 `session.list`，不借保持中的浏览会话。

两个动作按驱动 `session.kill` limits 的 `modes` 显示：「取消查询」（`cancel`）只中断这条会话正在执行的语句，会话保留，先弹非破坏性确认；「断开会话」（`terminate`）结束会话，未提交事务回滚，弹危险确认。工作台自己的会话两个按钮都禁用，Host 侧也再次拒绝（`database/permission-denied`）；只读连接不能结束会话。各产品支持的模式见 [支持矩阵](../drivers/support-matrix.md)（Oracle 仅 `terminate`，需 `ALTER SYSTEM` 权限）。

## 数据编辑

「数据」分区载入前 200 行（受工作区的 `results.maxMb` 预算），工具条有「刷新数据」「新增行」「放弃更改」「生成预览（不执行）」、统计（已载入行 · 修改单元格 · 删除 · 新增）与「快速筛选已载入行」。双击单元格或按 Enter / F2 编辑，Delete / Backspace 清空，方向键在可编辑单元格间移动，Tab 离开网格；单元格旁的「…」打开长值编辑器（多行文本 / 完整 JSON）。行首按钮「删除」标记删除（再点「撤销」），「新增行」追加待插入行（「移除」可去掉）。生成列、标识列、行身份列与 `unknown` 逻辑类型的列不可编辑，列头 🔒 说明原因。

所有修改合并为一次 `previewEditBatch`（最多 1,000 个操作）：Host 用驱动的 `edit.build` 生成 DML（同列集合的连续 INSERT 经 `buildBatch` 合并成多行 INSERT，按 30,000 个占位符预算切分），返回 `previewId`、`digest`、过期时间与每条语句的摘要和预览文本。预览面板列出这些 DML 后点「确认应用（一次提交）」，再过一次「应用数据修改」确认，Host 的 `applyEdit` 才执行：重新 describe 表核验行身份、在同一个 Host 事务里跑全部语句、任一 UPDATE / DELETE 影响行数为 0 即 `database/edit-conflict` 并整体回滚，服务器若把 COMMIT 变成 ROLLBACK 也按冲突处理。应用期间复用对象数据编辑区原有的单行状态，不弹框、不另加卡片：已完成的修改/查询阶段留在同一行，当前阶段的「数据修改语句执行中…」或「查询语句执行中…」在末尾实时计时；成功后通知修改耗时、查询耗时、总耗时与影响行数。预览只能消费一次，digest 或 generation 不匹配报 `database/approval-stale`，需要重新预览。冲突时当前修改保留在网格里，可「刷新数据」对比后重新预览或放弃。

只读连接（`access` 为 `read-only`）不提供数据编辑；驱动未声明 `data.edit` 时分区提示「数据编辑不可用」。

## 乐观并发

编辑器读到的原始行会随每条 UPDATE / DELETE 一起发回：`expected` 携带原行的可比列，方言层把这些值加进 WHERE，于是行在预览与 apply 之间被别人改过或删掉时语句匹配不到任何行，Host 报 `database/edit-conflict` 并把整个 apply 回滚——绝不会静默无操作。

| 产品 | 参与比对的列 | 备注 |
|---|---|---|
| PostgreSQL | 除 json / xml 外的列（`jsonb` 参与） | |
| Oracle / OceanBase-Oracle | text / bool（排除 DATE / TIMESTAMP / INTERVAL 与 LOB / JSON / XMLTYPE）、NUMBER 家族、RAW | 无主键堆表按 ROWID 定位 |
| MySQL / OceanBase-MySQL | 除 bytes / unknown 外的列 | 开启 `FOUND_ROWS`，UPDATE 的影响行数按匹配行计 |
| SQLite | 除 bytes / unknown 外的列 | `rowid` 或 `INTEGER PRIMARY KEY` 为行身份 |

客户端只把能往返的标量放进 `expected`：逻辑类型为 bool / integer / number / decimal / text / date / time / timestamp / timestamptz / interval，且单元格是 null / bool / number / int64 / decimal / text / temporal；bytes、JSON、数组、opaque 与未分类列不参与。

## 无主键表

只有主键或驱动给的 rowid 被隐式信任。表没有主键时 Host 返回 `database/row-key-required` 并附上候选的非空唯一键，编辑网格在确认前只读，顶部提示「该表没有主键或 rowid。请先选择用于定位要修改 / 删除行的非空唯一键」；点「使用唯一键 <索引>（<列>）」确认，「更换定位键」可换。没有任何候选的表没有稳定行身份，Host 视为只读，不载入网格。

你选的定位键是预览 digest 的一部分；`applyEdit` 在预览时和开事务前各重新 describe 一次：行身份变了（表结构变了、键不再合格）报 `database/approval-stale`，要求重新预览；选了不在候选里的键报 `database/row-key-invalid`。

## 生成 SQL

对象详情右上角的「生成 SQL…」下拉按当前对象描述生成 SELECT / INSERT / UPDATE / DELETE 骨架（「SELECT 查询」「INSERT 插入」「UPDATE 更新」「DELETE 删除」），在新 SQL 标签打开，不自动执行；「查看数据」等价于在新标签里打开 `SELECT *`。标签的用法见 [sql-editor.md](sql-editor.md)。

## 相关页面

- [connections.md](connections.md)：连接侧栏、显式连接与浏览会话
- [sql-editor.md](sql-editor.md)：生成 SQL 落到的 SQL 标签
- [results-and-export.md](results-and-export.md)：结果网格与导出
- [troubleshooting.md](troubleshooting.md)：`edit-conflict`、`row-key-required` 等错误
- [../drivers/support-matrix.md](../drivers/support-matrix.md)：各产品的对象类型、`session.kill` modes 与 `data.edit` 行身份
