# 数据库（dsh-data-center）

DSH 的数据库工作台：管理连接、在 SQL 编辑器里执行并查看结果（驱动端止读，首批 200 行、可「下一页」，整表可流式导出），右侧 AI 面板嵌入完整 DSH 会话（DBA 预设，提供 `db_inspect / db_read / db_explain / db_execute` 四个工具）。

## 这个包做什么

- **Host（`packages/data-center/src/host`）**：连接与凭据、能力探测、SQL 切分 / 分类 / 门禁、`ExecutionSupervisor`（运行、取消、超时）、结果仓与游标续取、事务管理、导出任务、目录 / 会话、外置驱动注册表；持久化四个域（control / workspace / history / tasks）；生成式 Remote RPC 是 Client 唯一入口。
- **Client（`packages/data-center/src/client`）**：工作台（连接侧栏、页头设置入口、工具栏、SQL 标签、结果区、状态栏、AI 面板）、设置弹框（常规 / AI 策略 / 驱动——含 Java 运行时与 JDBC 驱动的预览页，数据在内存里、Host 侧未接入 / 高级 / 诊断）、AI 工具卡与 SQL 代码围栏；按入口拆成 shell / workbench / settings / editor / i18n-en 五个 chunk。
- **Driver SDK（`packages/driver-sdk`，apiVersion 3）**：`DriverPack` 契约——manifest、能力声明与 limits、`ProductRuntime`、`DriverSession` facets、规范值 `CellValue`、词法 / 错误样本表与合约套件、sidecar 与编辑构造器。
- **四个驱动包**：`driver-mysql`（MySQL / OceanBase-MySQL）、`driver-postgres`、`driver-sqlite`（sidecar runner）、`driver-oracle`（Oracle Thin / OceanBase-Oracle）。核心不认识任何具体产品，产品事实全部来自 manifest。

v3 的能力矩阵、limits、Config、RPC、真库矩阵见 [支持矩阵 v3](./数据库管理插件-支持矩阵-v3.md)；接入新驱动见 [DriverPack 接入指南](../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md)。

## 入口

- **侧栏「数据库」→ 工作台**（`main` 槽位 `database`）：连接侧栏 / 工具栏 / SQL 标签 / 结果区 / 状态栏 / 右侧 AI 面板。结果区标签：结果集（`结果 1`、`结果 2`…，多语句 `语句 S · 结果 N`）· 命令标签卡（DML 无结果集时）· 执行计划 · 消息（多语句总览）· 输出 · 历史 · 任务。
- **设置 → 数据库 · AI 策略**（`settings.section` 槽位）：AI 策略开关、工作台偏好、结果集、执行历史、驱动包（本地 node-pack 加载 / 卸载）、运行限制（部署配置）、运行状态（诊断）。
- **AI 对话里的 SQL 代码围栏**（`conversation.chat.markdown.fence`）：```sql 块「在工作台打开」。
- **AI 工具卡**（`tool.call.toolview`）：`db_inspect / db_read / db_explain / db_execute` 的卡片（命令标签、影响行数、OUT 参数、输出消息、计划树）。
- **`@` 连接提及**：会话输入框键入 `@` 选连接（第一个为主连接，其余为只读对比连接），`@连接/库名` 收窄命名空间。

## 快捷键

| 键 | 作用 |
|---|---|
| `Ctrl/Cmd+Enter` · `Alt+Enter` | 执行选中或光标所在语句 |
| `Ctrl/Cmd+S` | 保存当前 SQL 标签到脚本文件夹 |
| `↑` `↓` · `Home` / `End` | 连接列表、对象搜索等列表导航 |
| `Enter` | 结果网格：打开单元格的值查看器；编辑单元格时确认 |
| `Ctrl/Cmd+C` | 结果网格：复制当前单元格 |
| `Escape` | 关闭弹窗 / 取消当前内联编辑 |
| 拖列头右边缘 / 双击 | 调整列宽 / 自适应宽度 |
| `Shift+点击列头` | 追加排序 |
