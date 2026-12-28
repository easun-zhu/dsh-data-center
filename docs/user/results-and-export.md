# 结果网格与导出

本页说明结果区：流式取回与「下一页」续取、网格的排序 / 过滤 / 列设置与值查看器、多结果集与命令标签卡、单元格值的显示规则、服务器消息内联、复制，以及走 Host 后台任务的导出格式与产物保留。任务列表本身见 [history-and-tasks.md](history-and-tasks.md)。

## 目录

- [流式结果与续取](#流式结果与续取)
- [网格](#网格)
- [多结果集与命令结果](#多结果集与命令结果)
- [单元格值](#单元格值)
- [列头提示](#列头提示)
- [服务器消息内联](#服务器消息内联)
- [复制](#复制)
- [导出](#导出)
- [导出任务在哪里看](#导出任务在哪里看)
- [相关页面](#相关页面)

## 流式结果与续取

首批只取 `fetchSize` 行（默认 200，「常规」里可调），结果区底部「下一页」再取一批，「查看全部」一次取到单结果预算上限（行数与字节先到为准）。续取不重查，各库机制：

| 数据库 | 续取方式 |
|---|---|
| PostgreSQL | `pg-cursor` 命名 portal，不依赖 `ORDER BY` |
| MySQL | 按 offset |
| Oracle / SQLite | 游标 |

续取的边界：

- 只有 run 里最后一条自动提交语句的结果可以续取，且必须在结果预算内。
- 读缓冲行不延长结果 TTL；闲置的结果源会释放它钉住的会话，行保留到 TTL 到期。
- 结果被截断时带 `truncated` 原因数组，取值为 `row-limit`（行数上限）/ `byte-limit`（字节上限）/ `total-bytes`（总字节上限）/ `statement-limit`（语句上限）/ `not-continuable`（不可续取）/ `projection`（投影）。每个结果源另有 `sourceState`：`open` 表示仍可续取，`closed` / `expired` / `detached` 分别表示源已关闭、已过 TTL、已与会话分离。

## 网格

- 只渲染可视窗口内的行，大结果不卡界面。
- 列头三态排序，按住 Shift 追加排序键。
- 行 / 列过滤。
- 列显示 / 隐藏 / 拖宽，持久化保存。
- 双击列头自适应宽度。
- 列头右键「固定列」：冻结到当前列及其左侧。
- 值查看器四种模式：文本（带行号 / 换行）、JSON 树 + 路径复制、十六进制、图片预览。

## 多结果集与命令结果

结果区按语句顺序列出多结果集标签：单语句的 `结果 1`、`结果 2`，多语句的 `语句 2 · 结果 1`。DML / DDL 的 `status` 结果不是空表格，而是命令标签卡（如 `INSERT 0 3`、`CREATE TABLE`），附「影响 / 实际变更」行数；网格上方的摘要行显示命令标签与 `CALL` 的 OUT 参数。

## 单元格值

| 情况 | 显示 |
|---|---|
| JSON 列 | 保留服务器原文（淡色），双击在查看器里看 JSON 树，大整数不丢精度 |
| `NaN` / `Infinity` | 按文本显示 |
| 被截断的大值 | ✂ 与「已截断（原长 N）」 |
| 超过 512 字符 | 单元格裁到 512 字符；复制 / 查看器仍是完整值 |

结果统一用 `CellValue` 判别联合表示——二进制、精度整数、decimal、时间、JSON、数组、opaque 都不靠字符串前缀猜。

## 列头提示

悬停列头显示该列的注释、默认值、精度 / 小数位 / 长度 / 无符号、来源表列。

## 服务器消息内联

PostgreSQL 的 NOTICE / WARNING、MySQL 的 warnings、PL/SQL 编译警告（info / notice / warning）跟报错一样原地显示在产生它的结果标签或命令标签卡上：级别、code / SQLSTATE、正文；warning 琥珀色并计入 ⚠ 数；超过 10 条折叠为「显示全部 N 条」，可一键复制。续取「下一页」时产生的消息挂在那个结果集上；「消息」总览逐条列出。SQL 执行错误走红色错误卡片，不在消息之列。

## 复制

| 范围 | 格式 |
|---|---|
| 列 | `tsv` / `csv` / `json` |
| 行 | `tsv` / `csv` / `json` / `insert` / `markdown` |

## 导出

结果区一个「导出」下拉，所有格式都作为 Host 后台任务运行：

| 格式 | 说明 |
|---|---|
| `csv` | UTF-8 BOM + CRLF，Excel 直接识别（不提供 XLSX）；列名、数据与 NULL 标记都做公式注入防护——以 `=`、`+`、`-`、`@`、前导空白、制表 / 回车 / 换行或全角字符开头的文本前置单引号，数字不受影响。非空 NULL 标记与同形字面量用可逆的反斜杠转义区分；标记留空即 NULL 与空串同为空单元格 |
| `jsonl` / `json` | 每行一个对象 / 对象数组 |
| `markdown` | 转义 `\|`，换行写 `<br>` |
| `html` | 跟随系统明暗；表格标题为语句首行与导出时间 |
| `xml` | `<result columns="N">` 下先列 `<column name type/>`，再逐行 `<row>`；流式写出，没有行数属性 |
| `insert` | 需填目标表名（按 `.` 分段、逐段加引号）；`rowsPerInsert` 1–1000（默认 100）；字面量由方言自己渲染 |

重复列名（`SELECT a.id, b.id`）在文件里按 `id`、`id_2` … 唯一化，表头与 JSON 键不会塌缩。JSON 单元格按服务器原文嵌入，不解析再序列化。

运行方式：导出用独立租约从头流式重跑 SQL，不受已取回行数与结果预算限制；先写临时文件，成功后原子改名登记为产物，产物按 `tasks.artifactTtlMs`（默认 24 小时）保留；取消 / 失败不留半成品；Host 重启把非终态任务标 `interrupted`，不重放 SQL。

导出菜单的悬停提示显示当前「CSV 公式注入防护」与「NULL 标记」的取值，两者在「高级」设置弹框的「导出」分组里改，见 [settings.md](settings.md#高级)。INSERT 导出遇到方言无法渲染的值（opaque 类型、截断的 LOB、特殊浮点）写成 NULL：任务日志逐列告警计数，任务消息与任务卡显示「⚠ N 条警告」。

## 导出任务在哪里看

每个导出在结果区的「任务」标签与标签栏右侧的「任务」按钮里各有一行：状态、事件日志与产物下载（只有任务所有者可下载），任务卡上有「⚠ N 条警告」。产物的保留、重启后的 `interrupted` 标记与下载权限见 [history-and-tasks.md](history-and-tasks.md)。

## 相关页面

- [README.md](README.md)：工作台总览与界面布局
- [sql-editor.md](sql-editor.md)：执行、取消与超时
- [history-and-tasks.md](history-and-tasks.md)：任务状态、事件日志与产物保留
- [settings.md](settings.md)：`fetchSize`、结果预算与导出默认
- [object-browser-and-editing.md](object-browser-and-editing.md)：表数据编辑的预览与应用
- [../architecture/runtime-and-sessions.md](../architecture/runtime-and-sessions.md)：结果源与租约
