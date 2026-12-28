> **历史记录** · 原文件 `docs/数据库管理插件-M2验证记录.md`（数据库管理插件 — M2 验证记录）· 首次提交 2026-12-18 · 状态：验证记录（已完成）
> 本文冻结，不再更新；当前契约见 [发布验证流程](../release-verification.md)。索引：[设计记录](../../design/README.md) · [验证记录](../README.md)。

> **历史文档（v1 / 0.2.0-m4）**：仅记录当时的架构、功能与验证，不是 v2 的规范或接口依据。v2 以 README.md 与 [架构改造方案](./dsh-data-center-架构改造方案.md) 为准。

# 数据库管理插件 — M2 验证记录

对应 [总体设计 v0.4 §14 M2](数据库管理插件-总体设计.md)（AI 闭环：`db_inspect / db_read / db_explain / db_execute`；绑定会话与 `/db` 命令、Prepare/Approve/Execute、`displayReason` 审批卡、`never` 策略提示、开关实时策略）。本记录按轮次追加；每轮写明用户诉求、落点、验证证据与发现。前置 [M1 记录](数据库管理插件-M1验证记录.md)。

## 状态

| 项 | 状态 |
|---|---|
| **第一轮（2026-12-18）Host 半边**：四个工具 + `tools/pre-execute` 门禁（prepare → deny / ask / allow；`never` 在 gate 判定）+ `/db <连接名>` 命令 + 会话绑定持久化（`ai_sessions`）+ 预设的 DBA 人设行 + `planner` facet（MySQL / PostgreSQL 的 EXPLAIN）+ 计划精简树 | ✅ 代码完成：typecheck、测试 **174/174**（新增 `test/host/agent.test.ts` 17 条：未绑定 / 绑定 / owner 门禁 / 读 / 拒绝 / 审批摘要一行 / 事实变更即 stale / gate 四种结果 / inspect 五个 action / explain / 计划摘要 / 截断 / schema 子集 / 工具卡 / 命令）、build/stage/check 全绿、已 `set_plugin`；⏳ **运行期待用户重启 DSH 验证**（Host 新增 `ai_sessions` 表、Remote 2 个方法、预设行多了人设、`./tools` 入口首次真正注册工具） |
| **第二轮（2026-12-18）Client 半边**：右侧 AI 面板（嵌入完整 DSH 会话的 Chat 视图、`database.ai.conversation` 会话作用域子槽位）、会话生命周期（首建即绑定、新对话、在主会话中打开、拖拽宽度、折叠）、`tool.call.toolview` 表格卡片（`db_read / db_execute / db_explain`）、```sql 围栏「在工作台打开」、设置页提示 | ✅ 代码完成：typecheck、测试 **186/186**（新增 `test/client/ai-store.test.ts` 5 条 · `test/client/db-tool-model.test.ts` 4 条 + Host 的 `presentationMeta` 断言）、build/stage/check 全绿、已 `set_plugin`；🟡 **两次重启实测**：面板建会话 + 绑定成功（发现 19）；`/db` "没反应"两次——第二次查明是 **DSH 命令结果只以 13px 状态行出现、composer 不回显**，且面板复用旧会话所以"没有新会话"（发现 22–25）→ 已加 `/db` 专属卡片 + `diagnostics` 表，⏳ **再重启一次验证（这次可直接读诊断表）** |
| 第二轮：嵌入 AI 面板（`conversation.content` embedded、工作台会话首建即绑定、`retain` 带 `facets`）、toolview 表格、```sql「在工作台打开」、设置页策略说明 | ✅ 见上 |
| 退出标准："能回答 orders 表为什么慢"（`db_explain` 链路）、"所有写路径都过门禁"（✅ 单测覆盖）、"非 owner 在 UI 和工具入口均被拒"（✅ 工具入口：无 agent 身份 → `permission-denied`；UI：M0）、"审批在嵌入 composer 真实可见"（⏳ 需重启后实测；S0/S2 已在尖刺里验证过同一机制） | ⏳ |

## 第一轮：诉求 → 落点

| 诉求（设计 §10、D9、D15–D19） | 落点 |
|---|---|
| 一个工作台会话固定绑定一个连接；目标只由 Host 的绑定给出 | `domain/authorization.ts` 的 `SessionBindings`（`bind` 一次、同连接幂等、`restore`、`entries`）+ `SessionBindingStore` 端口；`storage/spec.ts` 新表 `ai_sessions`、`storage/repositories.ts` 的 `DomainSessionBindingStore`；`remote/controller.ts` 打开时 `restore`，Remote `bindSession(sessionId, connectionId)`（owner）与 `sessionBindings()` |
| `/db <连接名>` 人类命令 | `host/ai/bind-command.ts`（`createBindCommand`：无输入 → 列连接与当前绑定；按名绑定，大小写不敏感；已绑定不可改；未知名列出可用名）；`service.bindSessionByName`（Host 自己是 actor：命令是用户在 composer 里敲的，模型够不着）；在 `./tools` 入口里随预设注册 |
| prepare 是纯函数：冻结清单 + 摘要 + 一行 `displayReason` | `domain/agent.ts` 的 `AgentGateway.prepare`：先 `validateToolShape`（不碰数据库）→ 读能力（BrowseConnections 缓存）→ `analyzeToolSql` → `prepareRun`；`deny` 带 `reason{en,zh}`（`describeDenial`：连接名、开关名、语句序号） |
| `tools/pre-execute` 返回 `ask`，DSH 原生审批卡显示一行摘要；工具体重新 prepare 比对摘要后只执行清单切片 | `host/agent-tools.ts` 的 `AgentToolSet.preExecute`（cordis waterfall：`allow` → `next()`；`ask` → `{kind:'ask', displayReason}`；`deny` → `info.code = policy-denied / permission-denied / invalid-request…`）；按 `agent.id + callId` 记住 `PreparedToolRun`；`execute` → `AgentGateway.execute`：开专用连接、重新 `prepareRun`、`assertPreparedRunUnchanged` + 摘要相同，否则 `approval-stale`；然后走同一条 `RunRunner` |
| `never` 策略 → `approval-policy-never`，不让模型误读成用户拒绝（D19） | gate 里读 `approval.overrideOf(agent.session) ?? approval.config.policy ?? 'ask'`，为 `never` 时直接 `deny` 并给 `NEVER_POLICY_TEXT` |
| 四个工具：名字封闭、参数白名单、Host 字段拒绝 | `domain/tool-surface.ts`（`TOOL_SURFACES`、`validateToolShape`、`analyzeToolSql`、`inspectRequest`、`readMaxRows`、`executeStopOnError`；`db_read` 去掉 `params`）；schema 在 tool-schema 子集内 |
| `db_inspect`：版本 / 能力 / 对象树片段 / 表结构 + DDL / 会话 | `AgentGateway.inspect` 走 BrowseConnections（持有或临时连接）；`serverInfo` 附当前生效的 `AiPolicy` |
| `db_explain`：计划原文 + 精简树 | `ports/connector.ts` 新 facet `Planner.explain(sql, { analyze, signal })`；MySQL `EXPLAIN FORMAT=JSON` / `EXPLAIN ANALYZE`（≥ 8.0.18），PostgreSQL `EXPLAIN (FORMAT JSON)` / `(ANALYZE, BUFFERS, FORMAT JSON)`；`domain/plan-summary.ts` 的 `summarizePlan` |
| 人设与数据库专用提示在预设里 | `cordis.patch.yml` 预设行加 `database-persona`（`@deepseek-ai/dsh-persona`，M0 说它不存在是错的） |
| 工具卡列清单（审批卡只有一行） | `presentCall`：标题 + 每条语句一行；`render` 给模型 Markdown 表 |

## 发现（已回写设计）

1. **`tools/pre-execute` 是带 `next()` 的 waterfall**（`dsh-tools/src/events.ts`、`pipeline.ts`）：返回 `ask` 后 pipeline 自己调 `ctx.approval.request({ agent, toolName, callId, reason, displayReason, signal })`，`allowed-once` 才走到工具体；`rejected / cancelled / unavailable` 分别变成带 `APPROVAL_REJECTED / _CANCELLED / _UNAVAILABLE` 的失败结果。所以本包**不自己请求审批**，也不记任何票据（D9 成立）。
2. **`never` 在 DSH 里是确定性拒绝**：`dsh-user-approval` 的 `request()` 在派发前就按会话策略返回 `rejected`（`effectivePolicy = overrideOf(session) ?? config.policy ?? 'ask'`），`overrideOf` 与 `config.policy` 都是公开成员。为了让模型拿到可区分的错误（D19），本包在 gate 里先判 `never`，直接返回 `deny + approval-policy-never`，不弹卡。
3. **两个 bundle，两份 Domain**：`lib/index.js` 与 `lib/tools.js` 各自打包了 `shared/`（和工具入口若引用的任何 Domain 代码），`DomainError`、`SessionBindings` 的 `WeakSet` 身份都不同。工具入口因此只做三件事：经 `ctx.database.domain` 取 Domain 实例、用 `service.callerFromInvocation(exec)` 让 Domain 签发 Caller、错误按结构（`code` / `message`）读。`lib/tools.js` 25.9 KB，不含驱动。
4. **storage-domain 的表名规则** `^[a-z][a-z0-9_]*$`（`spec.ts` 的 `UNIT_NAME_RE`）：设计稿的 `aiSessions` 在导入时直接让插件激活失败（`set_plugin` 返回 `failed to import`），改为 `ai_sessions`。**加表不用升 version**：per-record 布局下记录按表名 + 键存，缺的表就是空表。
5. **`@deepseek-ai/dsh-persona` 存在于 0.3.0-rc.3**（"Composition-authored deployment persona section"）：预设的 `plugins` 直接挂一行 `dsh-persona`，`config.prefix` 替换该预设会话的 `deployment:persona-prefix`。M0 记录里"不存在"的说法有误，已在设计 §5.3 更正。
6. **审批卡期间的策略漂移要能被发现**：`execute` 用打开后的专用连接重新 `prepareRun`，摘要包含连接修订号、策略修订号与原样切片；用户在审批卡弹出时改开关 → `approval-stale`、不执行（测试 `execute re-derives the manifest` 覆盖策略变更与篡改清单两种）。
7. **写运行的工具体不能绕过门禁**：`tools/execute` waterfall 允许重试包装器再次调用工具体（同一 `callId`），而被消费的清单不会回来——所以 `db_execute` 找不到自己这次调用的记录时**现场 prepare 并就地 `ctx.approval.request()`**（S0/S7 验证过的路），`allowed-once` 才执行，`rejected / cancelled / unavailable` 与 `never` 分别报 `approval-required` / `approval-policy-never`；这样即使预设 realm 里的 `tools/pre-execute` 监听器因作用域过滤没被派发到（与发现 18 同一类风险，待重启实测确认），写也不会绕过审批。读工具（`db_read / db_explain / db_inspect`）允许现场 prepare（普通读不需要审批）。
8. **坏的调用不该拨号**：`prepare` 先做不依赖数据库的形状校验（白名单、`maxRows` 范围、`analyze` / `stopOnError` 类型、`script / statements` 容器），再读连接能力；能力按连接缓存（BrowseConnections），编辑 / 删除 / 断线时失效。否则每个被拒的调用都会开一条临时连接。
9. **`EXPLAIN` 走 `planner` facet，不走 `Connection.execute`**：包装前缀是方言的事，且 `EXPLAIN ANALYZE` 会真执行——所以 Domain 在 prepare 阶段就只放行普通读给 `analyze=true`，适配器再按版本能力拒绝（MySQL < 8.0.18 → `version-unsupported`）。`no second road` 扫描不受影响（它只禁 `domain/` 里的 `connection.execute(`）。
10. **tool-schema 子集的硬限制**（`dsh-tools/src/json-schema.ts`）：`type` 单值、`enum / const` 只对标量、`additionalProperties` 布尔、数组 `items` 单 schema；测试里直接用 DSH 的 `assertSupportedJsonSchema` 与 `validateJsonSchemaValue` 校验四个工具的 schema 和真实返回值（从 `node_modules/@deepseek-ai/dsh-tools` 运行时导入可用）。
11. **工具的值必须是"无损 JSON"**：`undefined` 属性不能出现（构造时全部用条件展开）、数字有限、对象为普通原型——`Object.freeze` 不影响。

## 第二轮：诉求 → 落点（Client 半边）

| 诉求（设计 §4 AI 面板、§5.1、§5.2、§10 toolview） | 落点 |
|---|---|
| 右侧嵌入完整 DSH 会话（Chat 视图），S0/S2 的机制 | `main` 槽位注册时声明子槽位 `children: { 'database.ai.conversation': { kind: 'single', scope: 'session' } }`（框架因此给页面 `SessionProvider` 与 `renderSlot`）；`page/EmbeddedConversation.tsx` 是该子槽位的条目：按 `useSession / useConversation / useSessions` 算 `phase`（settling / hero / active），`renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero, headline }, { slots: { views: ChatOnlyView } })`，`ChatOnlyView` 只渲染 `conversation.session` 的 `chat` 视图 |
| 一个工作台会话固定绑定一个连接；切换数据源 = 切换会话 | `page/AiPanel.tsx`：面板标题跟当前连接；`Conversation` 在挂载时 `workbench.aiSessions.open(connectionId)`；`stores/ai.ts` 的 `AiStore` 镜像 Host 绑定（`sessionBindings()`），`latestSession(connectionId)` 取 `boundAt` 最新的一条 |
| 首建会话：DBA 预设 + 先 `bindSession` 再显示 composer；`retain` 带 `facets: { conversation: true }` | `stores/ai.ts` 的 `AiSessions.open`：有绑定 → `retain`；没有（或「新对话」）→ `sessions.create({ workspaceId, agentPreset: 'database-dba' })` → Remote `bindSession(sessionId, connectionId)` → `store.adopt` → `retain(RETAIN)`。工作区取最近更新的（`workspaces.list`）；**用 `sessions.create` 而不是尖刺里的 `uiWorkspace.connectWorkspace`**：后者会把主视图里的空白会话拿来复用，工作台不该占用用户正在用的空白会话 |
| 面板工具栏：新对话 · 在主会话中打开 · 折叠；宽度可拖（320–880，默认 420） | `AiPanel` 头部与左缘 6px 拖拽条；折叠成 36px 的竖排「AI」栏 |
| toolview 表格 | `client/index.ts` 向 `tool.call.toolview` 按 key 注册 `db_read / db_execute / db_explain`（`page/DbToolCard.tsx`）：头部一行（工具名 · 摘要 · 「已确认」标签）可折叠；正文列每条语句 + 类别 + 状态 / 影响行数 / 耗时，结果集用 `client/grid` 的 `VirtualTable` 画成真表格；数据来自 Host 在 `output.presentationMeta` 里附的持久化载荷（`dsh-data-center/run`：语句清单 + 每个结果集 ≤ 100 行、单元格 ≤ 200 字符；`dsh-data-center/explain`：计划文本 ≤ 20k 字符 + 精简树），纯函数模型 `page/dbToolModel.ts` 可在 Node 里测 |
| ```sql 围栏「在工作台打开」 | `client/index.ts` 向 `conversation.chat.markdown.fence` 按 key `sql` 注册 hoc 层 `page/SqlFenceLayer.tsx`：保留 DSH 自己的代码块，右上角加按钮 → `workbench.openSqlInEditor(code)`（进当前空白 SQL 标签或新开一个）+ `ctx.layout.selectPanel('database')`；**只在该会话已绑定连接时显示**（用会话作用域的 `sessionId` 查绑定镜像），普通会话的 ```sql 围栏原样不动 |
| 设置页说明 | `SettingsSection.tsx` 加一行 `settings.aiHint`（`/db` 绑定、写操作弹审批卡） |

## 第二轮发现

12. **声明子槽位的是 `main` 槽位的 `children`，不是工厂**：`slots.register({ name: 'main', key, …, children: { '<slot>': { kind: 'single', scope: 'session' } } })` 之后，页面组件收到框架注入的 `SessionProvider` 与收窄的 `renderSlot`（`PropsRenderSlots<S>`：声明了 `session` 作用域子槽位就带 `SessionProvider`）；`slots.inject('<slot>')` 的条目必须在声明之后注册（服务会报 "slot … is not declared (a parent entry's children table must declare it)"）。S0 尖刺走的 `registerFactory` + `dcSpike.workspace` 也行，这里按设计 §5.1 直接挂在 `main` 上，少一层。
13. **会话作用域的条目拿到的是 `SessionStandardProps` + `renderFactorySlot`**：`sessionId / useSession / useConversation / useSessions` 由 `ui-session` / `ui-conversation` 合并声明，`renderFactorySlot` 是"每个渲染器创建的组件都有"的能力；`conversation.content` 工厂接受 `{ variant: 'embedded', phase, hero, headline, onWorkspaceSelected }` 与 `{ slots: { views } }`（尖刺 S2 的 `EmbeddedConversation` 原样迁入，去掉了报告用的 `report` 副作用之外的一切探针）。
14. **`uiWorkspace.connectWorkspace` 会复用主视图里的空白会话**（`navigation.ts:84`："navigation names the first reusable blank member … and the Host reuses it under the requested preset"）：工作台面板若用它，可能把用户正在主视图里敲草稿的空白会话绑到连接上。`ctx.sessions.create({ workspaceId, agentPreset })` 不带 `sessionId` 时只新建，所以面板用后者；`uiWorkspace.openSession(sessionId)` 留给「在主会话中打开」。
15. **toolview 是按工具名分 key 的槽位**（`dsh-client-ui-tool/client/contract/slots.ts`：`'tool.call.toolview': { kind: 'keyed', scope: 'session' }`，"a typo never renders"）：注册 `{ name: 'tool.call.toolview', key: 'db_read' }`，组件收 `ToolCallOwnerProps`（`phase: preparing | start | result`、`block`、`useDisclosure()` → `{ expanded, setExpanded, toggle }`、`callId`、`toolName`）。结果阶段能读到的只有 `content / isError / error / meta`——**规范值不出 Host**，所以表格所需的语句清单与行集由 Host 的 `output.presentationMeta(args, value)` 投影到 `meta`（随 `tool/result` 持久化，必须无界 JSON 且有界大小）。
16. **围栏层是 hoc 槽位**（`conversation.chat.markdown.fence`: `{ kind: 'hoc', scope: 'session', owner: MarkdownDelegateFenceInfo }`）：组件收到 `lang / code / streaming` 与 `children`（DSH 自己渲染的代码块），返回 `{children}` 加一个按钮即可；按语言分 key，所以注册 `key: 'sql'` 会接管**所有会话**的 ```sql 围栏——用会话作用域给的 `sessionId` 查绑定镜像，只在 DBA 会话里露出按钮。
17. **Client 的 `dsh.client.inject` 要列出被注册槽位的所属包**：`dsh-client-ui-chat`（围栏槽位）与 `dsh-client-ui-tool`（toolview 槽位）已加进 `package.json`，否则我们的注册可能早于槽位声明。

## 重启后第一轮实测（2026-12-18 11:24 重启，用户反馈"`/db` 没有任何反应，工作区也没有任何新增会话"）

18. **（已被发现 22 修正）第一次对"`/db` 没反应"的诊断是假设，不是事实**：当时从"日志停在 seq 6、没有 `command/run`"推断命令没进 composer 的命令表，把原因归到预设 realm 的 scope 覆盖层。第二次实测前用安装包里的真注册表验证（发现 23）：`commands` 和 `tools` 一样是 `ScopedLayers`，预设 realm 下的注册对该预设的 agent **本来可见**（和预设挂 `db_*` 工具是同一机制），所以第一轮的命令很可能就能解析。日志里看不到 `command/run` 是因为持久化到 checkpoint 才落盘。保留的改动仍然成立：命令与预设无关，就该在 Host 根注册；没有 DBA 预设的会话里 `/db <名>` 返回 `NO_PRESET_TEXT`（先 `tools.getAll(agent)` 看 `db_inspect` 在不在）。
19. **"工作区没有新增会话"其实是新增在了别的工作区**：`storages/dsh_data_center/ai_sessions/session-28f5909f….json` 在 11:24:47（DSH 启动那一秒）就写入了——工作台面板一打开就为当前连接建了会话并绑定（Client 半边工作正常），但工作区取的是 `updatedAt` 最新的 `sql` 工作区，而用户在看的是另一个。改成 DSH 自己"新建会话"的规则：**先取主视图当前会话所在的工作区**（会话列表里 `retainedBy.mainView > 0` 的那一行），没有再退到最近更新的工作区（`sessionServicesOf().preferredWorkspaceId`）。
20. **诊断路径**（以后同类问题照此走）：`~/.dsh/storages/dsh_data_center/ai_sessions/*.json` 看绑定是否写入；`~/.dsh/sessions/<workspace>/<session>/session.v4.jsonl.zstd` 用 `zlib.zstdDecompressSync` 解开看事件是否追加（注意持久化是 checkpoint 时才落盘，刚发生的事件可能还在内存里）；`~/.dsh/storages/session_projcache/sessions/<session>.json` 是投影缓存，`turnBoundary.seq` 能看出有没有新事件；`cordis_inspect Config.listConfigs` 的 `absent` 只表示"该插件没有 Config schema"，不代表没加载（`inactive` 才是）；`lib/tools.js`、`lib/index.js` 都能在 Node 里用假 ctx 直接 `apply()` 做冒烟（它们不含 Domain 代码与 DSH 运行时依赖）。
21. **顺手补的保险与修正**：① `db_execute` 的工具体找不到 gate 冻结的清单时不再直接失败，而是现场 prepare + 就地 `ctx.approval.request()`（见发现 7）——如果预设 realm 里的 `tools/pre-execute` 监听器也因作用域过滤没被派发到，写路径照样有审批卡；② `planner` facet 加了对 Docker 的集成测试（MySQL 8.4 / PostgreSQL 14 / 17 各一条：估计计划能解析并摘要、ANALYZE 真执行、坏表名报 `database/driver`），抓到一个真 bug：**`pg` 会把 `EXPLAIN (FORMAT JSON)` 的 json 列直接解析成对象**（`row[0]` 不是字符串），适配器现在按类型分别处理，否则 `summarizePlan` 永远拿不到 JSON；③ 本机 Docker 的 `dc-pg14 / dc-pg17` 在 DSH 重启前后退出了（exit 255），已重新 `docker start`，测试 186/186 全跑。

## 第二次重启实测（2026-12-18 12:45 重启，用户反馈"还是不行"）

22. **DSH 命令的可见性机制**（`dsh-client-ui-commands/src/client/service.ts`、`dsh-client-ui-conversation/src/client/input/machine.ts`）：Enter 时 `matchEnter` 查该会话的命令目录（`commands.list(sessionId)`，每会话一份缓存，`commands/change` 时失效）；目录里有 → **一次 Enter** 就 `claim` 并 `commands.execute`，Host 记 `command/run`，handler 跑完记 `command/done`；无附件时客户端一律回 `{kind:'success'}`，草稿清空、composer **不提示**，结果只作为 transcript 里的 `command` 节点出现——DSH 默认渲染是一行 13px 的状态行（`GenericCommandCard`）。目录里没有 → 当普通提示发给模型（会开 turn）。所以"草稿清了、没有回复"恰恰说明命令执行了：实测会话的投影缓存停在 seq 11、`lastTurn: 0`，没有 turn，也没有报错。
23. **用安装包里的真注册表验证了 Host 根注册**（`prototype/s0/scripts/probe-commands-inject.mjs`：Electron 节点模式直接 import ASAR 里的 cordis 4.2.1 + dsh-commands）：`ctx.inject([...])` 子作用域里 `scope.commands.register` 落在全局层，任意 agent 的 `list()` 都含它。顺带发现 **DSH 已升到 0.3.0-rc.4**（`Runtime.getVersion`），`@deepseek-ai/dsh-commands` 等 `peerDependencies` 都是 rc.4；`commands.register` / `execute` 的 API 与 rc.3 一致。
24. **面板里的会话是复用的**：`AiSessions.open` 对已绑定的连接取 `boundAt` 最新的会话（D15），第一次实测建在 `sql` 工作区的 `session-28f5909f…` 一直被复用，所以"当前工作区没有新增会话"是预期行为——发现 19 的工作区修正只影响**新对话**（「新对话」按钮建的会话）。
25. **这次的改动**：① `/db <同一连接>` 在已绑定时报 "This conversation was already bound to connection … the database tools target it"（Domain 对同连接幂等；对另一连接仍报错，D15 不变）；② `/db` 的结果改为自己的卡片（`conversation.chat.commandview` 按 key `db` 注册 `page/DbCommandCard.tsx`：命令名 · 参数 · 状态标签 · 完整文案），不再只是 13px 状态行；③ 新表 `diagnostics`（spec 加表不升 version）：controller 打开、命令注册、tools 入口挂载、每次 `/db` 的 run / done 各记一笔，保留最近 60 条，`~/.dsh/storages/dsh_data_center/diagnostics/*.json` 可直接读——以后这类问题先读表再下结论；④ `host/index.ts` 的 `inject` 只依赖 `commands`，Domain 与 tools 在命令运行时 `scope.get`。

## 第三次重启实测（2026-12-18 13:34 重启，用户反馈"输入 /db 空格后没有任何提示"）

26. **诊断表第一次就读出了两个事实，但也暴露了自己的一个竞态**：表里有 `controller-open` 与 `tools-mounted`（四个工具已注册），却没有 `command-registered`。用 **打包后的真 bundle** 做探针（`prototype/s0/scripts/probe-staged-apply.mjs`：真 Cordis + 真 dsh-commands + 假 storageDomain 跑 `lib/index.js` 的 `apply`）复现了同样的现象——命令**已经注册**（`list()` 含 `db`），只是 `command-registered` 那笔丢了：`commands` 是核心服务、先于我们的 controller 可用，inject 回调在 controller 打开存储之前就跑了，`trace` 拿不到 controller。已修：`host/index.ts` 把早到的记录放进 `pending`，`scope.inject(['database'])` 时补写；注册失败也会记 `command-register-failed`。结论：**Host 侧注册没问题**，问题在浏览器半边的命令目录（`ui-commands` 的 `fetchCommands`：`subagentAddress` → `binding` → `sessions.using` 等 `openState === 'open'` → `remote.commands.list(sessionId)`）。
27. **给浏览器半边加了同一条路径的探针**：`client/index.ts` 的 `sessionServicesOf().commandCatalog(sessionId)` 按 `ui-commands` 的原样步骤取目录，`AiSessions.retain` 首次持有一个会话时调一次，结果经新 Remote `database.clientTrace(kind, detail)` 写进同一张 `diagnostics` 表（`client-catalog`：openState 与命令名列表，或 `client-catalog-failed` 的错误）。这样下次只需**打开工作台面板**，不用敲任何东西，就能从磁盘读出 composer 到底看到了什么。

## 第四次重启实测（2026-12-18 13:46 重启，用户反馈"`/` 菜单里一直有 db，但 /db 空格后没有别的提示；发送 /db 后没有任何变化"）

28. **诊断表把整条链路钉死了**：`command-registered /db` ✓（与"`/` 菜单里有 db"一致）；`client-catalog-failed: cannot get property "remote.commands" without inject`——Remote 命名空间也要 inject（`ui-commands` 自己就是 `static inject = [..., 'remote', 'remote.commands']`），探针已改；**`db/run {"args":"mysql"} → db/done error "No connection is named "mysql". Saved connections: "local84""`**：命令执行了，只是用户敲的名字不是已保存连接的名字（保存的叫 `local84`），而这条红色结果用户没看到。没看到的原因：嵌入面板走的是 forge 页那套 hero 布局——空白会话时 `data-content-phase="hero"` 让滚动体 `justify-content: center`，而窄面板里 hero 的品牌标 + 标题 + 工作区行 + composer 已经占满高度，transcript 的头几行被推到滚动原点之上、滚不到。S0 尖刺的 `/db` 是同一种 Host 命令（没有连接选项弹层），当时是靠 `spike.log` 验证的，不是看 UI。
29. **改动**：① 面板不再用 hero：`EmbeddedConversation` 传 `hero: false`、`phase` 只有 settling / active，transcript 从顶部开始、composer 停在底部（连接名已在面板标题里，不需要 hero 标题）；② 面板加一条**结果条**：监听客户端事件 `command/executed`（`ui-commands` 每次命令结算都发），`/db` 的结果按会话显示在面板工具栏下方（`data-dc-ai-command`），不再依赖 transcript 怎么画命令行；③ **裸 `/db`（菜单选或回车不带参数）弹出已保存连接的选择器**——`commandUi.decorate({ name: 'db', ui: { kind: 'popupSelect', options: 连接列表（当前绑定的标 active）, onSelect: sessions.binding(id).session.command('/db <名>') } }`），和 `ui-permission-presets` 装饰 `/permission` 的方式一样；带参数的 `/db <名>` 仍走原来的 claim 路径。**没有连接选项弹层是 DSH 对带自由输入命令的设计**（空格后只有占位符提示），之前我说的"`/db` 列出连接"指的是回车后的结算文案，表述有误导。
30. **"工作区没有新会话"是预期**：面板复用该连接已绑定的会话（第一次实测建的、在 `sql` 工作区）；「新对话」才在当前工作区新建。

## 第五次重启实测（2026-12-18 14:09 重启，用户反馈"/db 选连接后输入框瞬间被清空"）

31. **链路全通，只差回显**：诊断表 `client-catalog: openState=open; commands.list ok: db, export, feedback, permission`（探针修好后第一次成功）；「新对话」在**当前工作区**（`--E-workspaces-github-dsh-data-center--`）建了 `session-be6cc5b6…` 并绑定 `local84`（发现 19 的修正生效）；选择器两次提交 `/db local84` → `db/done success: already bound to connection "local84" (mysql 127.0.0.1:3308)`。输入框清空是命令提交的正常行为；结果条没出现是因为选择器走的是 `remote.commands.execute` 直连，不经过 `ui-commands` 的私有 `execute()`，所以没有 `command/executed` 事件；而会话门面的 `session.command()` 只回 `{ matched }`、把结算文案丢掉（"outcomes render as flow nodes, never as a response echo"）。已改：`commandInSession` 直接调 `remote.commands.execute` 取 `result.value.result`，选择器提交后把结果喂给面板结果条；键入路径仍走 `command/executed` 监听。

## 用户反馈 → M3 第一轮：库作用域（2026-12-18，"`/db` 选连接后输入框瞬间被清空"修好后用户确认"目前正常了"）

32. **用户问：一个连接能看到很多库，编辑区却只能选连接，SQL 到底跑在哪个库里？AI 也只绑连接**。如实回答：SQL 标签只有文本，运行目标是工具栏当前连接，库 = 连接配置里的「数据库」字段（适配器连接参数里的 database；脚本里的 `USE` 只在那次运行内有效，每次运行是专用连接）；设计里只有"连接配置里的库作为补全 defaultSchema"一句，**没有库选择器**，M3 范围里也没列——是漏掉的基本能力。用户的决定（已回写设计 **D20**）：① 编辑区要有库下拉，**默认就是连接配置里的库，连接没配库时必须先选、不能默默无库执行**；② `/db` 选完连接后继续选库；③ 面板自动绑定的会话一样能用这些库（所以面板也要能选库）。
33. **落地（M3 第一轮）**：
   - **Host**：`RunRequest.database?`（运行器用它开专用连接：`TxConnectionProvider.acquire(id, database?)` → `ConnectionRegistry.open(record, signal, database?)` → 适配器连接参数，不走 `USE`）；`SessionBinding.database: string | null`（`ai_sessions` 记录加可空字段，旧记录读作 null，不升 version）；`bindSession(caller, sessionId, connectionId, database?)`、`setSessionDatabase(caller, sessionId, database)`（库可随时改，连接不可改）、`bindSessionByName(sessionId, "<连接名> [库名]")`（最长的连接名前缀匹配，库名必须是 `listDatabases` 看得到的，否则 `object-not-found` 列出可见库）；`AgentGateway.execute / explain` 用会话的库开连接，工具返回的 `connection.database` 告诉模型当前库；`/db` 文案带库；人设加一句"会话可能收窄到一个库，`db.table` / `db_inspect scope` 仍可看别的库"。
   - **Client**：工具栏在连接下拉旁加**库下拉**（`data-dc-database`，选项 = 连接配置的库（标"连接默认"）+ `listDatabases` 的库；连接没配库时首项是"选择库…"、边框标红、运行被拒并在结果区提示）；每个 SQL 标签记住自己选的库（`SqlTab.database = { connectionId, name }`，换连接回退到该连接的默认）；补全的 `defaultSchema` 跟着标签的库；AI 面板工具栏加**库下拉**（`data-dc-ai-database`，默认 = 连接配置的库，改动即 `setSessionDatabase`）；`/db` 选择器改为**按连接分组**（组标题 = 连接名 · 引擎 · 地址；行 = "连接默认（不限定库）" + 各库，当前绑定的标 active），选库即提交 `/db <连接> <库>`——DSH 的 popupSelect 是单层弹层，所以"选完连接再选库"做成同一张卡片里的分组，而不是第二个弹层。
   - 测试 **187/187**（新增：`/db <连接> <库>`、未知库列可见库、`setSessionDatabase` 持久化、手动运行带库 / 不带库 / 空白拒绝、工具在会话的库里执行并在 `connection.database` 里报告）。

> M3 的后续轮次（表数据编辑等）记录在 [M3 验证记录](数据库管理插件-M3验证记录.md)。

## 待办（用户重启 DSH 后验证）

1. 重启后 **Plugins 页**：`preset-database-dba` 行应 active（人设行 `database-persona` 能解析到 `@deepseek-ai/dsh-persona`），`include:database` 无 diagnostic；`./tools` 入口日志应出现 `database tools entry mounted: db_inspect, db_read, db_explain, db_execute`。
2. 打开「数据库」工作台：右侧出现 **AI 面板**（默认 420px，可拖、可折叠）；未选连接时提示"先选择一个连接"；选中连接后面板显示嵌入会话（已绑定的连接复用旧会话——第一次实测那个在 `sql` 工作区；点「新对话」才在**当前工作区**新建并出现在侧栏）；切换连接 = 切换会话；「在主会话中打开」把同一会话带到 DSH 主视图；刷新/切走再回仍是同一会话。
3. 在任意会话的 Hero 选「Database workbench」预设（或新建会话时选它）：工具表里有四个 `db_*`，普通会话里没有；命令列表里有 `/db`。
4. 输入 `/db`：卡片列出连接与当前绑定；`/db <名>`：卡片 `Bound to connection "…"`（面板里已绑定的会话则是 "already bound …"）；再 `/db <另一个>`：卡片红字报已绑定。**然后读 `~/.dsh/storages/dsh_data_center/diagnostics/`**：应有 `command-registered`、`tools-mounted`、两次 `db/run` + `db/done`。
5. 对话里问「这个库有哪些表」→ `db_inspect objects`；「orders 表结构」→ `describe`；卡片标题 `db_inspect: describe orders`，结果是 Markdown 表。
6. 问「orders 为什么慢」→ `db_explain`（先估计计划，再 `analyze`）→ **toolview 卡片**（标题 `db_explain` · estimated / actual plan，展开见精简树）；`db_read` 的卡片里结果集是真表格（≤ 100 行，截断有标记）。
7. 让它跑一条 `UPDATE`：默认开关全关 → 工具失败并点名 `allowUpdate`；设置 → 数据库 打开 `allowUpdate` → 再来一次：**审批卡弹出、一行摘要**，`db_execute` 卡片逐条列出语句；允许 → 卡片显示「已确认」与影响行数；拒绝 → 模型说"用户拒绝"而不是重试。
8. `/permission`（或等价命令）把会话审批策略切到 never → 再让它跑 `UPDATE`：不弹卡，模型转述"会话审批策略为 never，被自动拒绝"，而不是"用户拒绝"。
9. 审批卡弹出时去设置页改一个开关 → 批准后运行报 `approval-stale`。
10. 让模型在回答里给一段 ```sql 代码块：**已绑定的会话**里围栏右上角有「在工作台打开」，点一下 SQL 进编辑器标签并切到工作台；普通会话里的 ```sql 围栏没有这个按钮。
