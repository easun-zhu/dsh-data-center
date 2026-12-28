> **历史记录** · 原文件 `docs/数据库管理插件-M0验证记录.md`（数据库管理插件 — M0 垂直切片验证记录）· 首次提交 2026-12-18 · 状态：验证记录（已完成）
> 本文冻结，不再更新；当前契约见 [发布验证流程](../release-verification.md)。索引：[设计记录](../../design/README.md) · [验证记录](../README.md)。

> **历史文档（v1 / 0.2.0-m4）**：仅记录当时的架构、功能与验证，不是 v2 的规范或接口依据。v2 以 README.md 与 [架构改造方案](./dsh-data-center-架构改造方案.md) 为准。

# 数据库管理插件 — M0 垂直切片验证记录

对应 [总体设计 v0.4 §14 M0](数据库管理插件-总体设计.md)：正式单包骨架与边界检查；owner 手动 MySQL 一条读路径走通；保守策略、事务/脚本租约、结果过期与取消的基本对象模型落地；`preflight` 迁入；没有第二条旁路执行路径；P0 反例在回归测试中。前置条件 [S0 记录](数据库管理插件-S0验证记录.md) 已全部回写。

## 状态

| 项 | 状态 |
|---|---|
| 单包骨架（根 `package.json`、`cordis.patch.yml`、`src/{shared,host,client}`、`scripts/`、`locale/`、`icon.svg`、`docs/DETAIL.md`） | ✅ |
| 边界检查 `scripts/check-boundaries.mjs`（设计 §2.1 五条规则） | ✅ 通过 |
| 清单检查 `scripts/check-manifest.mjs`（files/exports/patch/locale 键一致/client 加载契约） | ✅ 通过 |
| `preflight` 迁入 `src/host/domain` + `src/shared`，68 个契约测试在新位置通过 | ✅ |
| MySQL 适配器：连接 / 二进制协议 execute / serverInfo / 能力探测 / KILL QUERY 取消 / 只读会话 / 错误映射 | ✅ 对 Docker `mysql:8.4`（127.0.0.1:3308）实测 |
| Domain：`RunRunner`（唯一执行循环）、`RunRegistry`（取消）、`ConnectionRegistry`、`DatabaseService`（owner 门禁 + 手动策略 + 有界结果 + 过期 + 策略） | ✅ |
| Host Remote（`ctx.database`，SRC 模式）：连接 CRUD / test / `run` 事件流 / cancel / runStatus / resultPage / aiPolicy / updateAiPolicy | ✅ 运行时：`include:database` / `include:preset-database-dba` 均 active；storage 单元 `~/.dsh/storages/dsh_data_center/policy/default.json` 已创建并播种（全关、revision 1） |
| 浏览器半：手写 Remote 贡献、stores、连接面板、工具栏、编辑器（Ctrl/Alt+Enter）、结果 tab（数据/消息）、状态栏、侧栏入口、设置页、错误边界 | ✅ 运行时（`cordis_inspect` Slots.listSubTree）：`main` 出现 `key: "database"`、`sidebar.panellist` 出现 `id: "database"`（order 1），均 active——说明 client.js 已加载、`remote.$mount` 成功、`ctx.inject(['remote.database'])` 触发、`whenAccess('database/listConnections')` 已放行 |
| 测试 **113/113**（`npm test`）：domain 68 · runner 8 · service 11 · connections 7 · shared 连接规则 4 · P0 回归 4 · MySQL 集成 7 · client stores 4 | ✅ |
| 装进 profile（`pnpm link` junction → `stage/dsh-data-center`） | ✅ 已链接；**Host 半需要重启 DSH 才激活** |
| 用户在 DSH 里跑通"新建连接 → 测试 → 保存 → 运行 SELECT → 表格" | ✅ **2026-12-17 用户实测跑通**：测试一步 `MySQL 8.4.13 · 字符串转义语义 backslash`（真实 Client → Host → Docker MySQL 8.4 → 回来）；保存一步有盘上证据（`~/.dsh/storages/dsh_data_center/connections/69403f2f-….json`，`local84` 127.0.0.1:3308，revision 1，`auth.kind: env` → `DC_DB_LOCAL84_PASSWORD`，记录里没有密钥）；运行一步用户确认"执行有数据"（编辑器 → 切分/prepare → runner → 有界结果仓 → 表格）；第三轮的端口框加宽与必填 `*` 标记也已确认可见 |

安装过程的两个坑（已解决，对应下文发现 7/8）：首次安装后 Host 报 `Dynamic require of "buffer" is not supported` → Host ESM 产物加 `createRequire` banner；原地更新后 `install_bundle` 返回 `already-installed`，要 `set_plugin include:database enabled true`，Host 半改动显示 `restart-required (unmanaged-plugin)`，用户重启后两个条目 active。

## 包结构

```
dsh-data-center/                 ← 工作区根即包根（docs/ 与 prototype/ 不在 files 白名单里）
├─ package.json                  exports: . · ./client · ./tools · ./locale/*.json · ./icon；dsh.bundle.patch + dsh.client
├─ cordis.patch.yml              两行 insert：database（本包）+ preset-database-dba（预设，挂 ./tools）
├─ tsconfig.json                 NodeNext · strict · allowImportingTsExtensions（Node 24 strip-types 与 esbuild 共用同一份源码）
├─ scripts/                      build.mjs · check-boundaries.mjs · check-manifest.mjs · stage.mjs · strip-check.cjs
├─ locale/{zh,en}.json           单一文案来源，client 经 JSON import 打进 bundle
├─ icon.svg · docs/DETAIL.md
├─ src/shared/                   errors(DomainError + 码表) · categories · versions · capabilities · contracts(线上类型) · connection-rules(Host/Client 共用的连接规则)
├─ src/host/
│  ├─ index.ts                   apply(ctx) → ctx.plugin(DatabaseController)
│  ├─ tools.ts                   预设挂载的子路径入口；M0 不注册工具（M2 的 db_* 从 ctx.database.domain 读 Domain）
│  ├─ config.ts                  装载期默认值（maxRows 1000 / maxCellBytes / queryTimeoutMs 60s / txIdleMs 5min）
│  ├─ remote/controller.ts       TypertRemoteService 'database'：每个方法 requireOwner，DomainError→RemoteError
│  ├─ domain/                    authorization · sql-risk · policy · prepared-run · result-store · tx-leases · table-edit · tool-surface · product-profile（迁入）
│  │                             + connections · runner · runs · events · service（新）
│  ├─ ports/connector.ts         Adapter · Connection · TxControl · AdapterResolver（domain 只认 ports）
│  ├─ adapters/mysql/            connection.ts(execute/cancel/serverInfo/effectiveCapabilities/tx) · errors.ts(错误映射) · adapter.ts
│  └─ storage/                   spec.ts(zod schema + 手写 DataCenterDomain 句柄) · repositories.ts(ConnectionStore/PolicyRepository/CredentialResolver 实现)
└─ src/client/
   ├─ index.ts                   apply(ctx)：mount 手写 Remote 贡献 → ctx.inject(['remote.database']) → remoteAccess.whenAccess → main/sidebar.panellist/settings.section
   ├─ remote/database.ts         描述符与 run 流（SRC 模式，与 Host 方法一一对应）
   ├─ stores/                    snapshot(极简快照 store) · connections · editor · results · settings
   ├─ views/                     registry.ts(结果视图注册表) · DataGrid · Messages · styles.ts(只用 --dsw-alias-* 真实 token)
   └─ page/                      DatabasePage · ConnectionPanel · Toolbar · EditorTabs · ResultTabs · StatusBar · SettingsSection · ErrorBoundary
```

## 运行

```powershell
npm install                     # 依赖树含 @deepseek-ai/dsh-client-test-runtime@0.3.0-rc.3（带来全部 DSH 类型）；zod 钉 4.6.6
npm run typecheck               # tsc，8GB 堆（DSH 类型树大）
npm test                        # node --test --experimental-strip-types；MySQL 集成在 3308 不可达时 skip
npm run build                   # esbuild：Host ESM（@deepseek-ai/*、zod 外置；mysql2 打包）+ client 加载契约
npm run check                   # check-boundaries + check-manifest
npm run stage                   # build + 按 files 白名单复制到 stage/dsh-data-center（安装用）
```

安装：`plugin_manager install_bundle` 指向 `stage/dsh-data-center`（pnpm link，junction）；原地改文件后 `set_plugin include:database enabled true`，Host 半改动需重启 DSH；client.js 走 Client HMR。

## 这一轮的发现（已回写设计）

1. **`@deepseek-ai/dsh-persona` 在 rc.3 不存在**。设计 §5.3 预设行里的 persona 插件是未核实项；M0 预设只挂 `./tools` 入口，人设/提示注入方式在 M2 定（候选：`agent.inject()`、系统提示包）。
2. **凭据走 `ctx.credentials`（`@deepseek-ai/dsh-credentials`）**，引用必须是环境变量名（`^[A-Za-z_][A-Za-z0-9_]*$`）。设计 §11 的 `database/password/<connectionId>` 不是合法引用；实现为用户可改的引用（默认 `DC_DB_<名称大写>_PASSWORD`），表单里输入的密码经 `credentials.set(ref, value)` 写入 DSH 凭据存储，连接记录里只有引用。无凭据服务时回退到启动环境读取，不能写入。
3. **MySQL 预编译协议拒绝 `BEGIN` / `START TRANSACTION`**（`ER_UNSUPPORTED_PS`），`COMMIT`/`ROLLBACK`/`SET autocommit` 可以。设计要求所有语句走二进制协议，所以裸事务控制脚本会整段失败。M0 的修法：Domain 已切分并分类、切片不含用户数据的 `begin` 语句走文本协议 `query()`，其余仍 `execute()`。
4. **`CREATE DATABASE` / `CREATE TEMPORARY TABLE` 同样被预编译协议拒绝**。工作台里这两类 DDL 会得到 `database/driver`（附 vendor code）。M1 要决定：接受限制并给出明确提示，或对无参数 DDL 开文本协议。
5. **`information_schema.innodb_trx` 看不到尚未碰表的事务**：刚 `BEGIN` 时为空。适配器的事务标志因此是三态：`begin`→true、`end`→false、其他→未知；`refresh()` 只在未知时用服务器真值裁决，已见 BEGIN 不会被空表"洗掉"。
6. **`defineDomain` 的类型推断在 zod 4.6 下让 tsc 报 TS2589**（类型实例化过深）。spec 以 `DomainSpec` 基类型断言调用，Domain 句柄类型（`DataCenterDomain`/`KvTableLike`）手写；zod 版本必须与 npm 发布的 DSH 包钉死的一致（4.6.6），否则出现两份 zod 实例、类型不相容。运行时 profile 用的是 4.6.7，补丁差异无关。
7. **Host ESM 打包 CJS 驱动要给 `require`**：mysql2 打进 ESM 后经 esbuild 的 `__require` 垫片访问 `buffer`/`net` 等，Host 加载报 `Dynamic require of "buffer" is not supported`；banner 里 `createRequire(import.meta.url)` 解决。
8. **安装器对本地路径用 `pnpm link`（junction）**：被链接包的 `dependencies` 不会装进 profile，所以驱动必须打进产物；文件原地更新后要 `set_plugin include:database enabled true`，Host 半改动仍要重启 DSH。
9. **`RunRegistry` 的控制器必须是 runner 观察的那个**：首版里注册表自建 AbortController、runner 拿的是另一个 signal，`cancel()` 打不到执行循环——测试（cancel/shutdown 超时）抓到后改为 service 统一创建并传递。
10. **MySQL 的 `--` 后必须有空白才是注释**，`--'` 不是注释而是打开未闭合字符串：P0 反例在 `mysql + standard` 语义下是 `database/split-error`（fail closed，服务器同样拒绝整段），在 `postgres + standard` 下才是 3 条且 DROP 可见。回归测试按两种语义分别断言。
11. **Node 的 `--experimental-strip-types` 与 `node --check` 不兼容**（`--check` 对 .ts 恒失败）；`scripts/strip-check.cjs` 用 `node:module.stripTypeScriptTypes` 做解析检查，定位测试文件的语法问题。
12. **S0/S2 的教训在正式包里又踩了一次**：`client/index.ts` 的 slot `inject` 返回了 `t`，而声明 `locale: NS` 的注册由渲染器提供 `t`——Slot 树里注册正常（`cordis_inspect` 看到 `main`/`sidebar.panellist` 都 active），但渲染面板时会报 duplicate prop。已改为只注入 `workbench`/`report`。**结论：Slot 树 active 不等于能渲染，每个 slot 入口在自动化检查之外还要一次真实渲染。** 顺带核实：Gateway 的 stream 路径与 unary 共用 `prepareInvocation`，`this.ctx.invocation` 在 `run` 生成器里可用，owner 门禁在流上同样成立。
13. **Remote 控制器不能用 `#private` 字段（UI 第一轮用户报告 `[database/internal] Cannot read from private field`）**：Gateway 以 `Reflect.apply(method, receiver, args)` 调用，`receiver` 是为重绑 `ctx` 的 Proxy（`dsh-api-gateway` 源码注释："Cordis rebinds `this.ctx` to the accessing Context"），私有字段经 Proxy 品牌检查失败。尖刺用的是 TS `private`（普通属性）所以没暴露。已改为普通字段，并在 `check-boundaries` 加了规则：`host/remote` 里禁止 `#private`。
14. **"Access denied for user 'root'@'localhost'" 其实是连错了实例（UI 第二轮）**：表单默认端口 3306，而本机 3306 上是 WSL 的 MySQL（root 走 `auth_socket`，拒绝任何密码，错误码 `ER_ACCESS_DENIED_NO_PASSWORD_ERROR`/1698，WSL2 的 localhost 转发让连接显示为 `localhost`）；Docker 的 8.4 在 3308，从本机连时服务器看到的是 `'root'@'172.17.0.1'`。映射表原本没覆盖 1698 落到了 `database/driver`。已补映射为 `auth-failed`，并让连接期的拒绝/超时错误附带实际拨号的 `host:port`，测试失败时提示核对端口。
15. **连接表单的端口框看不见完整数字（UI 第三轮）**：主机/端口用了 `1fr 120px` 的网格，但每个格子里仍是"72px 标签 + 输入框"的行布局，端口输入框只剩约 24px 的文字区。改为主机与端口同一行，端口框固定 88px。同轮加上必填校验：规则只写一份在 `src/shared/connection-rules.ts`（`connectionIssues()` 返回 `{ field, rule }`），Host 的 `validateConnectionInput` 改为调用它并对第一条抛 `invalid-request`（消息文案不变，既有测试不动），Client 用同一函数做行内提示（`*` 标记、首次提交后才显示、聚焦首个出错字段、边改边校），Host 返回的 `invalid-request` 若带 `field` 也显示在字段下。**结论：Client 校验是反馈不是门禁，Host 的检查原样保留；规则文案由各半按 `rule` 自行映射（Host 英文、Client 走 locale），UI 继续不解析 Host 消息。**

## 设计要求落到了哪里

| 要求 | 落点 |
|---|---|
| D8 调用者由 Host 认定 | `controller.caller()` 从 `ctx.invocation.peer` 发放；`requireOwner` 用 WeakSet 拒绝任何非 Host 发放的对象（`service.test.ts` 第 1 条）；`runManual` 拒绝请求里的 `origin/sessionId/agentId/txId` |
| 唯一执行路径 | `test/regressions/p0.test.ts`「no second road」扫描 `src/host`，`connection.execute(` 只允许出现在 `domain/runner.ts` |
| D3 手动执行不受 AI 开关限制 | `decideManual` 只看连接只读；`service.test.ts`「manual runs are not subject to the AI switches」 |
| D11 有界结果仓 | `RunRunner.#account`：数组一次 `append`、异步迭代逐行；1000 行截断有测试；`resultPage` 只读缓存，TTL 过期抛 `database/result-expired` |
| D12 租约 | 每次运行一条专用连接；结束前 `tx.refresh()` → `releaseAfterRun`：遗留事务回滚（`rolled-back`）、状态不明销毁（`destroyed`），状态栏可见；`TxManager` 已构造，`runScript` 路径待 M1 有连接池时接入 |
| 取消 / 超时 | `RunRegistry.cancel` 幂等；runner 自己的 timeout → `database/timeout`；MySQL 用第二条连接 `KILL QUERY`（集成测试 < 5s） |
| S2 错误边界硬要求 | `page/ErrorBoundary.tsx` 包住 `main` 条目与设置条目 |
| S4/S6 实时策略不重载 | `PolicyService` + storage `policy` 表；设置页开关直接调 `updateAiPolicy`，修订号 Host 持有 |

## 待办（进入 M1 前）

- 重启后 Host 半的共享规则改动才生效（行为与之前一致，只是规则搬了位置）。
- 结果 tab 首页拉取目前发生在 `run/completed` 之后；长流式结果在 M1 改为 `result/created` 后即分页。
- 编辑器是 textarea（M1 换 CodeMirror）；网格无虚拟化（M1）。
- 连接面板"编辑"是整表单重填；M1 做 CRUD/导入导出。
- 快捷键目前只在编辑器 textarea 上监听（Ctrl/Cmd+Enter / Alt+Enter），M4 迁到 `ctx.shortcuts.register`。
