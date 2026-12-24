# DriverPack 接入指南

> 给 dsh-data-center 接入一个新数据库（SQL Server、ClickHouse、达梦、……）要做什么、按什么顺序做、哪些地方容易踩坑。
> 接口以 `@dsh-data-center/driver-sdk`（apiVersion **2**）导出的类型为准；本文的源码链接都指向仓库里的实现，可以对照着写。
> 最小可编译示例：[`examples/minimal-driver.ts`](../examples/minimal-driver.ts)（根 `npm run typecheck` 覆盖，所以它始终对已发布的 SDK 声明有效）。

## 0. 一分钟理解

| 概念 | 是什么 |
|---|---|
| **DriverPack** | 一个 npm 包 = 一个 Cordis 插件 = 一份 `DriverManifest`。一个包可以声明多个**产品**（例如 MySQL 与 OceanBase-MySQL 共用一个包） |
| **Product** | 一种可连接的数据库。连接字段、命名空间层级、方言词法、能力清单都声明在这一层 |
| `DriverContribution` | 插件向核心注册的东西：`manifest` + `load(productId)` |
| `ProductRuntime` | 产品级无状态对象：连接校验、`connect`、方言、值编解码、错误分类 |
| `DriverSession` | 一条物理连接：`probe / execute / cancel / close` + 显式的 `facets` |

核心（dsh-data-center）**不认识任何数据库产品**。它只做三件事：按 manifest 渲染连接表单和对象浏览器；按 `SqlAuthoringProfile` 切分 / 分类 SQL 并做权限与策略判定；按 `features` 声明决定界面上哪些按钮可用。所有真正访问数据库的代码都在你的包里。

DriverPack 是**进程内可信代码**，不是沙箱：它和 Host 跑在同一个 Node 进程，有同样的文件 / 网络 / 内存权限。只安装你信任的驱动。

### 参考实现

四个首批驱动各有一份实现说明（包内 `README.md`），写新驱动时按能力对照：

| 驱动 | 产品 | 续取 | 取消 | 执行计划 | 说明 |
|---|---|---|---|---|---|
| driver-mysql | MySQL / OceanBase-MySQL | offset 重查（`LIMIT n+1 OFFSET`） | `KILL QUERY`（第二条连接） | `EXPLAIN FORMAT=JSON` / `EXPLAIN ANALYZE` | [实现说明](../../driver-mysql/README.md) |
| driver-postgres | PostgreSQL ≥ 12 | 命名 portal 游标 | `pg_cancel_backend`（第二条连接） | `EXPLAIN (FORMAT JSON)` / `EXPLAIN (ANALYZE, FORMAT JSON)` | [实现说明](../../driver-postgres/README.md) |
| driver-oracle | Oracle ≥ 12c / OceanBase-Oracle | 游标 | 忙连接自身 `break()` | `EXPLAIN PLAN` + `DBMS_XPLAN.DISPLAY` / `FETCH FIRST` 包装真跑 + `DISPLAY_CURSOR` | [实现说明](../../driver-oracle/README.md) |
| driver-sqlite | SQLite | 游标 | 杀 runner 子进程（destroy-session） | 不提供 | [实现说明](../../driver-sqlite/README.md) |

读计划文本的两种现成做法：PostgreSQL 让服务器直接回 JSON（`normalizePostgresPlan`）；MySQL 的 `EXPLAIN ANALYZE` 只有树形文本，`planOutcomeFromAnalyzeText` 按「缩进 = 深度、行尾统计组 = 数字」解析，复杂语句的夹具都在 `test/plan-normalization.test.ts`。

## 1. 从安装到执行：核心怎么用你的包

```text
dsh 把 bundle 装进 profile（cordis.patch.yml 往 profile 插一行插件）
  → dsh 加载 main（lib/driver.js），注入 dataCenterDrivers，调用 apply(ctx)
  → apply：ctx.effect(() => ctx.get('dataCenterDrivers').register(contribution))
  → DriverCatalog.register 校验 manifest（§3.6）；失败则插件加载失败，原因写在 dsh 日志
  → 连接表单出现产品（DriverCatalog.list()）—— 此时数据库库还没有被加载
  → 用户「测试连接」或第一次使用：contribution.load(productId) → ProductRuntime（每个产品只加载一次）
  → runtime.validateConnection(draft) / runtime.connect(request) → DriverSession
  → session.probe() → EffectiveCapabilities（按连接代缓存；决定界面能力开关）
  → 之后核心只会调用：execute / cancel / close 与 facets.*
```

两条贯穿始终的规则：

- **manifest 是纯数据**。`DriverCatalog.list()` 只读 manifest，所以导入插件入口不能 import 数据库库、不能开文件、不能起子进程；真正的运行时放在 `load()` 里动态 import。
- **核心一次只给你一条语句**。切分、分类、权限、策略都在核心（基于 manifest 的 `authoring`），驱动的 `execute` 不需要再切分。

## 2. 包结构

```text
packages/driver-<name>/
├─ package.json
├─ cordis.patch.yml          # dsh bundle：往 profile 插一行插件
├─ locale/zh.json, en.json   # dsh 插件列表里的标题 / 描述：{ "meta": { "title", "description" } }
├─ icon.svg                  # bundle 图标，用 currentColor 跟随主题
├─ tsconfig.json             # { "extends": "../../tsconfig.json", "include": ["src"] }
└─ src/
   ├─ index.ts               # Cordis 入口：name / inject / apply；只导出 manifest 数据
   ├─ manifest.ts            # 纯数据：DriverManifest + contribution（load 里动态 import runtime）
   ├─ runtime.ts             # ProductRuntime
   ├─ session.ts             # DriverSession + facets
   ├─ dialect.ts             # DialectRuntime：标识符引用、限定名、占位符、字面量
   ├─ values.ts              # ValueCodec + 原生类型 → LogicalType 映射
   ├─ errors.ts              # classifyError
   └─ …                      # catalog.ts / planner.ts / sql.ts 等按需
```

`package.json`（以仓库内驱动为准）：

```json
{
  "name": "@dsh-data-center/driver-<name>",
  "version": "1.0.0",
  "type": "module",
  "main": "lib/driver.js",
  "exports": {
    ".": "./lib/driver.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg",
    "./package.json": "./package.json"
  },
  "files": ["lib", "cordis.patch.yml", "locale", "icon.svg", "package.json"],
  "engines": { "dsh": ">=0.3.0-rc.3", "node": ">=24.0.0" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "dshDataCenter": { "budgetBytes": { "driver": { "hard": 4194304, "warn": 3584000 } } },
  "scripts": { "build": "node ../../scripts/build-driver.mjs <name>" },
  "dependencies": { "@dsh-data-center/driver-sdk": "1.0.0", "<数据库库>": "^x.y.z" },
  "peerDependencies": { "zod": "^4" }
}
```

- 包名必须是 `@dsh-data-center/driver-<目录名>`：仓库的 build / stage / check 脚本按 `packages/driver-*` 目录自动发现驱动，[build-driver.mjs](../../../scripts/build-driver.mjs) 会校验这个名字。
- `zod` 是 **peer**，由 DSH 运行时提供，永远不打进 bundle（构建脚本把它设为 external）。
- `dshDataCenter.budgetBytes` 必填：每个产物一行，`hard` / `warn` 为整数且 `warn ≤ hard`；`driver` 对应 `lib/driver.js`。需要额外独立进程（像 SQLite 的可杀死 runner）时，再加 `dshDataCenter.entries: { "<name>": "./src/<file>.ts" }` 和同名预算。
- `cordis.patch.yml`：

  ```yaml
  - insert:
      - id: dc-driver-<name>
        name: '@dsh-data-center/driver-<name>'
  ```

  id 要含 `dc-driver-`（仓库检查要求），name 必须是包名。

`src/index.ts` 原样照抄即可（见 [driver-sqlite/src/index.ts](../../driver-sqlite/src/index.ts)）：

```ts
import type { DriverRegistrar } from '@dsh-data-center/driver-sdk/wire'
import { contribution } from './manifest.ts'

export const name = '@dsh-data-center/driver-<name>'
export const inject = ['dataCenterDrivers']

/** 最小化的 Cordis 上下文：驱动不 import 任何 DSH 运行时包。 */
export interface DriverPackContext {
  effect<T>(callback: () => T): T
  get(name: 'dataCenterDrivers'): DriverRegistrar
}

export function apply(ctx: DriverPackContext): void {
  // register 返回的 dispose 由 dsh 在插件卸载时调用；核心随即驱逐该驱动已打开的会话
  ctx.effect(() => ctx.get('dataCenterDrivers').register(contribution))
}

export default { name, inject, apply }
```

## 3. Manifest：核心唯一读的东西

类型定义在 [`src/wire.ts`](../src/wire.ts)，注册校验在 [`validateManifest`](../src/runtime.ts)。

### 3.1 `DriverManifest`

| 字段 | 说明 |
|---|---|
| `apiVersion` | 固定 `2`；其它值注册时直接拒绝（`database/driver-api-incompatible`） |
| `id` | `^[a-z][a-z0-9-]*$`，全局唯一；重复 → `database/already-exists` |
| `version` | 字符串，显示在设置页「运行状态（诊断）」的驱动目录里 |
| `label` | `LocalizedText`：`'文本'` 或 `{ zh, en }` |
| `products` | 至少 1 个 `ProductManifest`，`id` 不可重复 |

### 3.2 `ProductManifest`

| 字段 | 说明 |
|---|---|
| `id` | 建议 `^[a-z][a-z0-9-]*$`（如 `mysql`、`oceanbase-mysql`）。它会写进连接记录，改了等于让旧连接失效 |
| `label` / `description` | 产品名与一句话说明（新建连接的产品下拉里显示） |
| `icon` | 可选，内联 SVG：单个 `<svg>` 元素、26–4096 字符，不含脚本 / 事件属性 / `foreignObject` / `iframe` / `link`。用 `productBadgeIcon('MS', '#A91D22')` 生成圆角徽标（兼容模式加 `{ ring: true }`） |
| `namespaces` | 命名空间层级。工作台**只用第一层**：库下拉、`ConnectRequest.namespace`、`catalog.namespaces()` 都指它。`key` 对应 `fields` 里某个字段（默认库 / 默认 schema）；`required: true` 表示没选库时 SQL 标签不能执行（MySQL 用，因为它的 `database` 字段可留空） |
| `fields` | 连接表单字段，见 3.3 |
| `secretSlots` | 秘密槽（密码等），见 3.3 |
| `defaultOptions` | 可选，新建连接时表单的初始 `options`（字段自带的 `default` 也会合并进来） |
| `authoring` | 方言词法事实，见 3.4 |
| `features` | 能力声明，见 3.5 与 §4 |

### 3.3 连接字段与秘密槽 `FieldSpec` / `SecretSlotSpec`

Client 只按 `FieldSpec` 渲染表单，Host 负责校验。字段值合并成 `ConnectRequest.options[key]`。

| 字段 | 说明 |
|---|---|
| `key` | `^[a-z][a-zA-Z0-9]*$`（camelCase），即 `options` 的键 |
| `label` `help` `section` `placeholder` | 文案；`help` 是字段下的一行说明 |
| `kind` | `text` · `integer` · `boolean` · `enum` · `path` · `url` · `keyValue` |
| `role` | `host` · `port` · `user` · `database` · `service` · `path`。只用于通用展示（连接摘要、`@` 提及），**不是**鉴权或路由输入 |
| `required` `default` `min` `max` `pattern` | 校验与默认值；`enum` 必须给非空 `options: [{ value, label }]` |
| `visibleWhen` | `{ field, equals }`：门控字段必须是本产品的另一个字段 |

秘密槽 `{ key, label, required, multiline? }`：`key` 正则同字段且不能和字段重名。密码经 DSH credentials 保存，连接记录只带 key；解析后的明文只出现在 `ConnectRequest.secrets[key]`。

### 3.4 `SqlAuthoringProfile`：方言词法事实

核心用这些事实切分语句、判断类别、高亮；Client 用同一份事实画「当前语句」。不需要写任何解析代码，只要把事实填对。

| 字段 | 取值 | 影响 |
|---|---|---|
| `version` | `1` | |
| `editorLanguageId` | 已知 id：`mysql` `postgresql` `sqlite` `oracle` → 用 CodeMirror 内置方言；其它 id（如 `mssql`）→ 按 profile 派生（关键字、引号、反斜杠、`$$`）。**不要借用别人的 id** |
| `identifierQuote` | `"` 或 `` ` `` | 引用标识符；SQL Server 的 `[]` 用 `"`（`QUOTED_IDENTIFIER ON`） |
| `stringQuote` | `'` | |
| `stringEscape` | `standard`（`''`）或 `backslash`（`\'`） | 切分与高亮是否把反斜杠当转义 |
| `lineComments` | 如 `['--']`、`['--', '#']` | 行注释起始符 |
| `blockComments` | `[{ start: '/*', end: '*/' }]` | 可嵌套 |
| `supportsDollarQuote` | `true` = PostgreSQL `$$…$$` | |
| `batchSeparator` | 可选，整行批分隔符（Oracle `/`） | 切分时丢弃 |
| `supportsQQuote` | Oracle `q'[…]'` | |
| `anonymousBlock` | Oracle：`BEGIN / DECLARE … END;` 是一条 | 内部 `;` 不切 |
| `routineObjectKeywords` | `CREATE` 之后哪些词开启 `BEGIN … END` 体 | 体内的 `;` 不切；写在 `$$` 里的不需要 |
| `statementCategories` | 首关键字 → 类别 | 见下 |
| `keywords` | 大写关键字 | 高亮与补全 |
| `literals` | `booleanLiteral: keywords \| integers`；`bytesLiteral: hex-string \| backslash-hex{cast} \| function{name}`；`arrayLiteral: json-text \| brace-list` | Client 生成 SQL 骨架 / 复制为 INSERT 时的字面量拼法 |

`statementCategories` 的类别与核心的处理：

| 类别 | 核心怎么对待 |
|---|---|
| `read` | 只读。AI 的 `db_read` 只收它；界面「执行计划」只对它放开。`WITH` 归 `read`，核心会再扫 CTE 体里的每个 DML 头分别判（`MERGE` 视为 `update`） |
| `insert` `update` `delete` `create` `alter` `call` | 写。AI 策略开关默认开；`create / alter / drop` 在自动提交 run 里成功后，对象目录缓存失效 |
| `drop` `grant` `maintain` | AI 策略开关默认**关**（`db_execute` 直接 `policy-denied`）。`SET` `USE` `ANALYZE` `PRAGMA` `VACUUM` 这类「可能写但不是 DML」的语句归 `maintain` |
| `transaction` | `db_execute` 拒绝事务控制；手动事务由 Host 通过 `facets.transaction` 管理 |
| `explain` | `EXPLAIN` 系列语句本身（工具栏的「执行计划」不走它，直接调 `facets.planner`） |
| `unknown` | fail-closed：AI 不执行，界面仍可手跑。**分不清的别归 `read`** |

没列出的关键字一律 `unknown`；至少要有一条。拿不准的关键字先对照 [driver-postgres/src/manifest.ts](../../driver-postgres/src/manifest.ts)。

### 3.5 能力声明 `features`

```ts
features: {
  'query.execute': { available: true },
  'query.cancel': { available: true, limits: { mode: 'protocol' } },
  'result.continue': { available: true, limits: { mode: 'cursor' } },
  // …不实现的能力直接不写（§4）
}
```

- 只能用 §4 的 13 个 id；`query.execute` 和 `query.cancel` **必须** `available: true`。
- `limits` 是能力自己的静态事实，注册时校验：`query.cancel.mode ∈ protocol | destroy-session`（可省略），`result.continue.mode ∈ cursor | offset`（**必填**）。
- `{ available: false }` 表示「明确不支持」：probe 必须回报 `unavailable`；若对应的 facet 成员存在，调用它必须抛 `unsupportedFeature(id)`。只是没实现就别声明，界面会显示「这个数据库驱动不提供…」。
- `minServerVersion` 仅是说明性字段，核心不强制；版本门禁在 `probe()` 里做（报 `unavailable` + `reason: 'version'`，界面上 `query.execute` 的 version 不可用会被标成「版本不支持」）。

### 3.6 注册时会被拒绝的情况

`DriverCatalog.register` 一次报出全部问题：`apiVersion` 不是 2；`load` 不是函数；驱动 id 重复或格式不对；没有产品 / 产品 id 重复；字段 key 重复、`enum` 没 options、`visibleWhen` 指向不存在的字段；秘密槽重复或与字段重名；声明了核心没注册的能力 id；`statementCategories` 为空；必需能力不可用；`limits` 不合法。

## 4. 能力清单（13 个 id）

| id | 实现位置 | 必需 | `limits` | 界面对应 |
|---|---|---|---|---|
| `query.execute` | `session.execute` | ✅ | | 执行语句、AI `db_read` / `db_execute` |
| `query.cancel` | `session.cancel` | ✅ | `mode`: `protocol`（发给服务器取消）/ `destroy-session`（杀连接或进程） | ■ 停止、超时 |
| `result.continue` | `facets.continuation.fetch / close` | | `mode`: `cursor` / `offset`，**必填** | 「下一页」「查看全部」、导出流式读取 |
| `transaction.managed` | `facets.transaction.begin / commit / rollback / inTransaction` | | | 工具栏手动提交 / 回滚、AI 写入的宿主事务、表编辑应用 |
| `catalog.browse` | `facets.catalog.namespaces / objects / describe` | | | 库下拉、对象浏览、表结构、补全、AI `db_inspect` |
| `catalog.ddl` | `facets.catalog.ddl` | | | 对象详情「DDL」 |
| `catalog.routines` | `facets.catalog.routines`（+ `routineSource`） | | | 「过程」列表与源码 |
| `catalog.search` | `facets.catalog.search` | | | 侧栏对象搜索 |
| `planner.estimated` | `facets.planner.explain(sql, { analyze: false })` | | | AI `db_explain` 默认 |
| `planner.analyze` | `facets.planner.explain(sql, { analyze: true })` | | | 工具栏「执行计划」（实际计划，真执行） |
| `session.list` | `facets.sessions.list` | | | 「会话」列表、`db_inspect kind=sessions` |
| `session.kill` | `facets.sessions.kill` | | | 结束其它会话 |
| `data.edit` | `facets.edit.build` | | | 表数据编辑（预览 + 应用） |

同一个 facet 服务的多个 id（`planner.*`、`catalog.*` 的子项）要一起考虑：声明了 `catalog.ddl` 就必须有 `catalog` facet 且带 `ddl` 成员。

## 5. `ProductRuntime`

[`src/runtime.ts`](../src/runtime.ts) 的 `ProductRuntime`，五个成员：

| 成员 | 做什么 |
|---|---|
| `validateConnection(draft)` | 「测试连接」和保存时调用，返回 `ConnectionIssue[]`（`{ path: 字段 key, message, code? }`），空数组 = 通过。只做静态检查（必填、范围、文件是否存在），不要在这里建长连接 |
| `connect(request)` | 建一条物理连接，返回 `DriverSession`。失败就抛（原生错误即可，会经 `classifyError`） |
| `dialect` | `quoteIdentifier(name)`、`qualify(ref)`、`placeholder(position)`（**1 起始**）、`literal(cell, column?)`（预览与 INSERT 导出用的安全字面量）、可选 `paginateRead(sql, limit, offset)`（offset 模式续取自己用，核心不调用它） |
| `valueCodec` | `decode(raw, column)`：原生值 → `CellValue`；`encode(cell, column?)`：`CellValue` → 绑定参数 |
| `classifyError(error)` | 任何原生错误 → `DriverError`，见 6.4 |

`ConnectRequest` 的字段：

| 字段 | 说明 |
|---|---|
| `connectionId` / `revision` | 连接记录 id 与版本，可用于日志关联 |
| `driverId` / `productId` | 来自 manifest |
| `options` | 连接表单的 JSON（默认值已合并），按 `fields` 的 key 读 |
| `secrets` | DSH credentials 解析后的明文，按 `secretSlots.key` 取。**不要写日志、不要放进错误信息或返回值** |
| `namespace` | 第一层命名空间的值（如 `['app']`）；空数组 = 用产品默认 |
| `access` | `'read-only'` 时能做服务端强制就做（`SET SESSION TRANSACTION READ ONLY` 并回读…），并在 `probe` 里报 `readOnlyEnforcement: 'server'` |
| `timeouts` | `connectMs` / `statementMs` 毫秒；`connect` 要在 `connectMs` 内完成或拒绝。`statementMs` 是每条语句的上限：Host 会按它计时并取消，驱动若能在服务器侧设同样的界限（MySQL `max_execution_time`、PostgreSQL `statement_timeout`、Oracle `callTimeout`）就多一层兜底，到期错误归 `timeout` |
| `signal` | 已 abort 应立即拒绝；迟到的连接要自己关掉（`raceAbort` 的 `onLate`） |

## 6. `DriverSession`：`probe / execute / cancel / close`

### 6.1 `probe(signal) → ProbeResult`

每次建连后核心调用一次（「测试连接」也走它），结果按连接代缓存成 `EffectiveCapabilities`，界面据此开关按钮。

```ts
return {
  serverVersion,                               // 字符串
  features: deriveFeatureStates(productManifest, overrides),  // 每个已声明能力都要有
  facts: { readOnlyEnforcement: 'server' | 'policy-only', stringEscapes: 'standard' | 'backslash' | 'unknown', /* 可带额外键 */ },
}
```

- 用 `deriveFeatureStates(manifest, overrides)`：它保证不漏报、顺序与声明一致；实测结果作为 `overrides` 覆盖。
- 声明可用的能力：回 `supported`（可附 `limits` / `note`）或 `unavailable` + `reason`（`version` / `privilege` / `configuration` / `probe-failed`）+ `message`（显示在禁用按钮的提示里）。**不要回 `unknown`**。
- 声明不可用（`available: false`）的能力：必须回 `unavailable`。
- 不能回报未声明的 id。
- 版本太低：把受影响的能力回 `unavailable` + `reason: 'version'`；`query.execute` 这样报时界面标「版本不支持」。

### 6.2 `execute(request) → StatementOutcome` 的契约

一次一条语句。核心会先切分、分类、过权限，再把**一条**语句交给你。

| `ExecuteRequest` | 说明 |
|---|---|
| `sql` | 一条语句的文本（不带批分隔符） |
| `params?` | `CellValue[]`，按顺序经 `valueCodec.encode` 后绑定；`placeholder(position)` 从 1 起与之一一对应 |
| `maxRows` | 最多返回这么多行。交互查询里它 = min(单结果上限, fetchSize)；流式导出里是一个很大的数 |
| `fetchSize` | 建议的取批大小 |
| `offset` | **核心恒传 0**；offset 模式续取由驱动的 `continuation` 自己记偏移 |
| `continuable` | 只有自动提交 run 的**最后一条**语句且声明了 `result.continue` 时为 `true`；此时若有更多行，应把游标交给 `continuation` facet 并回 `continuation: true` |
| `signal` | 取消 / 超时信号；必须真正打断数据库调用并在结束后让 promise 落定 |

返回的 `StatementOutcome`：

| 字段 | 规则 |
|---|---|
| `columns` | `ColumnMetadata[]`；结果列没有表元数据，`editable: false`、`nullable: true`，`ordinal` 核心不依赖其起点 |
| `rows` | `CellValue[][]`，每行宽度 = `columns.length` |
| `affectedRows?` | DML 必须给（表编辑靠 0 判断乐观并发冲突） |
| `insertId?` | 字符串 |
| `hasMore` | 服务器上还有行；为 `true` 时必须至少有 1 列 |
| `continuation` | 为 `true` 必须 `hasMore`，表示 `continuation` facet 现在持有这条语句的游标 |

几种组合的含义：`hasMore: true, continuation: true` → 结果可「下一页」；`hasMore: true, continuation: false` → 结果被标记为「被语句截断」（`statement-limit`）；续取的 `fetch` 必须能一直取到 `hasMore: false`——导出任务就是靠它流式读完整张表，**驱动不要设总行数上限**。

### 6.3 取消、超时与关闭

- `cancel(reason)`：**真正**停掉正在执行的语句，幂等。`protocol` 模式发取消命令（`KILL QUERY`、`pg_cancel_backend`…），`destroy-session` 模式直接杀连接 / 进程。核心调完会等「取消确认宽限」（默认 5 s）让语句的 promise 落定，超时就销毁会话；取消后无法确认状态干净的会话应作废（后续调用抛 `disconnect`），不要继续复用。`reason` ∈ `user` `timeout` `target-invalidated` `shutdown` `client-disconnected`。
- 信号：`execute` / `connect` / 各 facet 都带 `signal`。核心自己也有硬守卫（语句超时 + 取消宽限 + 关闭超时），驱动到时还没落定，会话会被直接销毁并报 `database/timeout`——所以**忽略 signal 的驱动最多只能拖到守卫到期**，但会把这条连接作废。
- 服务器侧语句超时：`timeouts.statementMs > 0` 时尽量用产品自己的机制设一条服务端界限，这样取消命令送不到（killer 连接拨不上、权限不够）语句也会自己结束；服务器拒绝或没有这个变量时静默放弃，别让建连失败，Host 的计时仍是兜底。到期错误要归 `timeout` 而不是 `cancelled`（PostgreSQL 的 57014 要看消息是不是「statement timeout」）。一个实测的坑：PostgreSQL 的 `statement_timeout` 在 portal 挂起期间仍在计时，续取游标打开前要置 0、关闭后恢复，否则「下一页」隔久了或导出超过时限就会报错。
- `close()`：幂等、有界。用 `closeWithGrace(close, destroy)` 先优雅关闭、超时再强杀。

### 6.4 错误分类：`DriverError`

自己抛错用 `DriverFault`（它本身就是 `DriverError`，`isDriverError` 为真）；`classifyError` 负责把数据库库的原生错误映射成同一张表。

| `kind` | 含义 | 核心的反应 |
|---|---|---|
| `auth` | 认证失败 | 普通数据错误，会话继续可用 |
| `permission` | 权限不足 | 同上 |
| `syntax` | 语法错误 | 同上 |
| `constraint` | 唯一键 / 外键 / 检查约束 | 同上 |
| `not-found` | 表 / 列 / 序列不存在 | 同上（普通数据错误） |
| `transient` | 锁等待、临时不可用 | 默认可重试 |
| `timeout` | 超时 | 默认可重试；run 失败、事务 `lost` |
| `cancelled` | 被取消 | run 标为取消 |
| `disconnect` | 连接断了 | **会话销毁**（租约作废），事务 `lost` |
| `protocol` | 返回值形状不对 / 驱动内部协议错误 | **会话销毁**。核心对驱动的每个返回值做 zod 校验，不合法也会变成这个 |
| `unsupported` | 这条路径在本目标不可用；带 `featureId` | `database/feature-unavailable` |
| `unknown` | 分不清 | 结束「遇错继续」的批次，事务 `lost`。**尽量穷尽分类，让它罕见** |

每个错误都带 `message: string`、`retryable: boolean`，可带 `driverCode`（厂商错误码）、`sqlState`、`featureId`。不可用路径统一抛 `unsupportedFeature(featureId)`。

## 7. 规范值 `CellValue` 与列元数据

所有跨边界的值都是判别联合，**不靠字符串前缀猜类型**：

| `kind` | 用在 | 备注 |
|---|---|---|
| `null` | NULL | `NULL_CELL` |
| `bool` | 布尔 | |
| `number` | 有限 double | |
| `int64` | 整数，`value` 是数字字符串 | 超出 `±2^53` 的整数**必须**用它；首批驱动把所有整数都映射成它 |
| `decimal` | 精确小数，字符串 + 可选 `scale` | 不经 double |
| `text` | 字符串 | |
| `bytes` | 二进制：`base64` + `length` | `bytesCell(uint8)` |
| `temporal` | `subtype`: `date` `time` `timestamp` `timestamptz` `interval`；`value` 字符串；可选 `precision` | |
| `json` | `JsonValue` | |
| `array` | `CellValue[]` + 可选 `elementType` | |
| `opaque` | 无法归类的原生类型：`typeName` + `display` | **只读**：不能绑定、不能渲染字面量 |

`ColumnMetadata.logicalType` ∈ `bool integer number decimal text bytes date time timestamp timestamptz interval json array unknown`，决定网格排序 / 过滤 / 编辑输入的解析方式；表列的 `nullable / editable / generated / identity` 决定能否编辑（`generated` / `identity` 列不可写）。

## 8. 各 facet 实现要点

### 8.1 `continuation`（`result.continue`）

```ts
{ fetch({ maxRows, fetchSize, signal }): Promise<{ rows, hasMore }>, close(): Promise<void> }
```

- **cursor** 模式：服务器端真游标（pg-cursor 命名 portal、oracledb cursor、`node:sqlite` 的 statement），一批批取。一个会话同时只持有一个游标；`execute` 新语句前先关掉旧的。`close` 幂等，取完自动清空。
- **offset** 模式：每次 `fetch` 用 `LIMIT n+1 OFFSET k` 重跑原语句，多出的 1 行判断 `hasMore`；会话里记 `{ sql, offset }`。没有 `ORDER BY` 时顺序不保证——界面会提示。
- 两者的共同要求：`hasMore: true` 必须带行；能取到末尾；`fetch` / `close` 都要尊重 `signal`。

### 8.2 `transaction`（`transaction.managed`）

`begin / commit / rollback(signal)` + `inTransaction()`。事务由 Host 持有（绑定到 SQL 标签或 AI 写入），Host 在一条钉住的会话上按顺序调用；语句仍通过 `execute` 执行。`inTransaction()` 要回服务器真相（`@@session.in_transaction`、`current_setting('transaction_read_only')`…）：Host 在 `begin` 之后用它确认真的进入了事务、在 `commit / rollback` 之后确认真结束了，任何一个不符都按驱动错误处理；取消、超时、断连之后状态不明的事务会被标 `lost` 而不是继续宣称可提交。

### 8.3 `catalog`（`catalog.browse` / `ddl` / `routines` / `search`）

| 方法 | 返回 | 说明 |
|---|---|---|
| `namespaces()` | `NamespaceInfo[]`（`{ name, isDefault? }`） | 第一层命名空间的值列表 |
| `objects(namespace, signal)` | `ObjectInfo[]`（`{ name, kind, schema?, comment?, rowsEstimate? }`） | `kind` ∈ `table view materialized-view procedure function other`；`rowsEstimate` 是统计估算，**不要**精确 count |
| `describe(ref)` | `ObjectDescription` | `ref.namespace` 为空时核心已补成当前目标的命名空间 |
| `ddl?(ref)` | `string` | 原始 DDL 文本 |
| `routines?(namespace)` / `routineSource?(ref)` | `RoutineInfo[]` / `RoutineSource` | 存储过程 / 函数列表与源码 |
| `search?(text, namespace \| undefined, limit)` | `ObjectInfo[]` | 名称搜索，最多 `limit` 条 |

`ObjectDescription` 的 `rowIdentity` 用 `deriveRowIdentity(indexes, columns, { rowidAliases, uniqueKeyFallback })`：主键 → 第一个完整非空唯一索引 → rowid 别名 → `none`。`rowIdentity.kind === 'none'` 的对象不能做表数据编辑；`rowIdentityCandidates` 里的唯一键需要用户显式确认才能当定位器（Host 在预览和应用前都会重核）。`describe` 的行元数据折叠（一个索引多行之类）用 `groupRows`。

### 8.4 `planner`（`planner.estimated` / `planner.analyze`）

`explain(sql, { analyze, signal }) → PlanOutcome`：

```ts
{ format: 'text' | 'json', text,                      // 原始文本永远是兜底
  summary?: { totalCost?, estimatedRows?, actualRows?, actualTimeMs?, text },   // text 是一句人话
  tree?: { nodes: PlanNode[], tables: PlanTable[] },  // 深度优先；operation 用服务器自己的术语，不要发明通用算子
  raw?: JsonValue }
```

- `analyze: false` 是估计计划（`EXPLAIN`、`EXPLAIN FORMAT=JSON`、`EXPLAIN PLAN` + `DISPLAY`），不执行语句，AI 默认用它。
- `analyze: true` 是**实际计划**，会真执行：MySQL `EXPLAIN ANALYZE`（树形文本，按缩进与行尾统计组解析），PostgreSQL `EXPLAIN (ANALYZE, FORMAT JSON)`；核心只放行判定为只读的语句，AI 路径还要审批。Oracle 没有对应语句，驱动把语句包成 `FETCH FIRST 1000 ROWS ONLY` 真跑一遍，再用 `GATHER_PLAN_STATISTICS` + `DBMS_XPLAN.DISPLAY_CURSOR` 读回——踩过的坑：会话级 `STATISTICS_LEVEL = ALL` 会复用不采集统计的旧子游标；被客户端截断的游标不发布运行时统计。细节见 [driver-oracle/src/planner.ts](../../driver-oracle/src/planner.ts)。
- 树的归一化用 `planNormalizer(maxNodes = 60, maxTables = 30)`（`numberish` 取数），服务器特有的遍历留在驱动里。看不懂的格式就不给 `tree`，只留 `text`。
- 权限 / 版本导致某模式不可用：`probe` 回 `unavailable` + `reason: 'privilege' | 'version'`，按钮会禁用并显示原因。

### 8.5 `sessions`（`session.list` / `session.kill`）

`list()` → `ServerSession[]`（`{ id, user?, host?, namespace?, command?, state?, elapsedSeconds?, statement?, self? }`）。**工作台自己的会话标 `self: true`**，核心拒绝结束它。`kill(id, signal)` 真正结束会话；没权限抛 `permission`。

### 8.6 `edit`（`data.edit`）

只负责**生成**参数化 DML，不执行：

```ts
build(request: EditBuildRequest): Promise<EditPlan>
```

用 `buildSimpleEdit(request, hooks)`，hooks 就是方言的 `quoteIdentifier / qualify / placeholder / literal`，可选 `keyComparison`（如 MySQL 的 `CAST(? AS JSON)`）和 `comparable`（乐观比对里哪些列能 `=`，Oracle 要排除 LOB）。SDK 的构造器保证了安全规则：key 必须恰好是 `rowIdentity` 的列、写入列必须存在且可写、NULL key 渲染成 `IS NULL`。返回的 `statements[].sql + params` 由 Host 在**同一个事务**里逐条通过 `execute` 执行；`preview` / `summary` 给用户看。配套要求：DML 的 `affectedRows` 要报**匹配行**而不是改动行（MySQL 驱动设 `CLIENT_FOUND_ROWS`），否则命中乐观 WHERE 但写入相同值的 UPDATE 会被 Host 当成 `database/edit-conflict` 回滚。

## 9. SDK 自带、不用重写的工具

| 子路径 | 工具 |
|---|---|
| `runtime` | `DriverFault` `unsupportedFeature(id)` `cancelledFault` `timeoutFault` `isDriverError` `asDriverError`；`raceAbort(work, signal, { onAbort, timeoutMs, onLate })` `settleWithin` `closeWithGrace`；`quoteIdentifier` `leadingKeyword` `leadingStatement` `skipLeadingTrivia` `transactionEffect`；`planNormalizer` `numberish`；`deriveFeatureStates` `declaredFeatureState`；`deriveRowIdentity` `uniqueKeyCandidates` `isCompleteNotNullIndex` `groupRows`；`buildSimpleEdit`；`parseVersion` `compareVersions`；`cellToPlainJson` `bytesFromBase64Cell`；`validateManifest` |
| `wire` | 全部类型的 zod schema、`driverId()` / `productId()` 等 id 构造、`productBadgeIcon()`、`localized()` |
| `cells` | `NULL_CELL` `bytesCell` `bytesToBase64` `base64ToBytes` `displayValue` `parseEditText`（浏览器安全，驱动也可用） |
| `sql` | `splitSqlBoundaries(sql, profile)` `tokenizeSql` `scanComment` `scanQuoted` `scanDollar` `scanQQuote` —— 测试和驱动内部判断边界时用，核心切分用的就是它 |
| `contract` | `runContractSuite` 与 `checkOutcome` 等逐项校验器（§10） |

DriverPack 只能 import：`node:*`、包内相对路径、`@dsh-data-center/driver-sdk` 的 `wire` `cells` `runtime` `contract` `sql` 五个子路径。**不能** import 核心（`dsh-data-center`）、其它驱动、任何 `@deepseek-ai/dsh-*` Host / Client 实现——仓库的架构检查 R3 强制。

## 10. 测试

每个驱动都接 SDK 的合约套件，它把「manifest 声明了什么、probe 说了什么、session 真暴露了什么」三方对齐，并对每个返回值做 zod 校验：

```ts
import { runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import { validateManifest } from '@dsh-data-center/driver-sdk/runtime'
import { contribution, manifest } from '../../packages/driver-<name>/src/index.ts'

assert.deepEqual(validateManifest(manifest, new Set(Object.keys(manifest.products[0]!.features))), [])

const report = await runContractSuite(contribution, {
  connect: async (product) => makeSessionWithFakeClient(product.id),   // 返回一条已连接的 DriverSession
  samples: {                                                           // 没给样本的能力只检查「存在」
    execute: { sql: 'SELECT 1' },
    namespace: ['app'],
    ddl: { namespace: ['app'], name: 't' }, routineSource: { namespace: ['app'], name: 'f', kind: 'function' },
    search: { text: 't' }, explain: 'SELECT * FROM t',
    edit: {
      table: { namespace: ['app'], name: 't' }, columns: [...], rowIdentity: { columns: ['id'], kind: 'primary-key' },
      operation: { kind: 'update', key: { id: { kind: 'int64', value: '7' } }, values: { name: { kind: 'text', value: 'x' } } },
    },
  },
})
```

套件会检查：manifest 合法且每个能力 id 已注册（`knownFeatureIds` 缺省 = 各 manifest 声明的 id 并集；仓库内测试建议传 `createFeatureRegistry().ids()`）；probe 形状合法、不报未声明 id、不漏报已声明 id；声明可用的能力必须有对应 facet 成员且 probe 不为 `unknown`；声明不可用的能力若有成员，调用必须抛 `unsupported + featureId`；`query.execute`（需样本）、`transaction.managed`、`catalog.browse / routines / search`、`planner.estimated` 等路径会被真的调一次并校验返回值（`planner.analyze`、`session.kill`、`result.continue` 只检查存在）。全部问题汇总成一个 `ContractViolationError` 抛出。

其它建议：

- 单元测试用假客户端打桩数据库库（见 `test/drivers/*-session.test.ts`），别依赖真库。
- 真库矩阵放 `test/integration/driver-matrix.integration.test.ts`，按环境变量门控（`DC_<X>_URL`），未设置时显式 skip 并写明变量名——默认 `npm test` 不依赖任何真实数据库。
- 仓库内把测试放在 `test/drivers/<name>.test.ts`，`npm test` 的 glob 会自动跑到。
- `test/third-party-driver.test.ts` 证明了一个核心从未听说的驱动只经 `DriverCatalog.register` 就能工作；仓库外的驱动可以照它写一个自己的冒烟测试。

## 11. 构建、安装、验证

### 仓库内（`packages/driver-<name>/`）

```sh
npm install
npm run build        # SDK → 所有驱动（自动发现 packages/driver-*）→ 核心
npm run typecheck
npm test
npm run check        # 架构规则（含驱动 import 白名单 R3）+ manifest / 体积预算
npm run verify       # 以上全部
npm run stage        # 产出 stage/dsh-data-center-driver-<name>
dsh plugin --profile desktop add /absolute/path/to/stage/dsh-data-center-driver-<name>
# 重启 dsh
```

- 构建（[build-driver.mjs](../../../scripts/build-driver.mjs)）：esbuild 打成单文件 ESM `lib/driver.js`，`platform: node`、`target: node22`、`zod` external；顶部带 `createRequire` 垫片，所以依赖里调用 `require()` 的 CJS / 原生模块也能用。
- `npm run stage` 产出的是链接（junction）：之后再 stage，产物原地更新，但**驱动改动要重启 dsh**。
- 验证点：设置 → 数据库工作台 → 运行状态（诊断）能看到驱动与版本；新建连接的产品下拉出现新产品；注册失败时插件加载失败，manifest 问题清单在 dsh 日志里。
- 顺手更新 [README](../../../README.md) 的「支持的数据库」表和 [支持矩阵](../../../docs/数据库管理插件-支持矩阵-v2.md)。

### 仓库外（第三方 DriverPack）

- SDK 没有发布到 npm：在仓库里 `npm run build` 后 `cd packages/driver-sdk && npm pack`，在你的项目里安装该 tgz（或 `"file:` 路径"），再装 `zod@^4`。
- `package.json` 用 §2 的骨架（包名可以是你自己的 scope，如 `@acme/dsh-driver-mssql`；`@dsh-data-center/driver-<name>` 只是本仓库构建脚本的约定），**`dsh.bundle.patch` + `cordis.patch.yml` 必须有**，否则 dsh 不知道往 profile 插什么。
- 自己用 esbuild 打包，参数照 §11 的构建说明。
- 测试时 `runContractSuite` 的 `knownFeatureIds` 要显式传 13 个 id（缺省只含你 manifest 声明的）。
- `apiVersion` 必须与已安装核心一致（当前 2），`engines.dsh` 写清最低版本。
- 再强调一次：DriverPack 是进程内可信代码，和 Host 同权限。

## 12. 接入检查清单

- [ ] `package.json`：名字 / `main` / `exports` / `files` / `engines` / `dsh.bundle.patch` / `dshDataCenter.budgetBytes` / `dependencies`（SDK + 数据库库）/ `peerDependencies.zod`
- [ ] `cordis.patch.yml` 含 `dc-driver-<name>` 行；`locale/zh.json` `en.json` 有 `meta`；`icon.svg`
- [ ] `src/index.ts` 只做注册；`src/manifest.ts` 纯数据；`load()` 动态 import 运行时
- [ ] manifest：id 格式、产品 id、`namespaces[0].key` 对应字段、`fields` / `secretSlots` 无重复 key、enum 有 options
- [ ] `authoring`：`editorLanguageId` 自己的 id；引号 / 转义 / 注释 / `$$` / 块 / 例程体；`statementCategories` 把可能写的语句归对（PRAGMA、`SELECT … INTO`、`COPY` 不是 `read`）；至少一条；`keywords` 大写
- [ ] `features`：`query.execute` / `query.cancel` 可用；`result.continue` 带 `limits.mode`；没实现的不写
- [ ] `connect`：尊重 `signal` 与 `connectMs`，迟到连接自己关，秘密不进日志
- [ ] `execute`：一次一条；`maxRows` 生效；行宽一致；`affectedRows`；`hasMore` / `continuation` 组合正确；信号能真打断
- [ ] `cancel`：真能停、幂等；取消后状态不明的会话作废
- [ ] `probe`：`deriveFeatureStates` 覆盖每个声明能力；版本 / 权限门禁回 `unavailable` + `reason`
- [ ] `classifyError`：穷尽分类；`disconnect` / `protocol` 只给真的会话级故障
- [ ] `CellValue`：整数 → `int64`、精确小数 → `decimal`、二进制 → `bytes`、不认识的 → `opaque`（只读）
- [ ] 各 facet：游标能取到末尾；`inTransaction` 回服务器真相；`rowIdentity` 用 `deriveRowIdentity`；计划树用 `planNormalizer`；`self: true`；编辑用 `buildSimpleEdit`
- [ ] `runContractSuite` 通过；真库用例按环境变量门控
- [ ] `npm run verify` 全绿；`stage` → `dsh plugin add` → 重启后手测连接 / 查询 / 取消 / 对象浏览

## 13. 常见坑

1. **`load()` 里建连接 / 模块顶层 import 数据库库**：包一被 dsh 加载就会执行，拖慢启动还可能报错。永远动态 import。
2. **借用别人的 `editorLanguageId`**（如给 SQL Server 填 `mysql`）：高亮、补全、关键字全是错的，而且违反核心的「产品词只在自己的包里」规则。
3. **把可能写的语句归 `read`**：`PRAGMA`、`SELECT … INTO`、`COPY`、带副作用函数的 `SELECT` 会被 AI 的 `db_read` 和「执行计划」当只读放行。归 `maintain` 或 `unknown`。
4. **probe 漏报 / 多报**：漏报声明能力、多报未声明 id、声明可用却回 `unknown`，合约套件都会报。
5. **`hasMore: true` 却不能续取**：`continuation: false` 时结果被标成「被语句截断」，用户以为数据只有这么多。只有真能 `fetch` 到末尾才报 `continuation: true`。
6. **忽略 `signal`**：核心的硬守卫到期会销毁会话并报超时；取消宽限（默认 5 s）内没落定也一样。驱动必须把信号接到数据库库的取消接口上。
7. **取消后继续复用会话**：取消无法确认时（比如 `KILL` 没回执）要作废会话（后续抛 `disconnect`），否则下一条语句可能跑在上一条还没清干净的连接上。
8. **`unknown` 泛滥**：一个 `unknown` 错误会结束整个「遇错继续」批次，并让事务 `lost`。厂商错误码表要尽量全。
9. **返回值形状不对**：行宽不等、`continuation` 无 `hasMore`、未知的 `kind`——核心 zod 校验失败会变成 `protocol`，会话被销毁。
10. **在驱动里 import 核心或 DSH Host 包**：仓库检查 R3 直接失败；仓库外也跑不起来，因为核心不向驱动暴露任何东西，只暴露 `dataCenterDrivers`。
11. **`placeholder` 从 0 起算**：SDK 的编辑构造器按 1 起始传位置。
12. **把秘密放进错误信息**：连接失败的原生错误里常带连接串，`classifyError` 生成 `message` 前先清洗。
13. **`ordinal` 从 1 还是 0**：核心不依赖，首批驱动两种都有；保持与 `columns` 顺序一致即可。
14. **忘记 `budgetBytes`**：`npm run check` 会报；体积超 hard 上限也会报。
15. **对象不存在报成 `unknown`**：`unknown` 会让 Host 结束「遇错继续」批次、把事务标 `lost`；表 / 列 / 对象不存在一律用 `not-found`（首批驱动的目录路径已统一，`DC_OBJECT_NOT_FOUND` 这类码放在 `driverCode`）。
16. **只给无参数的 SELECT 加行数上限**：MySQL 只包 `SELECT / VALUES / TABLE` 无参数读、PostgreSQL 只给这三类开 portal，带参数的 SELECT、`WITH … SELECT`、`SHOW` 会原样执行——首批驱动自己把这写进了「已知限制」。新驱动尽量让 `maxRows` 覆盖所有只读语句，否则大结果整份传回、只能靠 Host 的结果仓裁剪。
