# DSH 版本兼容

本页说明 dsh-data-center 对 DeepSeek Harness（DSH）版本的声明、为什么下限是 `0.4.0-rc.1`、各版本的可用性、DSH 升级指南里哪些变更会影响到本插件，以及 DSH 发新版后你怎么复核。DSH 版本号与 git tag 是本页的主题，所以正文直接引用它们；其它页面只引用 `engines.dsh`。

## 声明范围

`engines.dsh` 在根 `package.json`、`packages/data-center/package.json` 与六个 `packages/driver-*/package.json` 里都是 `>=0.4.0-rc.1`。DSH 加载插件时只看 `engines.dsh`（存在时忽略 `peerDependencies`），比较规则是 semver：比较符里带预发布后缀时，该预发布版本本身也能匹配。用 DSH 自带的 semver 7.8.6 核实过：

| 运行中的 DSH | `>=0.4.0-rc.1` |
|---|---|
| `0.4.0-rc.1`、`0.4.0-rc.2`、`0.4.0`、`0.4.1`、`0.5.0` | 接受 |
| `0.4.0-alpha.3`、`0.3.0-rc.4`、`0.3.0` | 拒绝 |

拒绝时 DSH 报 `incompatible-version`，并带上 `runtimeVersion`。没有上界：更高的 DSH 版本默认允许加载，是否真的可用要靠下文「DSH 发新版后怎么复核」确认。

## 为什么是 0.4.0-rc.1

- **预设模板行**：`database-dba` 预设逐行镜像 DSH 的 Standard 模式，其中 `progress-updates` 行（`@deepseek-ai/dsh-progress-updates`）最早出现在 `0.4.0-alpha.1`，`0.3.0-rc.3` 与 `0.3.0-rc.4` 的 Standard 预设里没有它。在 0.3.x 上这一行永远起不来；它属于 `interaction` 能力组（与 `tool-ask-user`、`tool-todo` 同组），预设注册会缺行，`database-dba`（AI 面板 + `db_*` 工具）不可用，而工作台本身能加载。
- **模板来源钉死版本**：[`STANDARD_TEMPLATE_SOURCE`](../../packages/data-center/src/host/preset/standard-template.ts) 记录生成模板时安装目录的 `dsh-web-app` 版本（当前 `dsh-web-app@0.4.0-rc.1`），`npm run check:preset-drift` 只在这个版本上通过。
- **其它依赖都早于它**：Client 的 `dsh.client.inject` 列了 13 个包——`@deepseek-ai/dsh-api-remotes`、`dsh-api-session-controller`、`dsh-api-workspace-controller`、`dsh-client-locale`、`dsh-client-ui-chat`、`dsh-client-ui-context-menu`、`dsh-client-ui-conversation`、`dsh-client-ui-input-trigger`、`dsh-client-ui-layout`、`dsh-client-ui-session`、`dsh-client-ui-settings`、`dsh-client-ui-tool`、`dsh-client-ui-workspace`；peer 是 `@deepseek-ai/cordis >=4.2.0`、`dsh-storage-domain`、`dsh-tools`、`dsh-typert-protocol`（均为 `>=0.3.0-rc.3`）与 `zod ^4`。Host / Client 用到的 API——credentials record API、`agentPresets.register / composedPreset / presetForSession`、`agent/created` 与 `agent/disposed`、`tools/pre-execute`、`dshHomePath`、`configEditor`、`remote.$mount`、`inputTriggers.registerSource`、`sessions.create({ workspaceId, agentPreset })`、`directoryPicker`——从 `0.3.0-rc.3` 到 `0.4.0-rc.1` 都存在。

## 各版本可用性

| DSH 版本 | 插件加载 | 工作台 | AI 预设 | 验证方式 |
|---|---|---|---|---|
| `0.3.0-rc.3` | 被 `engines.dsh` 拒绝 | 若绕过 engines 可加载（点分关联键时代） | 不可用：缺 `progress-updates` 行 | git 历史核对 Standard 预设 |
| `0.3.0-rc.4` | 被 `engines.dsh` 拒绝 | 同上 | 同上 | 同上 |
| `0.4.0-alpha.1` … `0.4.0-alpha.3` | 接受 | 可加载 | 预设行齐全 | 仅 semver 与源码核对，未运行时验证 |
| `0.4.0-rc.1` | 接受 | 可用 | 可用；`check:preset-drift` 通过 | 运行时验证 |

## 升级指南映射（git 核实）

DSH 仓库的 `docs/upgrade-guide/v<version>/` 目录名是「正在离开的版本」而不是「要升到的版本」，而且多个目录落在同一个下一个 tag。按 git 核实：

| 指南目录 | 随哪个版本发布 | 条目 |
|---|---|---|
| `v0.3.0-rc.3/*`、`v0.3.0-rc.4/*`、`v0.4.0-alpha.1/*` | `0.4.0-alpha.1` | workflow / ralph 移除；`agent-tool-presentation` 移除，改为 `tool-registry-native` / `-ptc`；`agent/request-error` 改为 `agent/request-finish`；启动时必须有 `credentials` 条目；`/client/directories` 移除；cordis 关联键 `.` 改为 `:`（带静默归一化） |
| `v0.4.0-alpha.2/*` | `0.4.0-alpha.2` | `timer` 改为 `std:timer`（注入 `timer` 的插件永远不激活）；`ctx.agentLoop.create` 改为 `ctx.agents.create`；`inputTriggers` 拆成 `@deepseek-ai/dsh-client-input-trigger`；`client-commands` 要在 `ui-commands` 之前；transcript 宽度改用 CSS 变量；`workspaceFiles` 改为 `{ path, hostId }`；`session.search` 改为 `searchStream` |
| `v0.4.0-alpha.3/llm-type-map-declarations` | `0.4.0-alpha.3` | 纯类型变更：`@deepseek-ai/dsh-llm/types` |
| `v0.4.0-rc.1/*` | — | 尚无此目录 |

## 本插件的暴露面

对照上面每个条目，本插件都不受影响，原因如下：

| 指南主题 | 影响 | 原因 |
|---|---|---|
| `timer` 改为 `std:timer` | 不受影响 | 插件不注入、不使用 `ctx.timer`；定时器全部经 Host 的 `RuntimeEnvironment`（架构规则 R20） |
| `agentLoop.create` 改为 `agents.create` | 不受影响 | 不调用 `agentLoop.create`，也不用 `agentCarrier` |
| `dsh-llm` 类型映射 | 不受影响 | 不引用 `@deepseek-ai/dsh-llm` 的映射 |
| `agent-tool-presentation` 移除 | 不受影响 | 不依赖该包；工具卡由 `tool.call.toolview` 槽位与 `shared/tool-presentation.ts` 自己渲染 |
| `agent/request-error` 改为 `agent/request-finish` | 不受影响 | 不监听 `agent/request-error`；只监听 `agent/created` 与 `agent/disposed` |
| `credentials` 启动必备 | 不受影响 | 核心经 DSH credentials record API 写凭据，不自带凭据存储 |
| `/client/directories` 移除 | 不受影响 | 不调用 `/client/directories`；目录选择走 `remote:directoryPicker` |
| cordis 关联键 `.` 改为 `:` | 已迁移 | [`src/client/index.tsx`](../../packages/data-center/src/client/index.tsx) 已用 `ctx.inject(['remote:database', …])` 与 `ctx.inject(['remote:directoryPicker'], …)`；DSH `vendor/cordis/src/utils.ts` 里 P19 的静默归一化只是过渡，不要依赖 |
| `inputTriggers` 拆包 | 已迁移 | `package.json#dsh.client.inject` 已列 `@deepseek-ai/dsh-client-ui-input-trigger`，Client 用 `ctx.inject(['inputTriggers'], …)` 取服务后 `registerSource` |
| `client-commands` 先于 `ui-commands` | 不受影响 | 不注册 `client-commands` |
| boolean prepend、`session.page`、`Workspace.path`、`workspaceFiles`、`session.search` | 不受影响 | Client 只用 `sessions.create({ workspaceId, agentPreset })`、workspace 列表的 `workspaceId` / `title` / `sessionIds` 与 `agentPresets.select`，不用这些字段或方法 |

## DSH 发新版后怎么复核

1. 读新版本 `docs/upgrade-guide/v<new>/` 下的每个条目，逐条对照上面的暴露面表；有新条目就先判断插件是否用到对应 API。
2. 在新 tag 上 `git grep` 每个注入 / peer 包名：13 个 `dsh.client.inject` 包、`@deepseek-ai/cordis`、`dsh-storage-domain`、`dsh-tools`、`dsh-typert-protocol`，确认仍以同名导出。
3. 重新生成预设模板并核对漂移：`DSH_INSTALL_DIR=<安装目录> node scripts/gen-standard-preset.mjs && npm run check:preset-drift`；模板变了就提交，并更新本页对 `STANDARD_TEMPLATE_SOURCE` 所指版本的说明。
4. 跑 `npm test`、`npm run check`、`npm run check:docs`。
5. 核对 `engines.dsh` 仍匹配运行中的 DSH 版本（不匹配时 DSH 的 `incompatible-version` 错误会带 `runtimeVersion`）；DSH 若有破坏性变更，再决定是否抬高下限。
6. 更新本页「各版本可用性」与「升级指南映射」两张表。

## 相关页面

- [开发概览](./README.md)
- [构建与检查门](./build-and-checks.md)
- [测试](./testing.md)
- [AI 工具与预设](../architecture/agent-tools-and-preset.md)
- [发布验证流程](../verification/release-verification.md)
