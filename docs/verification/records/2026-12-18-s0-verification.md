> **历史记录** · 原文件 `docs/数据库管理插件-S0验证记录.md`（数据库管理插件 — S0 集成风险验证记录）· 首次提交 2026-12-18 · 状态：验证记录（已完成）
> 本文冻结，不再更新；当前契约见 [发布验证流程](../release-verification.md)。索引：[设计记录](../../design/README.md) · [验证记录](../README.md)。

> **历史文档（v1 / 0.2.0-m4）**：仅记录当时的架构、功能与验证，不是 v2 的规范或接口依据。v2 以 README.md 与 [架构改造方案](./dsh-data-center-架构改造方案.md) 为准。

# 数据库管理插件 — S0 集成风险验证记录

对应 [总体设计 v0.4 §15](数据库管理插件-总体设计.md) 的 S0 清单。每项给出 **结论（通过 / 不通过 / 有条件通过 / 待做）**、证据（可重跑的脚本）和必须回写的设计变更。代码与脚本在 `prototype/s0/`，运行方法见 [`prototype/s0/README.md`](../prototype/s0/README.md)。

| # | 事项 | 状态 | 日期 |
|---|---|---|---|
| **S1** | **Typert 一元 + 流** | **通过（SRC 路径 + 手写 Client 贡献）；生成器路径可用但未在尖刺中跑** | 2026-12-17 |
| **S2** | `conversation.content` embedded 在 main 面板 | **通过**：面板新建 DBA 预设会话并渲染内嵌对话；切走再回是同一会话；**实时出消息**（第六轮根因：`retain` 必须带 `facets:{ conversation:true }`，否则 transcript 不装配）；**审批卡在内嵌 composer 里弹出并可放行**；`/db` 命令结算行在内嵌 transcript 里显示；中文输入法全程可用（用户多轮中文发送） | 2026-12-17 |
| **S3** | DBA 预设 / 子路径工具入口 | **通过**：子路径入口在建会话时随预设激活（log 可见），工作台默认选中 DBA 预设，普通会话无 `db_*`；工具 schema 不能用类型数组 | 2026-12-17 |
| S4 | `settings.section` + storage 策略不重载 | **通过**（第三方设置页已注册；storage domain 写入后下一次 prepare 立即读到、服务未重建；非 owner 调用被 Gateway 以 `remote-access/denied (no-allow)` 拒绝） | 2026-12-17 |
| **S5** | **驱动冒烟（MySQL / PostgreSQL / SQLite / Oracle Thin / OceanBase-MySQL）** | **通过，附 6 条设计修订** | 2026-12-17 |
| S6 | UI 工程边界 | **部分通过**（`--dsh-frame-top-clearance` 存在；`dsh-client-test-runtime@0.3.0-rc.3` 在 npm `next`；快捷键：Desktop 下 `Ctrl+Enter` 可注册，Web 运行时把不带 Alt 的 Enter 组合判为 `reserved`）；侧栏折叠、拖拽分隔条、大整数显示待 M0 用组件测试覆盖 | 2026-12-17 |
| S7 | `displayReason` 多行 / `never` 文本 / `/db` | **通过**：多行不渲染（静态核实，D9 已改一行摘要，68 测试通过）；`/db demo` 在内嵌 composer 执行、结算行显示、`db_spike_target` 读到 `demo`；`/permission danger-full-access` 后 `db_spike_ask` 为 `policy=never outcome=rejected`、不弹卡、模型知道是策略拒绝。一个未解小尾巴：`/permission` 的结算行用户当时未见（见 S7 段） | 2026-12-17 |

运行中的 DSH 实为 **`0.3.0-rc.3`**（`Runtime.getVersion` / CLI manifest），不是早先记录的 rc.2；Electron 44.11.5 / Node 24.22.3 / ABI 149。

---

## S1–S3：尖刺包 `dsh-data-center-s0-spike`

一个真实装进当前 profile 的双面 bundle（`prototype/s0/spike-bundle/`，esbuild 构建，Host 行 + `dsh.client` 浏览器半 + 子路径 `./tools` + 预设行），每次 Remote 调用都把结果写进 `~/.dsh-data-center-s0/spike.log`，浏览器半的探针结果通过 `report` Remote 回传到同一个文件——所以浏览器 → Gateway → Host 的整条链路可以从磁盘核对，不需要操作 GUI。

### S1 结论

| 问题 | 结论 | 证据 |
|---|---|---|
| Host 服务能否暴露 Remote | 能。`class SpikeService extends TypertRemoteService` + `@Remote` / `@Remote({ mode: 'stream' })`，esbuild 把标准装饰器降级，`@deepseek-ai/*` 全部 external，由 profile 的运行时解析落到运行中 dsh 的那一份（`peerDependencies` 只声明不安装，不会出现第二份 cordis） | `spike.log`: `host: service constructed` |
| 一元调用 | 通过。浏览器调 `ping('from-browser')`，Host 读到 `this.ctx.invocation.peer.principal = {"kind":"owner"}`（D8：owner 由 Host 认定成立），返回值带 `node 24.22.3 / electron 44.11.5` | `probe/ping {"ok":true,...}` |
| 流式 | 通过。`watch(3)` 以 150 ms 间隔产出 3 条，客户端全部收到；`watch(40)` 客户端 2 条后 `dispose()`，Host 侧观察到 `signal.aborted` | `probe/stream`、`probe/stream-cancel seen=2`、`host: watch finally after abort` |
| RemoteError 过线 | 通过。`throw new RemoteError('dc-spike/refused', …, { purpose })` 到客户端仍是 `{ ok:false, error:{ code, details } }` | `probe/refuse` |
| 走的是哪条路 | **SRC 模式**：Gateway 从原型上的装饰器标记读方法、按参数名解析、只校验 JSON 安全；Client 侧 `$mount` 一个手写贡献（`descriptors`，直通 codec，流方法加 `mode:'stream'` 与 `cancellation:{ parameter:'signal' }`）——与用户自己的 `dsh-cap-manager` 同一套做法 | `src/client/index.tsx` |
| 生成器（严格模式） | `@deepseek-ai/dsh-typert-generator@0.3.0-rc.3` 在 npm `next` 标签可用（`latest` 还是 0.0.1-rc.1，必须显式 `@next`）。但它要求 DSH 仓库式布局：`packages/<pkg>/` + 聚合 `tsconfig.host.json`、`./typert` 与 `./remote` 导出精确指向 `lib/typert.host.{js,d.ts}` / `lib/typert.remote-client.{js,d.ts}`，再由 `dsh-typert-loader` 注册；本机 50 多个 dsh 包走这条路，但 `dsh-experimental-forge` 的 Host 服务本身也是 SRC 模式、只有它的 client-ui 包发布了生成产物 | 读 `tsdown-plugin.ts` / `workspace.ts` |
| SRC 的代价 | `cordis_inspect` 看不到 SRC 服务（`Service.listService('dcSpike')` → "no catalogued Service"）；没有严格校验；Client 描述符手写，与 Host 签名可能漂移 | 本轮 inspect |

**给 M0 的决定**：先用 SRC + 手写贡献（已验证、零构建链），Remote 面稳定后再评估引入生成器；若某个 Remote 必须对 Client 字段做严格校验，那一个方法就该走生成路径。

工程事实：Client 半由 Client HMR 自动重载；Host 行改了要 `remove_bundle` + `install_bundle`（`set_plugin` 对 bundle 行报 `unknown-plugin`，`list_plugins` 里它们是 `readOnlyReason: unaddressable`，entry id 形如 `include:dc-spike`）。YAML 里含冒号的描述必须加引号，否则整个安装被拒。

### S2 结论

- **事故（2026-12-17 第一次点开面板）**：整个应用白屏，用户只能重启。React 19 里 `main` 条目在渲染期抛出的未捕获错误会卸载整个根；尖刺的 `main` 页面没有错误边界。log 里**没有任何 `panel/*`**（连 `panel/mount` 都没有），说明崩溃发生在 `MainPage` / 工厂根首次渲染期间、任何 effect 之前；没有浏览器控制台，具体抛错点尚未定位（候选：内嵌 hero 的 `onWorkspaceSelected` 当时为 `undefined`——已补上与 forge 一致的处理；工厂未声明 `store`——已核实 `store` 在 slots 里是可选项，排除）。
- **第二次点开**：错误边界兜住了，面板显示 `dc-spike panel failed: factory 'dcSpike.workspace' inject received duplicate prop 't'`——声明了 `locale: NS` 的 slot / 工厂会由渲染器提供 `t`，`inject` 再返回 `t` 就是重复 prop（`main`、工厂、`settings.section` 三处都已改掉）。
- **第三次点开**：面板正常挂载（`panel/mount`），但建会话失败：`SessionCreateError: agent-preset/invalid: dc-spike-tools … unsupported JSON schema: schema.properties.callId.type must be a single type string (type arrays are not supported)`。两个结论：① **工具 `output.schema` 是 tool-schema 子集，`type` 只能是单个字符串**，不能用 `['string','null']`（三个探针工具都改成了空串表示缺失）；② **一个工具的 schema 不合法会让整个预设无法组合**——用该预设新建会话直接失败，所以 S3 的"DBA 会话内工具可见"在修复前根本到不了；这类错误只在建会话时暴露，安装/激活时没有任何诊断。失败文案也改为把真实错误显示在面板里。
- 首次渲染的 `main` 条目拿到的 props：`useMobile, useContextMenu, useDocumentPortal, useDocumentViewport, useSessions, useSessionStatus, useTheme, usePanelInfo, useWorkspaces, useMediaQuery, useResource, useRemoteAccess, useSessionRetainInfo, useSessionAccess, useWorkspaceAccess, renderFactorySlot, t, report(inject), children`——`renderFactorySlot` 和 `t` 都在。
- **设计要求（写进 M0）**：工作台的 `main` 页面、设置页、任何 slot 条目都必须自带错误边界——一个第三方面板的渲染异常不该让整个 DSH 白屏。
- **第四次点开（修复 schema 后）**：面板正常——新建 DBA 预设的空白会话并渲染内嵌对话（用户确认"是一个 AI 聊天框，数据库工作台（尖刺）会话"）。log：`tools: entry activated (preset scope)`（预设的 plugins 确实是在建会话时才激活）、`panel/connect new workbench session session-58a1… preset=dba-spike`、`host: workbench session recorded …`、`panel/conversation rendered phase=hero`。再次切出去切回来，`connectWorkspace` 复用了同一个空白会话 id（工作区在首条消息前复用其空白会话），没有冒出新会话。
- **第五轮（用户在内嵌框里发消息）**：log 证明链路通了——`panel/conversation phase=active blank=false`、`tool: db_spike_ping callId=call_00_… agent=session-58a1… hasSignal=true`、`tool: db_spike_ask policy=ask outcome=allowed-once`（DBA 预设的 tools 随建会话激活、`ToolRunContext` 三个字段齐全、审批走通）。但暴露两个问题：① 面板里**看不到对话内容**（用户只能去侧栏找到新会话）——我的容器用了 `height:100%`，而 `.mainPanel` 是 `flex` 列容器、 slot 条目的高度不确定，内嵌对话区被压成 0 高；改为 `flex:1; minHeight:0` 链。② 切回去总是**新建会话**而不是复用——Host 里方法 `workbench()` 与字段 `this.workbench` 同名，`recordWorkbench` 赋值后把原型方法盖掉，`workbench()` 调用必失败 → 客户端走新建路径；改名并把记录持久到 storage domain（`workbench` 表），Host 重启后也能找回。
- **热重载的边界**：当有活会话正组合着预设里的 tools 入口时，`remove_bundle` / `install_bundle` 都返回 `restart-required (unmanaged-plugin)`——Host 半的改动要重启 DSH 才生效；client.js 仍走 Client HMR。
- **第六轮（重启后再次在内嵌框发消息）**：会话复用已正确（`panel/connect retained workbench session session-9ede…`，`db_spike_ping` 就在同一会话里跑），但面板里**实时看不到任何消息**——自己发的和回复都不显示；切到别的页面再切回来却"一次性完整显示"。根因是 DSH 的 retain 契约：`SessionRetainOptions.facets` 是"owner 声明的 facet，**未声明的 key 不计算**"。transcript 的装配（`dsh-client-ui-conversation` 的 `BoundConversation.follow`）只在 `retainedFacets.conversation > 0` 时才订阅事件流并折叠窗口，否则发布空结果；全 DSH 只有主视图（`source:'mainView'`，`ui-workspace/navigation.ts:574`）和右侧栏会话视图（`source:'sidebarView'`）声明了 `facets:{ conversation:true }`。普通 `retain(id,{ source })` 默认保留事件**连接**（`connection:true`），所以 `useSession` 的 phase 能实时变、工具也能跑，唯独 transcript 不算——直到主视图打开过该会话，facet 被保留，`follow(true)` 把整个窗口一次折叠出来，这就是"切回来就全有了"。修复：三处 `retain` 改为 `{ source:'dcSpike', facets:{ conversation:true } }`（client.js 经 HMR 已推送，探针重跑且 `constructionCount=1` 证明 Host 未重建）。**设计要求（写进 M0）：任何自绘的内嵌会话，`retain` 必须带 `facets:{ conversation:true }`。** 顺带发现：forge Review 页用的是同样的无 facet `retain`（`dsh-experimental-client-ui-forge` `review-mount.ts:188`），按代码推断它的内嵌 transcript 也要等主视图打开过该会话才出现——值得验证；若是，这正是 M0 要避开的坑。
- 仍待人眼（第六轮修复后）：面板里**实时**出现自己发的消息和回复；输入法/焦点；工具卡；审批卡是否出现在内嵌 composer（第五轮的 `allowed-once` 是在主会话视图里点的，还是自动放行，未能区分）。
- **第七轮（facet 修复后，用户确认）**：① 点进面板，上一轮的对话**直接就在**（`panel/connect retained workbench session … facets=conversation` → 立刻 `phase=active`）；② 再发一句让模型调 `db_spike_ping`，自己发的和回复**实时显示**（04:19:31 `tool: db_spike_ping … agent=session-9ede…`）。S2 的"内嵌会话实时渲染 + 会话复用"两条到此**通过**。用户另报"审批卡没出现，之前好像出现过一次"——这是预期：本轮只调了不请求审批的 `db_spike_ping`，审批卡只由 `db_spike_ask` 触发；审批卡挂在 `conversation.composer` 链（`dsh-client-ui-approval` 以 `priority:1` + `select: pendingInteraction instanceof PendingApproval` 当选 overlay），属于 `conversation.content` 的一部分，内嵌变体理应同样渲染——待下一轮专门验证。
- `main` keyed slot 出现占位 `dc-spike`（与 `conversation`/`plugins`/`schedules`/`capabilities`/`forge-review` 并列，active），`sidebar.panellist` 出现 `dc-spike`（order 30，active）。
- `main` 的 catalog 明说：只有 `conversation` 这个 key 自带 Session 绑定，**其他 key 没有**——所以嵌入会话必须像 forge Review 页那样自己注册 root 工厂 `dcSpike.workspace`，声明 `children: { 'dcSpike.conversation': { kind:'single', scope:'session' } }`，在工厂根里 `connectWorkspace` 开一个空白会话并 `sessions.retain`，再 `<SessionProvider session={reference}>` 包住子槽；子槽组件 `renderFactorySlot('conversation.content', { variant:'embedded', phase, hero, headline, onWorkspaceSelected }, { slots:{ views } })`。三个注册在 `Slots.listSubTree` 里都已确认。
- 浏览器半已记录 `panel/mount`、`panel/connect session=…`、`panel/conversation phase=…`——**用户点一下侧栏"数据中心 S0 尖刺"图标后，看 log 里有这几行即证明内嵌会话真的渲染了**；宽度/滚动/输入法/工具卡片/同页审批仍需人眼确认。
- **retain 的做法（已实装）**：`uiWorkspace.connectWorkspace()` 每次都开一个新的空白会话，所以面板不能每次挂载都调它。尖刺把工作台会话 id 记在 Host（`recordWorkbench` / `workbench` 两个 Remote），再挂载时先 `workbench()` 取回并 `sessions.retain(id, { source:'dcSpike', facets:{ conversation:true } })`；只有没有记录时才新建，并且新建时传 `{ agentPreset: 'dba-spike' }`（S3 的"工作台默认选中 DBA 预设"）。log 里 `panel/connect retained workbench session … facets=conversation` 对应复用，`new workbench session … preset=dba-spike` 对应首建。**`facets` 不能省，否则 transcript 不装配（见第六轮）。**

### S3 结论

- 子路径入口 `dsh-data-center-s0-spike/tools` 作为 Loader 行能解析、能激活（第一次失败只是因为工具契约）。
- 工具契约：`ToolDefinition` 必须有 `output: { schema, render }`，`execute(args, exec)` 返回 `output.schema` 声明的规范 JSON，`render(args, value)` 投影成内容块；`exec` 即 `ToolRunContext`（`callId`、`agent.id`、`signal`）。**`output.schema` 与 `parameters` 都是 tool-schema 子集：`type` 只能是单个类型字符串，不接受类型数组**（`['string','null']` 会让整个预设 `agent-preset/invalid`，且只在新建会话时才报错）。
- 预设行 `preset-dba-spike`（`@deepseek-ai/dsh-agent-preset`，`config.id: dba-spike`）active；**预设里的 plugins 列表在安装时并不激活**（tools 入口一行日志都没有），它随选用该预设的 Agent 组合时才挂载——所以 `db_*` 只在 DBA 会话里出现。
- 本会话（standard 预设）的 `Tool.listTools` 里没有 `db_spike_ping` ✓。
- 待确认：新建会话选 "DBA (S0 spike)" 预设，让模型调一次 `db_spike_ping`，log 里应出现 `tools: entry activated` 与 `tool: db_spike_ping callId=… agent=…`。

### S4 结论

| 问题 | 结论 | 证据 |
|---|---|---|
| 第三方包能注册 `settings.section` | 能。`slots.inject('settings.section', …)` 注册 `{ id:'dc-spike', order:90, label }`，`Slots.listSubTree` 里与 account/general/models/agent-presets 并列 active；组件只拿到 owner props `{ close }`，数据要走自己的 inject 面和 Remote | inspect 结果 |
| 用自绘表单改 storage 策略 | 能。策略放在 `defineDomain({ name:'dc_spike_policy', version:1, tables:{ policy: domainTable(zod) } })`，`ctx.storageDomain.open(spec)` 后 `table.update()`；表单直接调自家 Remote `setPolicy`，不经过 Config | `host: policy domain open; {"revision":0,…}` |
| 下一次 prepare 立即读到新值、不重载 | 成立。`setPolicy({maxRows:9, requireApprovalForWrites:false})` → `revision 1`，紧接的 `prepare` 返回同一对象里的新值，`constructionCount=1`（服务自安装后只构造过一次，没有 disposed/constructed 往返） | `s4/setPolicy`、`s4/prepare-after-set {"policy":{"revision":1,…},"generation":1}` |
| Remote 入口区分 owner / 非 owner | 成立。owner 调用时 `this.ctx.invocation.peer.principal = {"kind":"owner"}`；Host 侧用 `ctx.connection.createPeer({ principal:{ kind:'spike-guest' }, interactions:'none' })` 造一个非 owner Peer 再 `ctx.typertGateway.invoke({ namespace:'dcSpike', method:'ping', args, peer })`，Gateway 在业务方法执行前拒绝：`remote-access/denied reason=no-allow` | `host: probeNonOwner → remote-access/denied reason=no-allow` |

细节：domain 名必须匹配 `/^[a-z][a-z0-9_]*$/`（不能带连字符，否则整行 `failed to import`）；domain 句柄的释放用同步注册的 effect 持有（句柄本身是异步打开的）；`zod` 从 profile 的 node_modules 解析，不用自己带。一个未解的小尾巴：`probeNonOwner` 在 `finally` 里 dispose 临时 Peer 后，调用方收到 `gateway/internal`（Host 侧日志已记下拒绝事实）——产品里不要在返回前释放 Peer。

### S6 结论（自动可查的部分）

- `--dsh-frame-top-clearance` 在 `dsh-client-ui-layout` 的浏览器产物里确实被引用（它不是 `--dsw-alias-*` 主题 token，`Theme.listTokens` 不列，属于框架布局变量）。
- `@deepseek-ai/dsh-client-test-runtime` 在 npm 有 `0.3.0-rc.3`（`next` 标签；`latest` 仍是 0.0.1-rc.1，要显式 `@next`），**可用于第三方包**，但有一个前提：它和被测代码从**源码**导入 `@deepseek-ai/dsh-client-*` 的 `/client` 子路径（npm 包里 `lib/client.js` 是 `window.__ModuleLoader__` 注册脚本，Node 跑不了），所以第三方仓的 Vitest 要用 tsconfig paths 把这些名字映射到各包自带的 `src/client/index.ts`（已核实 npm 包确实带 `src/`，如 `dsh-client-ui-slots` 29 个文件含 `src/client/index.ts`）。M0 写第一个槽级测试时再接；在那之前用 esbuild 产物 + `@testing-library/react` 做自己的组件测试即可。
- 快捷键：`dsh-client-shortcuts` 的 `bindingIssue()` 在 **Desktop 运行时（Windows/macOS）直接放行任何组合**，所以 `Ctrl+Enter` / `Ctrl+Shift+Enter` 在 Desktop 可注册；但在 **Web 运行时**，凡不带 Alt 的 Enter 组合一律 `reserved`（`Ctrl+Enter` 也不行），`Alt+Enter` 可以。设计里应写成"默认 `Ctrl+Enter`，Web 退回 `Alt+Enter`，且用户可改键"。
- 侧栏折叠 / rail 下入口可见、拖拽分隔条、JSON 大整数显示：归 M0 的组件测试（test-runtime 已可用），不再占 S0。

### S7 结论与探针

**多行 `displayReason` 在 DSH 审批卡里不会按行渲染**（静态核实，不必等人眼）：`dsh-client-ui-approval` 把 reason 经 `ctx.locale.resolveText({ en, zh })` 后作为 `description` 传给 `ApprovalCard`，卡片渲染成 `<p class={css.description}>`，而 `.description` 只有 `margin / color / font-size / line-height`，没有 `white-space`，换行按 HTML 规则折叠成空格。卡片下方确有 `conversation.approval.detail` 槽（按 `callId` 关联工具调用），但它是 **single** 槽且已被内置实现占用（`shadows-shipped-ui`），接管它会替换所有工具的审批详情，不适合插件用。**设计已改（D9）**：`displayReason` 一行摘要，完整语句清单放 `db_execute` 自己的 keyed 工具卡，与审批卡同页。

预设 `dba-spike` 的 tools 入口现在有两个探针工具：

- `db_spike_ask`：读 `ctx.approval.overrideOf(session)` 得到会话策略，调 `ctx.approval.request({ agent, toolName, callId, reason, displayReason:{ en, zh }, signal })`，把 `{ policy, outcome }` 返回给模型并写 log。请分别用默认审批策略和 `never`（`/permission` 或权限预设里选）各调一次：预期卡片里两行文字被折成一行（印证上面的结论）；`never` 下 outcome 为确定性拒绝且不弹窗——产品里 `requireConfirmable` 先看策略再问，才能给模型 `approval-policy-never` 而不是"用户拒绝"。
- `db_spike_target`：返回本会话通过 `/db` 绑定的连接名。`/db <连接名>` 已作为 **Host 作用域的人类命令**注册（`ctx.commands.register({ name:'db', description, input:{ hint }, handler })`，handler 收 `{ agent, rawInput }`、返回 `{ kind:'success'|'error', text }`），绑定按 `agent.id`（即 SessionId）记在 Host；预设里的 tools 入口通过 `inject: ['tools','approval','dcSpike']` 直接读 Host 服务的 `bindingOf()`——预设插件注入 Host 服务在契约层成立（入口激活无报错）。在 DBA 会话里先 `/db demo`，再让模型调 `db_spike_target`，log 应出现 `host: /db demo → session …` 与 `tool: db_spike_target session=… → demo`。

审批卡本身是 `conversation.composer` 的 session 作用域接管项，内嵌会话渲染同一条 composer 链，所以"同页审批"在结构上成立；是否真的出现在工作台面板里仍需用户点开看。

**实测结果（2026-12-17，用户在尖刺面板的内嵌 composer 里操作，全部通过）**：

| 步骤 | log 证据 | 用户观察 |
|---|---|---|
| 默认策略下调 `db_spike_ask` | `04:24:48 tool: db_spike_ask policy=ask outcome=allowed-once` | 审批卡**弹在内嵌面板里**，放行后回复 `policy=ask outcome=allowed-once`；工具调用在 transcript 里有显示 |
| `/db demo` → 调 `db_spike_target` | `04:25:06 host: /db demo → session session-9ede…`；`04:25:24 tool: db_spike_target session=… → demo` | 命令结算行 `bound to "demo"` 显示；工具回复 `db_spike_target: demo` |
| `/permission danger-full-access` → 调 `db_spike_ask` | `04:26:37 tool: db_spike_ask policy=never outcome=rejected` | **不弹卡**；模型回复"当前审批策略为 never，因此本次请求被自动拒绝"——`never` 对模型是确定的策略事实，不是"用户拒绝" |

结论：`requireConfirmable` 先看策略再问的设计成立；产品里 `never` 下应直接给模型 `approval-policy-never`，不进入审批 UI。

**`/permission` 结算行不显示——已定论，是 DSH 有意为之**：用户报告发送后"没任何变化和响应"，主视图截图里也没有该行。落盘日志（`session-log-events.cjs`）证明命令执行了两次，两次都有完整的 `command/run` + `command/done{ success, "preset danger-full-access" }`（seq 77–84）；客户端 `dsh-client-ui-chat` 的 `isVisibleChatNode()` 对 `kind==='command' && name==='permission'` **直接返回 false**（`team on/off` 的回执同样隐藏），注释写明"Chat-only row visibility; durable events and trajectory inspection remain intact"——事件在日志里、轨迹页可见，只是不占 Chat 行。唯一的确认信号是 composer 底部的权限芯片切换（截图中已是"完全权限"）。对 M0 的含义：自带命令（`/db`）的结算行**可见**；不要把 `/permission` 这类被隐藏的内置命令当作"有回显"的反馈通道。

**`never` 文本的真正来源**：策略切换时 Host 在 `command/done` 之前追加一条 `agent/inbox/spliced{ target:'next-step' }`，往 agent inbox 注入 user 角色消息 `"The user changed the approval policy from "ask the user for approval" to "never ask the user for approval"."`（`source.kind:'user-approval'`），下一 turn 以 `context` 节点静默进入模型上下文；模型在 turn 5 的 reasoning 里直接引用它（"now approval policy is never ask"）。所以模型知道的不是"用户拒绝"，而是策略事实——产品里 `never` 走 `approval-policy-never` 与此一致。

---

## S5 驱动冒烟

### 环境

| 产品 | 来源 | 地址 | 版本 |
|---|---|---|---|
| MySQL 8.4 | Docker `mysql:8.4` | `127.0.0.1:3308`（`root/root`） | 8.4.13，`caching_sha2_password` |
| MySQL 5.7（下限门禁） | Docker `mysql:5.7` | `127.0.0.1:3307` | 5.7.44 → `isSupportedVersion` = false |
| PostgreSQL 14（下限）/ 17 | Docker `postgres:14` / `postgres:17`（daocloud 镜像） | `5432` / `5433` | 14.25 / 17.12 |
| OceanBase CE | Docker `oceanbase/oceanbase-ce:latest`（1panel 镜像），镜像自带 MySQL 模式租户 `test` | `127.0.0.1:2881`（`root@test`） | `ob_version()` = 4.4.2.1 |
| Oracle | Docker `gvenzl/oracle-free:23-slim`（本机已有） | `127.0.0.1:1521/FREEPDB1`（`dc/dc`） | 实为 26ai Free，`product_component_version.version` = 23.0.0.0.0 |
| SQLite | Node 内置 `node:sqlite` | — | 系统 Node 24.18 → 3.53.1；DSH Electron（Node 24.22.3）→ 3.54.1 |

WSL 里的 MySQL 8.4.13 也在跑（仅监听 `127.0.0.1:3306`，root 需要 `sudo` 口令），本轮用 Docker 同版本代替；要换目标只需改环境变量。

两套运行时各跑一遍整套用例：系统 Node 24.18（ABI 137）与 **DSH 自带 Electron 44.11.5 的 Node 模式（Node 24.22.3，ABI 149）**，均为 **28/28 通过**。运行时信息由用例打印：`runtime node=24.22.3 electron=44.11.5 modules=149 napi=10; oracledb 26.1.0 thin=true`。

### 结论一览

| 问题 | 结论 | 证据 |
|---|---|---|
| MySQL 8.x `SELECT 1` / `@@sql_mode` → 转义语义 | 通过。`sql_mode` 不含 `NO_BACKSLASH_ESCAPES` → `backslash`；行为探针 `LENGTH('\n')` = 1 与之一致 | `s5-mysql.test.ts` |
| PostgreSQL `standard_conforming_strings` | 通过。`on` → `standard`；`LENGTH('\n')` = 2 一致 | `s5-postgres.test.ts` |
| `node:sqlite` 可超时/取消 | **worker_thread 方案不通过，改为子进程后通过**：`Worker.terminate()` 要等语句跑完才返回（实测 3.2 s，正好是查询结束时刻）；杀子进程 209 ms 内返回 | `s5-sqlite.test.ts`、`scripts/probe-sqlite-cancel.mjs` |
| Oracle Thin 在 Electron 44 / ABI 149 下可连 | 通过。Thin 模式从不加载原生二进制（`_initCLib` 只在 `initOracleClient()` 里调用），ABI 无关 | `s5-oracle.test.ts` + `scripts/electron-node.ps1` |
| OceanBase 4.x MySQL 模式可连、`ob_version()` | 通过。`ob_version()` = 4.4.2.1；`version()` = `5.7.25-OceanBase_CE-v4.4.2.1`（是陷阱） | `s5-oceanbase.test.ts` |
| 切分器与服务器对语句边界的判断一致 | 通过（MySQL 8.4 / 5.7 / OB / PG 14 / 17）。用"计数连接"（允许服务器多语句）取服务器自己的语句数，与切分器逐一比对；生产连接上多语句文本一律被拒 | `smoke/boundary-cases.ts` |
| 取消 | 全部产品可取消，但**语义不同**（见下） | 各文件末尾用例 |
| 大整数 / 二进制 / 时间不被改值 | 全部产品可做到，但**每个驱动都要显式开关**（见下） | 各文件"exact values"用例 |

### 必须回写的设计修订

1. **SQLite 适配器用独立子进程，不用 worker_thread。** `node:sqlite` 的 `all()/get()` 在 C++ 循环里 `sqlite3_step`，V8 的终止标记只在 JS 边界检查；`Worker.terminate()` 会阻塞到语句结束。子进程 `child.kill()` 在 Windows 是 `TerminateProcess`，立即生效；代价是每次取消 = 连接销毁并重启（~100 ms），内存库数据随之丢失——UI 必须对 `:memory:` 提示。设计 §7.2 已改。IPC 用 `serialization: 'advanced'`（BigInt 可跨进程），`StatementSync.setReadBigInts(true)` 读整数。
2. **MySQL 家族：所有语句一律走二进制协议 `connection.execute()`，禁止 `query()`。** OceanBase CE 4.4 的文本协议**无视客户端 `multipleStatements` 标志直接执行多语句**，且没有 `ob_enable_multi_statement` 之类可关的开关；二进制协议（预编译）对多语句文本返回 `ER_NOT_SUPPORTED_YET`。MySQL 原生服务器两种协议都拒绝，但 OceanBase 上二进制协议是切分器失手时的唯一后盾。实测 24 种语句（SHOW / EXPLAIN / DESCRIBE / SET / DDL / FOR UPDATE / 带参 DML / 注释）在 MySQL 8.4、5.7、OB 上全部可走 `execute()`。
3. **PostgreSQL：`queryMode: 'extended'` 强制扩展协议。** 不带值的 `query()` 走简单协议会执行多语句；**`values: []` 不触发扩展协议**（实测仍接受多语句），只有 `queryMode: 'extended'`（pg ≥ 8.11）或非空 `values` 才行。
4. **取消是运行器自己的状态，不是服务器错误码。** MySQL `KILL QUERY` 后 `SLEEP()` 返回 1、`BENCHMARK()` 返回 0——语句被中断却"成功"返回，所以不能靠错误码判定取消；PostgreSQL 稳定返回 `57014`；Oracle 必须在**忙连接自身**上调 `connection.break()`（另一条连接的 `break()` 无效），22 s 的查询 308 ms 内以 `ORA-01013` 结束，但 `DBMS_SESSION.SLEEP` 这类 PL/SQL 只在返回时才看到中断；SQLite 杀子进程。切分器 `rawSql` 已不含结尾分号，Oracle 直接可用。
5. **值保真要按驱动显式开启，且返回形态不同，UI 只能信列元数据。** mysql2：`supportBigNumbers/bigNumberStrings/dateStrings` 之后**所有整型列都变成字符串**（`SELECT 1` 也返回 `'1'`）；pg：`bigint/numeric` 天然是字符串，日期时间要覆盖 OID 1082/1114/1184 的 type parser 才不被重建成本地时间；oracledb：NUMBER 默认走 JS number 会四舍五入（`9007199254740993` → `...992`），要用 `fetchInfo` 按列或模块级 `oracledb.fetchAsString = [NUMBER]`（连接级 `fetchAsString` 在 26.1.0 实测不生效）；`node:sqlite`：`setReadBigInts(true)` 后**有声明类型的整型列是 BigInt，表达式是无类型 number**。有界结果仓的单元格编码要据此设计（M0）。
6. **连接层新增两件事：TLS 策略与版本来源。** MySQL 8.x 默认 `caching_sha2_password`，无 TLS 时 mysql2 拒绝取 RSA 公钥；TLS 又要处理自签证书（本轮用 `ssl: { rejectUnauthorized: false }`，产品需"验证/不验证/禁用 TLS"三档）。版本门禁的来源：MySQL `VERSION()`、PG `SHOW server_version`、Oracle 取 `product_component_version.version`（banner 现在叫 "Oracle AI Database 26ai Free Release 23.26.3.0.0"）、OceanBase 只能取 `ob_version()`。

### 顺带确认的 OceanBase 能力边界

| 能力 | OB CE 4.4.2.1（MySQL 模式） |
|---|---|
| `EXPLAIN` 基础 | 可用 |
| `EXPLAIN ANALYZE` | 不可用（能力表关闭） |
| `EXPLAIN FORMAT=JSON` | 可执行，但结果是**按行拆开的文本**（`Query Plan` 列多行），不是单一 JSON 文档，计划解析要单独处理 |
| `performance_schema.threads` | 不存在 |
| `information_schema.processlist` / `SHOW FULL PROCESSLIST` / `GV$OB_SQL_AUDIT` | 可用（会话管理走这些） |
| 文本协议多语句 | 始终开启，无法关闭 |

### 切分器的两个细节（与服务器一致，无需改）

- MySQL 家族 `--` 后必须跟空白才是注释：`SELECT 'a --'` 在反斜杠语义下切分器报 `split-error`，服务器同样报语法错误。
- P0 反例 `SELECT 'C:\'; DROP TABLE t; SELECT 'a' --'` 在反斜杠语义下切分器视为 1 条只读，服务器整体判定为语法错误（`'x' a ' --'` 两个表达式）——两者都让 DROP 永远不会执行；标准语义下切分器给 3 条（DROP 可见），扩展/二进制协议拒绝整段文本。

### 运行

```powershell
cd prototype/s0
npm install
npm run test:smoke            # 系统 Node
npm run test:smoke:electron   # DSH 自带 Electron 的 Node 模式（Host 真实运行时）
```

不可达的服务器会被 `skip` 而不是失败；容器启动命令见 `prototype/s0/README.md`。
