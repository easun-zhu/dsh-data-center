# Client 分块与槽位

本页说明 dsh-data-center 的浏览器一半（`packages/data-center/src/client/`）怎样拆成外壳与懒加载 chunk（按需加载的代码块）、各块受什么预算约束、向 DSH 注册哪些槽位（slot）、用到哪些 DSH Client 服务，以及 store、i18n、样式令牌与包边界的现状。Host 一侧的分层见[架构概览](./README.md)，预算的检查方式见[构建与检查](../development/build-and-checks.md#client-分块预算)。

## 目录

- [分块与预算](#分块与预算)
- [槽位](#槽位)
- [用到的 DSH Client 服务](#用到的-dsh-client-服务)
- [@ 连接提及源](#-连接提及源)
- [工具卡](#工具卡)
- [状态与 store](#状态与-store)
- [i18n](#i18n)
- [样式令牌](#样式令牌)
- [包边界（Client）](#包边界client)
- [相关页面](#相关页面)

## 分块与预算

`scripts/build.mjs` 用 esbuild 为每个入口单独打包（`bundle: true`，只把 `react` / `react-dom` 系列设为 external），所以每个 chunk 都是自成一体的 bundle，模块级状态互不相通。外壳 `lib/client.js` 只含 ModuleLoader 外壳、槽位入口与工具卡 / SQL 围栏层；其余代码按触发时机分成四个懒加载 chunk。

| chunk | 内容 | 预算 hard / warn | 当前字节 | 何时加载 |
|---|---|---:|---:|---|
| `client.js` | ModuleLoader 外壳 + 槽位入口 + 工具卡 / SQL 围栏层 | 136 / 124 KiB | 74,407 | 随 profile 加载 |
| `client.workbench.js` | `Workbench.tsx`：工作台全部视图、store、commands | 384 / 360 KiB | 353,062 | `main` 槽位首次挂载（`MainEntry` 的 `useChunk('workbench')`） |
| `client.settings.js` | `SettingsDialogs.tsx`：五个设置弹框 + JDBC 配置 | 112 / 100 KiB | 93,710 | 工作台头部首次打开任一设置弹框（`useChunk('settings', settingsOpen)`） |
| `client.editor.js` | `SqlEditor.tsx`：CodeMirror | 512 / 480 KiB | 473,299 | 第一个 SQL 标签可见时（`EditorArea` 的 `useChunk('editor', …)`） |
| `client.i18n-en.js` | `chunks/i18n-en.ts`：英文源句字典 | 128 / 120 KiB | 114,341 | `apply` 绑定词典之前（`ensureEnglishDictionary`） |

「当前字节」是写本页时 `packages/data-center/lib/` 里的值，下次构建会变。预算由 `scripts/check-manifest.mjs` 检查：超过 hard 即失败，超过 warn 只打印警告。没有 `exporters` chunk，导出代码在 workbench chunk 里。

### 加载机制

每个产物都被包成一次 DSH ModuleLoader 注册：

```text
window.__ModuleLoader__.load({ id: "dsh-data-center", chunk?: "client.<name>.js", factory: (require) => { … return module.exports; } })
```

外壳的 banner 额外把 DSH 交给入口工厂的 scoped `require` 存到 `globalThis.__dshDataCenterRequire`；`client/chunk-loader.ts` 的 `loadChunk(name)` 只做一件事：调用 `require.async('./client.<name>.js')`。带版本号的 URL、缓存、并发去重、HMR 失效后的重试全部由 DSH 的模块系统拥有，插件不复制这些逻辑。`use-chunk.ts` 把一次加载包装成 React 状态（`module` / `loading` / `error` / `retry()`），`MainEntry` 在失败时渲染「重试」。

构建时 `scripts/build.mjs` 读回每个产物，核对它以 `window.__ModuleLoader__.load({ id: "dsh-data-center"` 开头、以 `return module.exports; } });` 结尾，不符即构建失败。

### R6b 与 shell-bindings

因为每个 chunk 独立打包，一个同时被外壳与某个 chunk 运行时 import 的模块会存在两份，模块级可变状态永远不共享。`scripts/check-architecture.mjs` 的 R6b 以 import 闭包检查：分别计算外壳入口与四个 chunk 入口的运行时闭包，凡同时落在两侧、且源码含顶层 `let` / `var` 的模块即报错。唯一例外是 `client/i18n.ts`，它通过 `installLocale()` 把外壳已绑定的翻译器交给 chunk 那一份（见 [i18n](#i18n)）。

其余单例走 `client/shell-bindings.ts`：外壳在 `apply` 里用 `createShellBindings()` 建好桥，以引用方式经 `EntryProps.shell` 交给 `Workbench`；chunk 只 import 类型。

| 桥 | 外壳一侧 | chunk 一侧 |
|---|---|---|
| `contextMenus` | `ctx.inject(['contextMenus'])` 后 `mountContextMenus(service)` 发布 DSH 服务 | 已挂载的 Workbench 注册右键菜单贡献；服务缺席时 `open` 返回 `false` 走原生菜单 |
| `workbenchRuntime` | SQL 围栏的「在工作台打开」调用 `openSql(sql)`，没有处理器时先暂存 | `provide({ openSqlInTab })` 安装处理器并排空暂存的 SQL |
| `directoryPicker` | 优先 Desktop preload 的 `__DSH_DIRECTORY_PICKER__`，否则 `remote.directoryPicker.pick` | SQL 脚本树的系统文件夹选择器 |
| `workbenchStores` | 持有 Workbench 发布的 store 包，面板切走后仍存活，插件 scope 销毁时 `disposeWorkbenchStores()` | 首次挂载 `provide(stores)`，再次挂载直接复用 |

## 槽位

外壳 `client/index.tsx` 的 `inject` 是 `['slots', 'locale', 'remote', 'remoteAccess']`。槽位分两批注册：工具卡不依赖连接访问，在 `ctx.inject(['remote:database', 'sessions', 'uiWorkspace'])` 内立即注册；SQL 围栏等 `remoteAccess.whenAccess('database/listSessionBindings')`；工作台、侧栏入口与 AI 子槽位等 `remoteAccess.whenAccess('database/listConnections')`。

| 槽位 | key / id | 注册内容 | 渲染什么 |
|---|---|---|---|
| `main` | key `database`；子槽位 `database.ai.conversation`（`kind: 'single'`，`scope: 'session'`） | `MainEntry` | 加载 workbench chunk 并渲染 `Workbench`；加载中与失败各有占位，「重试」按钮 |
| `sidebar.panellist` | id `database`，order 1，label `t('ui.slot.sidebar')` | `PanelIcon` | 侧栏的数据库面板入口 |
| `database.ai.conversation` | 子槽位 | `ConversationEntry` → `EmbeddedConversationEntry` | 会话作用域的纯聊天视图，供旧式嵌入 AI 面板使用 |
| `tool.call.toolview` | key `db_read` / `db_execute` → `DbRunToolCard`；key `db_explain` → `DbExplainToolCard`；id `dsh-data-center/toolview/<key>` | 工具卡组件 | 见[工具卡](#工具卡) |
| `conversation.chat.markdown.fence` | key `sql`，id `dsh-data-center/fence/sql` | `SqlFenceLayer`，`inject()` 给出 `isBound(sessionId)`、`showWorkbench`、`openSqlInWorkbench` | 会话里 `sql` 围栏上的「在工作台打开」，只在该会话有绑定时出现 |

所有槽位入口经同一个 `entry()` 工厂拿到 `EntryProps`：生成的 `DatabaseApi`、`sessionServices`、`report`、`shell` 桥与 `locale`。

## 用到的 DSH Client 服务

| 服务 | 用途 | inject key |
|---|---|---|
| `slots` | `inject` + `register` 槽位 | `slots` |
| `locale` | `register(ns, id, dict)` 注册 zh / en 词典，`bind(ns)` 取翻译器，`setLocale` 切换 | `locale` |
| `remote` | `$mount(databaseContribution)` 挂载生成的 Remote 描述；`remote.agentPresets.select` 与 `remote.directoryPicker.pick` 是 DSH 自己的命名空间 | `remote`；命名空间用冒号形式 `remote:database`、`remote:directoryPicker`（DSH 会把点分键静默归一化，但将不再支持） |
| `remoteAccess` | `whenAccess('<service>/<method>', generator)`：等访问权到位再注册槽位 | `remoteAccess` |
| `contextMenus` | 工作台右键菜单，target 为 `dcConnection` / `dcGridColumn` / `dcGridRow` / `dcGridCell` | `contextMenus` |
| `inputTriggers` | `registerSource` 注册 `@` 连接源 | `inputTriggers` |
| `sessions` | `create` / `retain` / `scope` / `list.getSnapshot` / `refreshProjections` | `sessions` |
| `uiWorkspace` | `openSession(sessionId)` 把面板里的对话挪到主视图 | `uiWorkspace` |
| `workspaces` | `list.getSnapshot()` / `subscribe`，为面板挑偏好的 workspace | 可选，经 `get('workspaces')` 读取 |
| `layout` | `selectPanel('database')` 从 SQL 围栏跳到工作台 | 可选，经 `get('layout')` 读取 |

Desktop preload 另提供两个桥：`__DSH_DIRECTORY_PICKER__.pick()` 打开本机文件夹对话框；`__DSH_HOST_PATHS__.pathFor(file)` 报告 harness 一侧的宿主路径（设置弹框里的路径选择器使用）。两者缺席时功能降级而不是失败。

## @ 连接提及源

`workbench/mentions.ts` 的 `createConnectionMentionSource({ api, report })` 经 `inputTriggers.registerSource` 注册：trigger `@`，source 名 `dsh-data-center`，order 5，任何会话的 composer 都有这个源。候选身份与引用序列化在本地完成：`@连接名` 或 `@连接名/库名`（名字含空白时写成 `@"连接名`），引用是 `<connectionId>` 或 `<connectionId>/<database>`；地址摘要来自 manifest 的 `FieldSpec.role` 提示（host / port / service / path / database），从不读 option 键名。`/` 后的库下钻经 catalog store 按代（generation）缓存读取目录。选中即 `bindSession`：会话里第一个是主连接（primary），之后的自动是只读对比连接（comparison），候选上的提示标出「主连接」/「对比连接」。`serialize` 把引用展开成给模型的一句话，要求它通过工具的 `target` 参数使用该连接。

## 工具卡

`workbench/DbToolCard.tsx` 注册到 DSH 的 `tool.call.toolview` 槽位：`db_read` 与 `db_execute` 共用 `DbRunToolCard`，`db_explain` 用 `DbExplainToolCard`（计划树走 `PlanTreeTable`）。卡片只渲染 Host 附加在工具结果上的 `presentationMeta`（`shared/tool-presentation.ts`：环境标签、连接 / 库、每条语句的状态与行数事实、诊断、是否经审批），不发任何 Remote 调用，所以不等连接访问权。可折叠面板默认在非 `ok` 状态展开，标题行显示工具名、环境标签与一行摘要。

## 状态与 store

每个特性 store 建在 `store.ts` 的 external-store 原语上，由 `workbenchStores.ts` 以显式依赖注入组合；跨 store 调用全部经组合器，没有模块全局。store 包由外壳的 `workbenchStores` 桥持有，面板切走再切回不重新引导。

| 文件 | 职责 |
|---|---|
| `store.ts` | 最小 external-store 原语：一个不可变快照、浅相等、按 key 的单调序列 token（旧响应被丢弃）、监听器集合 |
| `react.ts` | React 绑定：`useStoreState` / `useStoreSelector`，只在选中切片变化时重渲染 |
| `workbenchStores.ts` | 组合各特性 store；`WorkbenchStores` 是外壳与 Workbench 之间传递的包 |
| `connectionsStore.ts` | 连接、驱动目录与 Host 的连接会话；异步写入带序列 token |
| `editorStore.ts` | SQL 标签、连接详情标签与当前连接选择；每个标签的 CodeMirror 视图状态 |
| `runStore.ts` | 每个 SQL 标签一个 run 槽位；流事件应用与有上限的 resync 恢复 |
| `resultStore.ts` | 按 Host resultId 分页；每次页写入带 runId 守卫 |
| `transactionStore.ts` | 托管事务列表（序列守卫重载）；BEGIN 选项按产品 limits 过滤 |
| `catalogStore.ts` | 目标快照与目录缓存，键 `connection / generation / catalogEpoch / kind / key`；编辑器补全 schema |
| `taskStore.ts` | 后台任务（导出流）与产物 |
| `preferencesStore.ts` | 偏好、AI 策略与布局；所有本地保存经一个串行写队列 |
| `scriptsStore.ts` | SQL 脚本文件夹树、打开到 SQL 标签、保存 |
| `uiStore.ts` | 通知行、结果区覆盖层（历史 / 任务）、一次只开一个的设置弹框 |
| `control-watch.ts` | 控制面 watch 循环：序列续接、resync 恢复、重连退避 |
| `file-sink.ts` | 产物下载的客户端落点：File System Access API 流式写文件；没有流式 sink 时超过 64 MiB 的产物拒绝下载 |

## i18n

命名空间是 `dsh-data-center`（`client/i18n.ts` 的 `LOCALE_NS`）。源 key 就是传给 `t()` 的中文原句（约 930 处），英文文案在 `i18n-text-a.ts` 与 `i18n-text-b.ts` 两张表（共 1,132 条），由 `chunks/i18n-en.ts` 重新导出并打成独立 chunk。DSH 的 locale 服务对中文 locale 按 zh → en 回退，所以 zh 词典必须把每个源 key 镜像回自身，否则中文界面会读到英文；`ensureEnglishDictionary()` 加载 chunk 时同时写两张词典（en 写译文，zh 写 key 本身）。语言默认跟随 DSH，缺词条回退中文源句。

`apply` 里 `registerLocale(locale)` 向服务 `register(ns, id, dict)` 注册 zh / en 两份词典并 `bind(ns)` 取回翻译器，装进模块级 `t`；重复注册（namespace / locale 已有属主）被容忍并保留已有词典；返回的翻译器带 `dispose()`，由 scope effect 在热重载或插件重载时调用。服务缺席时 `t()` 读内置 zh 词典。

切换语言走 `setUiLocale('zh' | 'en')` → `locale.setLocale(id)`。重渲染桥是 `i18n-react.ts` 的 `useUiLocaleRevision()`：以 `useSyncExternalStore` 订阅 locale 服务的 `revision`，DSH 在切换语言或词典变化时递增它，外壳入口（`MainEntry` / `ConversationEntry`）与 chunk 内组件都调用它。chunk 那份 `i18n.ts` 有自己的模块状态，所以外壳把已绑定的翻译器与服务以 `ShellLocale`（`{ translator, service }`）作为数据交给 `Workbench` 与 `SettingsDialogs`，二者渲染时 `installLocale(translator, service)`，否则 chunk 会在英文界面显示中文回退且切换语言不重渲染。工作台「常规」弹框提供 中文 / English 覆盖。

## 样式令牌

外壳在 `apply` 里把 `styles.ts` 的 `WORKBENCH_STYLES` 作为 `<style data-dc-styles>` 一次性插入 `<head>`，卸载时移除。组件不引入独立 CSS 文件（esbuild 把 `.css` 当文本），视觉一致性靠消费 DSH 的 CSS 自定义属性：`--dsh-hairline-width`、`--dsw-alias-border-l1` / `-l3`、`--dsw-alias-bg-base`、`--dsw-alias-state-success-primary`、`--dsw-alias-state-error-primary`、`--dsw-alias-state-warn-primary`、`--dsw-alias-label-tertiary` 等，内联样式里都带回退值。自己的类名以 `dc-` 开头（`dc-panel`、`dc-btn`、`dc-pill`、`dc-muted`、`dc-card` 等）。

## 包边界（Client）

- `packages/data-center/package.json` 的 `dsh.client` 声明 `platform: web` 与 13 个 `@deepseek-ai/dsh-*` inject 包：api-remotes、api-session-controller、api-workspace-controller、client-locale、client-ui-chat、client-ui-context-menu、client-ui-conversation、client-ui-input-trigger、client-ui-layout、client-ui-session、client-ui-settings、client-ui-tool、client-ui-workspace。
- Client 只能在浏览器运行，不得 import SDK `./runtime`、任何 DriverPack、Host 代码或 Node 内置；只用 `@dsh-data-center/driver-sdk/wire` 的类型与 `./cells` 纯运算层（R4 / R5）。
- 工作台视图不直接调用生成的 API 客户端，只经 store 与 commands（R16）。
- 含顶层可变状态的模块只能属于一个 chunk（R6b），跨 chunk 共享走 `shell-bindings.ts`。

## 相关页面

- [架构概览](./README.md)
- [RPC、审计与事件流](./rpc-and-events.md)
- [Agent 工具与预设](./agent-tools-and-preset.md)
- [构建与检查](../development/build-and-checks.md)
- [AI DBA](../user/ai-dba.md)
- [项目 README](../../README.md)
