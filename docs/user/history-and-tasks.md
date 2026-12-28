# 历史与任务

本页说明工作台的两类本机记录：「历史」面板记录你手动运行的 SQL，「任务」面板管理导出任务与产物；以及它们的保留、清理与重启行为。导出格式与创建导出的入口见 [results-and-export.md](results-and-export.md)，相关部署限制见 [settings.md](settings.md)。

## 目录

- [执行历史](#执行历史)
- [任务](#任务)
- [产物保留](#产物保留)
- [任务与运行事件日志](#任务与运行事件日志)
- [相关页面](#相关页面)

## 执行历史

只有你手动运行的 SQL 进历史：Host 在 run 终态时只记 `owner.kind === 'user'` 的 run，AI 工具（`db_read` / `db_execute`）的运行不记，面板顶部写明「只记录你手动运行的 SQL；AI 运行在会话日志里」。历史默认开，「常规」设置弹框「执行历史」分组的「记录我手动运行的 SQL」可关；关掉后旧记录仍显示，面板提示「执行历史已关闭（设置里可重新开启）」。

历史存在本机 DSH 工作区存储的 `dsh_data_center_history` 域，带结构化错误；SQL 原文（含字面量数据）超过 200,000 字节会被裁短并标「（SQL 已截断）」，总数上限 500 条，超出时最旧的被淘汰。

标签栏右侧的「历史」按钮打开面板（结果区标签条上的「历史」标签关掉后也由它重新列出）。面板按连接过滤（「全部连接」或某个连接），每页 100 条，底部「更多」续取，没有更早的记录时提示。每条显示时间（MM-DD HH:mm:ss）、耗时、结果（「完成」「已取消」「失败」，失败附错误种类并展开错误卡）、连接名 · SQL 首行；动作有「放到新标签」（原文放进新 SQL 标签）、「重新运行」（按「执行全部」跑）、「复制」、「删除」（只删这一条，需确认）；「清空历史」删除全部手动执行历史，需确认，审计日志不受影响。所属连接已删除的记录不能「重新运行」。

## 任务

「任务」面板管理导出任务。任务由 Host 拥有，关闭页面不会取消；重开页面按 task id 继续看（`listTasks` + `getTask(taskId)`）。

每张任务卡显示：标题、状态（「排队中」「运行中」「停止中」「已完成」「失败」「已取消」「已中断」）、消息 · 进度 · 行数 · 字节、进度条、id · 创建时间 · 目标连接 / 命名空间 · 耗时；出错时展开错误卡。「取消任务」只在排队 / 运行 / 停止中可用；「查看日志」展开事件日志（状态转换、`[level]` 日志行、产物、终止事件），日志超出环形缓冲时提示「早期日志已省略」或「部分早期事件已从 Host 环形缓冲中淘汰」；成功导出的警告（INSERT 导出把不可渲染的值写成 NULL 等）在日志里，任务卡显示「⚠ N 条警告」。产物列表每项显示「产物」· 文件名 · 大小 · MIME · 过期时间 · 短 id，可「下载」（可重复下载）与「删除产物」。「刷新」重新读列表。

## 产物保留

产物写在 Host 数据目录，先写临时文件、成功后原子改名登记；取消 / 失败不留半成品。配额与保留期是部署 Config：

| 键 | 含义 | 默认 | 范围 |
|---|---|---|---|
| `tasks.artifactTtlMs` | 产物保留时长 | 86,400,000 毫秒（1 天） | 1 分钟–7 天 |
| `tasks.artifactMaxMb` | 单个产物大小上限 | 1,024 MB（1 GB） | 1 MB–16 GB |
| `tasks.artifactTotalMb` | 全部产物合计容量 | 5,120 MB（5 GB） | 64 MB–64 GB |
| `tasks.logBytes` | 每个任务的事件日志大小 | 262,144 字节（256 KiB） | 16 KiB–4 MiB |

写入时超过单产物或总量上限报 `database/artifact-quota`，任务失败并删除半成品；过期的产物在 sweep 或访问时被移除，任务卡随之去掉该产物。

Host 重启时把处于排队 / 运行 / 停止中的任务标为「已中断」（消息「Interrupted by a host restart; no SQL was resumed.」），不重放 SQL；已登记且文件仍在的产物恢复可下载，文件丢失的从任务视图移除。

## 任务与运行事件日志

查询 run 的进度事件与任务事件共用一组环形日志限制：`query.eventLogEntries`（默认 2,048 条，范围 128–16,384）与 `query.eventLogTtlMs`（默认 1,800,000 毫秒即 30 分钟，范围 1 分钟–1 天）；任务日志另受 `tasks.logBytes` 约束，终止事件总是保留。这些是诊断数据，「诊断」设置弹框的计数器会显示任务创建 / 成功 / 失败 / 取消 / 中断等累计数，见 [settings.md](settings.md#诊断)。

## 相关页面

- [results-and-export.md](results-and-export.md)：导出格式、INSERT 导出与「导出」菜单
- [sql-editor.md](sql-editor.md)：手动执行与 run 的取消 / 超时
- [settings.md](settings.md)：常规里的执行历史开关、高级里的任务与事件日志限制
- [troubleshooting.md](troubleshooting.md)：`artifact-quota`、`task-not-found` 等错误
- [../architecture/storage-domains.md](../architecture/storage-domains.md)：`dsh_data_center_history` 与 `dsh_data_center_tasks` 域
