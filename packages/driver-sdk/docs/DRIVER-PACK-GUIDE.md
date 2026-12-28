# DriverPack 接入指南

> 给 dsh-data-center 接入一个新数据库（SQL Server、ClickHouse、达梦、……）要做什么、按什么顺序做、哪些地方容易踩坑。
> 接口以 `@dsh-data-center/driver-sdk`（apiVersion **3**）导出的类型为准；本文的源码链接都指向仓库里的实现，可以对照着写。
> 最小可编译示例：[`examples/minimal-driver.ts`](../examples/minimal-driver.ts)（根 `npm run typecheck` 覆盖，所以它始终对已发布的 SDK 声明有效）。

## 0. 一分钟理解

| 概念 | 是什么 |
|---|---|
| **DriverPack** | 一个 npm 包 = 一个 Cordis 插件 = 一份 `DriverManifest`。一个包可以声明多个产品；供应商差异大时应独立成包，例如 OceanBase 使用自己的 `driver-oceanbase` |
| **Product** | 一种可连接的数据库。连接字段、命名空间层级、方言词法、能力清单都声明在这一层 |
| `DriverContribution` | 插件向核心注册的东西：`manifest` + `load(productId)` |
| `ProductRuntime` | 产品级无状态对象：连接校验、（可选）认证交换、`connect`、值编解码、错误分类。**方言不在这一层** |
| `DriverSession` | 一条物理连接：`probe / execute / cancel / close` + 会话级 `dialect` + 显式的 `facets` |

核心（dsh-data-center）**不认识任何数据库产品**。它只做三件事：按 manifest 渲染连接表单和对象浏览器；按 `SqlAuthoringProfile` 切分 / 分类 SQL 并做权限与策略判定；按 `features` 声明决定界面上哪些按钮可用。所有真正访问数据库的代码都在你的包里。

DriverPack 是**进程内可信代码**，不是沙箱：它和 Host 跑在同一个 Node 进程，有同样的文件 / 网络 / 内存权限。只安装你信任的驱动。

### 参考实现

五个原生驱动各有一份实现说明（包内 `README.md`，均已按 v3 改写），写新驱动时按能力对照；JDBC 驱动另见 [JDBC 桥内部](../../../docs/drivers/jdbc-bridge.md)：

| 驱动 | 产品 | 续取 | 取消 | 执行计划 | 说明 |
|---|---|---|---|---|---|
| driver-mysql | MySQL | `offset`：`LIMIT n+1 OFFSET k` 重查；`CALL` 多结果集经 `next()` 从内存给出 | `protocol`：第二条连接核对 `PROCESSLIST.INFO` 后 `KILL QUERY` | `EXPLAIN FORMAT=JSON` / `EXPLAIN ANALYZE` | [实现说明](../../driver-mysql/README.md) |
| driver-oceanbase | OceanBase MySQL | 同 MySQL；OBServer / ODP 共用共享内核 | 同 MySQL；ODP 能力由探针确认 | 同 MySQL；计划实测门禁 | [实现说明](../../driver-oceanbase/README.md) |
| driver-postgres | PostgreSQL ≥ 12 | `cursor`：命名 portal（pg-cursor），不提供 `nextResultSet` | `protocol`：第二条连接 md5 比对后 `pg_cancel_backend` | `EXPLAIN (FORMAT JSON)` / `EXPLAIN (ANALYZE, FORMAT JSON)` | [实现说明](../../driver-postgres/README.md) |
| driver-oracle | Oracle ≥ 12c | `cursor`：`resultSet` 游标 | `protocol`：忙连接自身 `break()` | `EXPLAIN PLAN` + `DBMS_XPLAN` / `FETCH FIRST 1000` 包装真跑 | [实现说明](../../driver-oracle/README.md) |
| driver-sqlite | SQLite | `cursor`：runner 子进程里暂停的迭代器 | `destroy-session`：杀 runner 子进程 | 不提供 | [实现说明](../../driver-sqlite/README.md) |

每包还有两张合约样本表 `test/drivers/<name>-samples.ts`（错误样本 → 期望 kind；词法样本 → 切分结果），新驱动照抄结构（§10）。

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
  → 之后核心只会调用：execute / cancel / close、session.dialect.* 与 facets.*
```

三条贯穿始终的规则：

- **manifest 是纯数据**。`DriverCatalog.list()` 只读 manifest，所以导入插件入口不能 import 数据库库、不能开文件、不能起子进程；真正的运行时放在 `load()` 里动态 import。
- **核心一次只给你一条语句**。切分、分类、权限、策略都在核心（基于 manifest 的 `authoring`），驱动的 `execute` 不需要再切分。
- **一条语句至少一个结果**。`execute` 返回 `StatementOutcome { results: ResultSet[] }`（`results` 至少 1 个）：读语句给 `rows`，DML / DDL 给 `status`，`CALL` 给多个（§6.2）。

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
   ├─ session.ts             # DriverSession + facets + 会话级 dialect
   ├─ dialect.ts             # DialectRuntime：标识符引用、限定名、占位符、字面量、paginateRead
   ├─ values.ts              # ValueCodec + 原生类型 → LogicalType 映射
   ├─ errors.ts              # classifyError + 产品码表
   ├─ …                      # catalog.ts / planner.ts / admin.ts / edit.ts 等按需
   └─ runner.ts              # 可选：sidecar 子进程（数据库库只能跑在独立进程时）
```

`package.json`（以仓库内 driver-sqlite 为准）：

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
  "engines": { "dsh": ">=0.4.0-rc.1", "node": ">=24.0.0" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } },
  "dshDataCenter": { "budgetBytes": { "driver": { "hard": 4194304, "warn": 3584000 } } },
  "scripts": { "build": "node ../../scripts/build-driver.mjs <name>" },
  "dependencies": { "@dsh-data-center/driver-sdk": "1.0.0", "<数据库库>": "^x.y.z" },
  "peerDependencies": { "zod": "^4" }
}
```

- 包名必须是 `@dsh-data-center/driver-<目录名>`：仓库的 build / stage / check 脚本按 `packages/driver-*` 目录自动发现驱动，[build-driver.mjs](../../../scripts/build-driver.mjs) 会校验这个名字。
- `zod` 是 **peer**，由 DSH 运行时提供，永远不打进 bundle（构建脚本把它设为 external）。
- `dshDataCenter.budgetBytes` 必填：每个产物一行，`hard` / `warn` 为整数且 `warn ≤ hard`；`driver` 对应 `lib/driver.js`。需要独立进程（像 SQLite 的可杀死 runner）时，再加 `dshDataCenter.entries: { "<name>": "./src/<file>.ts" }` 和同名预算。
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

类型定义在 [`src/wire.ts`](../src/wire.ts)；SDK 侧校验在 [`validateManifest`](../src/runtime.ts)，核心注册表再跑一轮 `FeatureRegistry.validateDeclaration`（`packages/data-center/src/host/features/*`）。

### 3.1 `DriverManifest`

| 字段 | 说明 |
|---|---|
| `apiVersion` | 固定 `3`；其它值注册时直接拒绝（zod `z.literal(3)`，`validateManifest` 另报 `Unsupported driver API version …`） |
| `id` | `^[a-z][a-z0-9-]*$`，全局唯一；重复 → `database/already-exists` |
| `version` | 字符串，显示在工作台「诊断」设置弹框的驱动目录里 |
| `label` | `LocalizedText`：`'文本'` 或 `{ zh, en }` |
| `products` | 至少 1 个 `ProductManifest`，`id` 不可重复 |

### 3.2 `ProductManifest`

| 字段 | 说明 |
|---|---|
| `id` | 建议 `^[a-z][a-z0-9-]*$`（如 `mysql`、`oceanbase-mysql`）。它会写进连接记录，改了等于让旧连接失效 |
| `label` / `description` | 产品名与一句话说明（新建连接的产品下拉里显示） |
| `icon` | 可选，内联 SVG：单个 `<svg>` 元素、26–4096 字符，不含脚本 / 事件属性 / `foreignObject` / `iframe` / `link`。用 `productBadgeIcon('MS', '#A91D22')` 生成圆角徽标（兼容模式加 `{ ring: true }`） |
| `namespaces` | 命名空间层级。工作台**只用第一层**：库下拉、`ConnectRequest.namespace`、`catalog.namespaces()` 都指它。`key` 对应 `fields` 里某个字段（默认库 / 默认 schema），**同名字段的 `role` 必须是 `database` 或 `service`**；`required: true` 表示没选库时 SQL 标签不能执行（MySQL 用，因为它的 `database` 字段可留空） |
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
| `role` | `host` · `port` · `user` · `database` · `service` · `path` · `charset` · `timezone` · `sessionVariables`。只用于通用展示（连接摘要、`@` 提及），**不是**鉴权或路由输入 |
| `sensitive` | `true` 时值显示为掩码（client key、token）；**不能**替代秘密槽 |
| `required` `default` `min` `max` `pattern` | 校验与默认值；`enum` 必须给非空 `options: [{ value, label }]` |
| `visibleWhen` | `{ field, equals }` / `{ field, notEquals }` / `{ field, in: [...] }`：门控字段必须是本产品的另一个字段；`equals` / `notEquals` 比较单值，`in` 匹配数组中的任一项。隐藏字段不渲染，也不参与表单与 Host 的必填校验 |

秘密槽 `{ key, label, required, multiline? }`：`key` 正则同字段且不能和字段重名。密码经 DSH credentials 保存，连接记录只带 key；解析后的明文只出现在 `ConnectRequest.secrets[key]`。

TLS 语义统一按 libpq：`disabled` 明文；`prefer` 请求 TLS、握手失败回退明文一次；`require` **只加密不校验证书**；`verify-ca` 校验证书链不校验主机名；`verify-full` 校验证书链与主机名。MySQL 五档都提供，PostgreSQL 提供 `disabled / prefer / require / verify-full`。CA / 证书 / 私钥用 `kind: 'path'` 字段（非敏感）。

### 3.4 `SqlAuthoringProfile`：方言词法事实

`version: 2` 是 apiVersion 3 的 profile 形状。静态 profile 是编辑器默认与能力声明；核心用它切分语句、判断类别与风险，Client 用同一份事实画「当前语句」、生成 SQL 骨架。与当前会话有关的转义/引号规则（如 MySQL `sql_mode`、PostgreSQL `standard_conforming_strings`）必须由驱动从服务器读取，再用 `withSqlLexicalOverrides(profile, { stringEscape?, extraStringQuotes?, lineCommentWhitespaceMarkers? })` 派生**有效 profile** 后交给 split/分类/门禁；不能拿静态 profile 当会话安全结论。

| 字段 | 必填 | 取值 | 影响 |
|---|---|---|---|
| `version` | ✅ | `2` | |
| `editorLanguageId` | ✅ | 自己的 id：`mysql` `postgresql` `sqlite` `oracle` 用 CodeMirror 内置方言；其它 id（如 `mssql`）按 profile 派生 | **不要借用别人的 id** |
| `identifierQuote` | ✅ | `"` · `` ` `` · `[` | 引用标识符；`[name]]x]` 以 `]]` 转义 |
| `stringQuote` | ✅ | `'` | |
| `extraStringQuotes` | ✅ | 额外的字符串引号（MySQL `["\"]`），无则 `[]` | |
| `stringEscape` | ✅ | `standard`（`''`）或 `backslash`（`\'`） | 切分与高亮是否把反斜杠当转义 |
| `escapeStringPrefixes` | ✅ | 反斜杠转义字符串的前缀（PostgreSQL `["E"]`），无则 `[]` | 前缀按 ASCII 大小写不敏感并检查词边界；`E'…'`/`e'…'` 体内的 `;` 不切 |
| `lineComments` | ✅ | 如 `['--']`、`['--', '#']` | 行注释起始符 |
| `lineCommentRequiresWhitespace` | ✅ | MySQL `true`：`--` 后必须是空白，`5--3` 才是减法 | |
| `lineCommentWhitespaceMarkers` | | 例：MySQL 用 `['--']` 覆盖上面的总开关 | marker 级空白要求：`--` 后的 `5--3`/`--;` 不是注释，而 `#` 后无需空白即可吞到行尾。列出的 marker 必须出现在 `lineComments` |
| `blockComments` | ✅ | `[{ start: '/*', end: '*/', nested }]` | `nested` 按产品 |
| `executableComments` | ✅ | MySQL `['/*!']`：服务器会执行其内容的注释；无则 `[]` | 剥掉标记/可选版本号后，body 进入主 token、首关键字、结构/风险 skeleton；独立 `/*! DDL */` 是语句，内部真正分号切出的片段会自动补回可执行注释边界 |
| `supportsDollarQuote` | ✅ | `true` = PostgreSQL `$$…$$` / `$tag$…$tag$` | |
| `batchTerminator` | ✅ | 独占一行的终止符（Oracle `/`、SQL Server `GO`，可带重复次数 `GO 5`），无则 `''` | 结束前一条语句，自身不属于任何语句 |
| `supportsQQuote` | | Oracle `q'[…]'`：体内可含引号与分号 | |
| `anonymousBlock` | | Oracle：`BEGIN / DECLARE … END;` 是一条 | 内部 `;` 不切 |
| `routineObjectKeywords` | | `CREATE` 之后哪些词开启 `BEGIN … END` 体 | 体内的 `;` 不切；写在 `$$` 里的不需要 |
| `blockOpeners` | ✅ | 以 `END <词>` 或 `END` 闭合的块：`BEGIN CASE LOOP IF REPEAT`（MySQL 另加 `WHILE`） | `IF` / `REPEAT` 只在语句开头才算块（`IF(a,b,c)` 是函数） |
| `statementCategories` | ✅ | 首关键字 → 类别，至少一条 | 见下 |
| `lockingReadPatterns` | ✅ | 正则（`i`），对语句骨架匹配：读语句会加锁（`FOR\s+(NO\s+KEY\s+)?UPDATE`） | 命中的 `read` 风险提升为 `write` |
| `writingReadPatterns` | ✅ | 读语句会写（`INTO\s+(OUTFILE\|DUMPFILE)`、`INTO\s+TEMP`） | 同上 |
| `implicitCommitKeywords` | ✅ | 会隐式提交事务的首关键字（MySQL / Oracle 的 DDL） | 核心判定 `endsTransaction` |
| `keywords` | ✅ | 大写关键字 | 高亮与补全 |
| `literals` | ✅ | `SqlLiteralProfile`，见下 | Client 生成 SQL 骨架 / 复制为 INSERT 的字面量拼法 |

`literals`：`booleanLiteral: keywords | integers`；`bytesLiteral: hex-string | backslash-hex{cast?} | function{name}`；`arrayLiteral: json-text | brace-list`；`timestampLiteral` / `timestamptzLiteral: bare | typed | { function }`；`intervalLiteral: 'unit-text' | 'iso-8601'`（PG 文本 `interval '1 day 02:03:04'` / ISO `INTERVAL 'P1DT2H3M4S'`，须与 `CellValue.temporal` 的 interval 文本一致）；`jsonLiteral: text | { function }`。

`statementCategories` 的类别（`STATEMENT_CATEGORIES`）与核心的处理（`host/application/query-rules.ts`）：

| 类别 | 风险 | 核心怎么对待 |
|---|---|---|
| `read` | read | 只读。AI 的 `db_read` 只收它；界面「执行计划」只对它放开。`WITH` 归 `read`，核心再扫 CTE 体里每个 DML 头分别判（`MERGE` 视为 `update`）；命中 `lockingReadPatterns` / `writingReadPatterns` 的 `read` 提升为 `write` |
| `read-lock` | write | 以加锁为目的的语句（可直接把 `SELECT … FOR UPDATE` 归它）。AI 策略**没有**对应开关：永远不放行 |
| `insert` `update` `delete` `create` `alter` | write | AI 策略开关默认开；`create / alter / drop` 在自动提交 run 里成功后，对象目录缓存失效 |
| `drop` `grant` | danger | AI 策略开关默认**关**（`db_execute` 直接 `policy-denied`） |
| `call` `maintain` `transaction` | maintain | `db_execute` 拒绝事务控制；手动事务由 Host 通过 `facets.transaction` 管理。`SET` `USE` `ANALYZE` `PRAGMA` `VACUUM` 这类「可能写但不是 DML」的语句归 `maintain` |
| `explain` | read | 只有纯 `EXPLAIN` 是读；带 `ANALYZE / ANALYSE` 的会真执行，风险 `write`。工具栏的「执行计划」不走它，直接调 `facets.planner` |
| `unknown` | unknown | fail-closed：AI 不执行，界面仍可手跑。**分不清的别归 `read`** |

没列出的关键字一律 `unknown`。拿不准的关键字先对照 [driver-postgres/src/manifest.ts](../../driver-postgres/src/manifest.ts)。

### 3.5 能力声明 `features`

```ts
features: {
  'query.execute': { available: true },                                                     // 必需
  'query.cancel': { available: true, limits: { mode: 'protocol' } },                        // 必需
  'transaction.managed': { available: true, limits: { isolations: ['read-committed'], savepoints: false, readOnlyBegin: false } }, // 必需
  'result.continue': { available: true, limits: { mode: 'cursor' } },
  // …不实现的能力直接不写（§4）
}
```

- **必需能力**（`REQUIRED_FEATURE_IDS`）：`query.execute` / `query.cancel` / `transaction.managed`，每个产品都必须声明且 `available: true`。
- **`limits` 不写 = 无限制**。写了就必须匹配 `FEATURE_LIMITS_SCHEMAS[featureId]`（zod），否则 `validateManifest` 报 `products.N.features.<id>.limits`。没有 schema 条目的能力（`catalog.ddl` / `catalog.search` / `session.list`）的 limits 不受校验，也别声明。
- 两处核心注册表比 SDK 更严（`FeatureRegistry.validateDeclaration`）：`result.continue` **必须**写 `limits.mode ∈ cursor | offset`；`query.cancel` 写了 limits 时 `mode ∈ protocol | destroy-session`（SDK schema 还接受 `interrupt`，核心注册表不接受——不要用）。
- `{ available: false }` 表示「明确不支持」：probe 必须回报 `unavailable`；若对应的 facet 成员存在，调用它必须抛 `unsupportedFeature(id)`。只是没实现就别声明，界面会显示「这个数据库驱动不提供…」。
- `minServerVersion` 仅是说明性字段，核心不强制；版本门禁在 `probe()` 里做（报 `unavailable` + `reason: 'version'`，界面上 `query.execute` 的 version 不可用会被标成「版本不支持」）。

`FEATURE_LIMITS_SCHEMAS` 逐项：

| 能力 | `limits` 形状 | 含义 |
|---|---|---|
| `query.execute` | `{ paramModes?: ('in' \| 'out' \| 'inout')[] }` | 支持的参数模式；不写 = 只有 `in`，核心不会传 `paramModes` |
| `query.cancel` | `{ mode: 'protocol' \| 'destroy-session' \| 'interrupt' }` | 取消方式（见上的限制） |
| `result.continue` | `{ mode: 'cursor' \| 'offset'; nextResultSet?: boolean }` | 续取方式；`nextResultSet: true` ⇒ 必须实现 `continuation.next()` |
| `transaction.managed` | `{ isolations: IsolationLevel[]; savepoints: boolean; readOnlyBegin: boolean }` | 支持的隔离级别（`read-uncommitted` `read-committed` `repeatable-read` `serializable` `snapshot`）、保存点、只读 begin。**不写 = 三者全不支持**（Host 读成 `isolations: []`、`savepoints: false`、`readOnlyBegin: false`） |
| `session.kill` | `{ modes: ('cancel' \| 'terminate')[] }`（至少 1 个） | `cancel` 停语句、`terminate` 结束会话 |
| `catalog.browse` | `{ namespaces?: boolean }` | 是否有命名空间层级 |
| `catalog.routines` | `{ kinds?: RoutineKind[] }` | 列出哪些例程种类（`procedure` `function` `package` `package-body`） |
| `data.edit` | `{ batchInsert?: boolean; rowidAliases?: string[] }` | 是否实现 `buildBatch`；可作为行定位器的隐式 rowid 名 |
| `planner.estimated` / `planner.analyze` | `{ params?: boolean }` | EXPLAIN 是否接受绑定参数 |

### 3.6 注册时会被拒绝的情况

`validateManifest` 一次报出全部问题：`apiVersion` 不是 3；zod 形状不对（`authoring` 缺字段、`literals` 枚举非法、`icon` 不合规……）；驱动 id 格式不对；没有产品 / 产品 id 重复；字段 key 重复、`enum` 没 options、`visibleWhen` 指向不存在的字段；秘密槽重复、与字段重名；命名空间层级 key 重复、与秘密槽重名、与层级同名的字段 `role` 不是 `database / service`；声明了核心没注册的能力 id；必需能力缺失或不可用；`limits` 不匹配 schema；`statementCategories` 为空；`lockingReadPatterns` / `writingReadPatterns` 不是合法正则。

核心注册表再补一轮 `validateDeclaration`（§3.5 的两处例外）；`DriverCatalog.register` 另查 `load` 不是函数、驱动 id 重复（`database/already-exists`）。

## 4. 能力清单（13 个 id）

| id | 实现位置（`FEATURE_PATHS`） | 必需 | `limits` | 合约套件 | 界面对应 |
|---|---|---|---|---|---|
| `query.execute` | `session.execute` | ✅ | `paramModes?` | 有 `execute` 样本则真跑 | 执行语句、AI `db_read` / `db_execute` |
| `query.cancel` | `session.cancel` | ✅ | `mode` | 只查存在 | ■ 停止、超时 |
| `result.continue` | `facets.continuation.fetch / next? / close` | | `mode`（必填）、`nextResultSet?` | `longRead` 样本：2 行一页取到 `hasMore: false` | 「下一页」「查看全部」、导出流式读取 |
| `transaction.managed` | `facets.transaction.begin / commit / rollback / status / savepoint? / rollbackTo?` | ✅ | `isolations` `savepoints` `readOnlyBegin` | 总是跑：begin → status →（`failingStatement`）→ commit → status | 工具栏手动提交 / 回滚、AI 写入的宿主事务、表编辑应用 |
| `catalog.browse` | `facets.catalog.namespaces / objects / describe` | | `namespaces?` | 总是跑 namespaces + objects；`describe` 有样本则跑 | 库下拉、对象浏览、表结构、补全、AI `db_inspect` |
| `catalog.ddl` | `facets.catalog.ddl` | | | 有 `ddl`（或 `describe`）样本则跑 | 对象详情「DDL」 |
| `catalog.routines` | `facets.catalog.routines`（+ `routineSource`） | | `kinds?` | 总是跑 routines；`routineSource` 有样本则跑 | 「过程」列表与源码 |
| `catalog.search` | `facets.catalog.search` | | | 总是跑 | 侧栏对象搜索 |
| `planner.estimated` | `facets.planner.explain(sql, { analyze: false })` | | `params?` | 总是跑 | AI `db_explain` 默认 |
| `planner.analyze` | `facets.planner.explain(sql, { analyze: true })` | | `params?` | 只查存在（真执行） | 工具栏「执行计划」（实际计划） |
| `session.list` | `facets.sessions.list` | | | 总是跑 | 「会话」列表、`db_inspect kind=sessions` |
| `session.kill` | `facets.sessions.kill(id, { mode })` | | `modes` | 只查存在 | 结束其它会话 |
| `data.edit` | `facets.edit.build`（+ `buildBatch?`） | | `batchInsert?` `rowidAliases?` | `edit` 样本：`build`；有 `buildBatch` 时再查占位符数 | 表数据编辑（预览 + 应用） |

同一个 facet 服务的多个 id 要一起考虑：声明了 `catalog.ddl` 就必须有 `catalog` facet 且带 `ddl` 成员；只声明 `planner.estimated` 时 facet 的 `explain` 只需支持 `analyze: false`。

## 5. `ProductRuntime`

[`src/runtime.ts`](../src/runtime.ts)：

| 成员 | 做什么 |
|---|---|
| `validateConnection(draft)` | **async**。「测试连接」和保存时调用，返回 `Promise<ConnectionIssue[]>`（`{ path: 字段 key, message, code? }`），空数组 = 通过。`draft` 是 `ConnectionDraft { driverId, productId, options, secrets?, readOnly }`。只做静态检查（必填、范围、文件是否存在），不要在这里建长连接 |
| `authenticate?(draft, signal)` | OAuth / IAM 令牌交换：返回 `{ secrets, expiresAt? }`，核心像秘密槽一样保存后交给 `connect`。不需要就不写 |
| `connect(request)` | 建一条物理连接，返回 `DriverSession`（必须带 `dialect`）。失败就抛（原生错误即可，会经 `classifyError`） |
| `valueCodec` | `decode(raw, column)`：原生值 → `CellValue`；`encode(cell, column?)`：`CellValue` → 绑定参数。不得从文本前缀猜类型 |
| `classifyError(error)` | 任何原生错误 → 纯对象 `DriverError`，见 6.4 |

`ConnectRequest` 的字段：

| 字段 | 说明 |
|---|---|
| `connectionId` / `revision` | 连接记录 id 与版本，可用于日志关联 |
| `driverId` / `productId` | 来自 manifest |
| `options` | 连接表单的 JSON（默认值已合并），按 `fields` 的 key 读 |
| `secrets` | DSH credentials 解析后的明文（含 `authenticate` 的产出），按 `secretSlots.key` 取。**不要写日志、不要放进错误信息或返回值** |
| `namespace` | 第一层命名空间的值（如 `['app']`）；空数组 = 用产品默认 |
| `access` | `'read-only'` 时能做服务端强制就做（`SET SESSION TRANSACTION READ ONLY` 并回读…），并在 `probe` 里报 `readOnlyEnforcement: 'server'` |
| `timeouts` | `connectMs` / `statementMs` 毫秒；`connect` 要在 `connectMs` 内完成或拒绝。`statementMs` 是每条语句的缺省上限：Host 会按它计时并取消，驱动若能在服务器侧设同样的界限（MySQL `max_execution_time`、PostgreSQL `statement_timeout`、Oracle `callTimeout`）就多一层兜底，到期错误归 `timeout` |
| `signal` | 已 abort 应立即拒绝；迟到的连接要自己关掉（`raceAbort` 的 `onLate`） |

## 6. `DriverSession`：`probe / execute / cancel / close`

### 6.1 `probe(signal) → ProbeResult`

每次建连后核心调用一次（「测试连接」也走它），结果与 manifest 合并成 `EffectiveCapabilities`（probe 的 `supported` 若没带 `limits`，核心回填 manifest 声明的 limits），界面据此开关按钮。

```ts
return {
  serverVersion,                               // 字符串
  features: deriveFeatureStates(productManifest, overrides),  // 每个已声明能力都要有；实测结果作为 overrides
  facts: { readOnlyEnforcement: 'server' | 'policy-only', stringEscapes: 'standard' | 'backslash' | 'unknown', /* 可带额外键 */ },
}
```

- 用 `deriveFeatureStates(manifest, overrides, { baseline?, note? })`：保证不漏报、顺序与声明一致、未测量的能力绝不 `unknown`。`overrides[id]` 是实测结果（优先级最高），`baseline(id, declared)` 是回退。
- 声明可用的能力：回 `supported`（可附 `limits` / `note`）或 `unavailable` + `reason`（`unsupported` / `version` / `privilege` / `configuration` / `probe-failed`）+ `message`（显示在禁用按钮的提示里）。**不要回 `unknown`**。
- 声明不可用（`available: false`）的能力：必须回 `unavailable`。
- 不能回报未声明的 id。
- 版本太低：把受影响的能力回 `unavailable` + `reason: 'version'`。

### 6.2 `execute(request) → StatementOutcome` 的契约

一次一条语句。核心会先切分、分类、过权限，再把**一条**语句交给你。

| `ExecuteRequest` | 说明 |
|---|---|
| `sql` | 一条语句的文本（不带批分隔符） |
| `params?` | `CellValue[]`，按顺序经 `valueCodec.encode` 后绑定；`dialect.placeholder(position)` 从 **1** 起与之一一对应 |
| `paramModes?` | 与 `params` 等长（`in` / `out` / `inout`），缺省全 `in`。只有声明了 `query.execute` limits `paramModes` 的产品才会收到；`out / inout` 的值经 `outParams` 返回 |
| `maxRows` | 每个 `rows` 结果首批最多这么多行（不是总量上限：续取不受它限制） |
| `fetchSize` | 建议的取批大小 |
| `offset` | **核心恒传 0**；offset 模式续取由驱动的 `continuation` 自己记偏移 |
| `continuable` | 只有自动提交 run 的**最后一条**语句且 `result.continue` 可用时为 `true`；此时若有更多行，应把游标留在 `continuation` facet 上 |
| `timeoutMs?` | 本条语句的界限（JDBC `setQueryTimeout` 语义）；缺省用会话的 `statementMs`。驱动若能在服务器侧设同样的界限就设，到期归 `timeout` |
| `maxCellBytes?` | 单个 LOB 的字节上限。Host 从结果预算 `maxMb` 推导：预算的 1/8，夹在 64 KiB–16 MiB 之间；没设预算就不传。超过的 `text / bytes` 标 `truncated: true`，LOB 可给 `opaque { reason: 'lob-truncated', fullLength }`。缺省 = 不截断 |
| `maxBytes?` | 单页结果的规范行字节预算。驱动逐行解码 / 编码，下一行会越界就留给续取；首行不可分割，即使单行超预算也必须返回并由 Host 标截断 |
| `signal` | 取消 / 超时信号；必须真正打断数据库调用并在结束后让 promise 落定 |

返回的 `StatementOutcome`：

```ts
{ results: ResultSet[] /* 至少 1 个 */, outParams?: Record<string, CellValue> }
```

| `ResultSet` | 字段 | 规则 |
|---|---|---|
| `kind: 'rows'` | `columns` `rows` `hasMore` `commandTag` `warnings` | 每行宽度 = `columns.length`；`hasMore: true` 必须有列。`hasMore` 是**服务端数据事实**：还有调用方没拿到的行（驱动向前看了一行，或知道游标没取尽）——不管请求是否 `continuable` |
| `kind: 'status'` | `commandTag` `affectedRows` `changedRows?` `insertId?` `warnings` | `affectedRows` **必填**（schema 强制）：匹配行数（MySQL 需 `CLIENT_FOUND_ROWS`），表编辑的乐观并发靠 0 判断冲突；`changedRows` 另给；`insertId` 字符串 |

规则：

- **一条语句至少一个结果**。有结果列的读给 `rows`；DML / DDL 给 `status`；`CALL` / 匿名块的每个结果集首批随 `results[]` 一起给（末尾的 OK 包作为 `status`），排队中 / 动态发现的后续结果集经 `continuation.next()`。
- **`hasMore` 是唯一的续取开关**，没有 `continuation: boolean`。只有 `continuable: true` 的请求才在 facet 上留游标；非 continuable 的读取截到 `maxRows` 仍报 `hasMore: true`，核心把它标成「被语句截断」（`statement-limit`）。
- `outParams`：`CALL` / 匿名块的 OUT / INOUT 参数，按位置命名（`p1`、`p2`…）或驱动知道的名字；值是 `CellValue`。
- `warnings`：每个结果自带（PG NOTICE、MySQL `SHOW WARNINGS`、PL/SQL 编译警告）；`Diagnostic { level: 'info' | 'notice' | 'warning', code?, sqlState?, message }`。失败语句的诊断丢弃；语句之间到达的留给下一条用户语句。
- `commandTag`：PostgreSQL 原样（`SELECT 3`、`INSERT 0 3`、`ROLLBACK`），其它产品由驱动合成（`SELECT`、`INSERT`）。
- 结果列没有表元数据时：`editable: false`、`nullable: true`；能追溯来源的列给 `source`（§7）。
- `continuation.fetch()` 必须能一直取到 `hasMore: false`——导出任务就是靠它流式读完整张表，**驱动不要设总行数上限**。

### 6.3 取消、超时与关闭

- `cancel(reason)`：**真正**停掉正在执行的语句，幂等。`protocol` 模式发取消命令（`KILL QUERY`、`pg_cancel_backend`、`break()`），`destroy-session` 模式直接杀连接 / 进程。核心调完会等「取消确认宽限」让语句的 promise 落定，超时就销毁会话；取消后无法确认状态干净的会话应作废（后续调用抛 `disconnect`），不要继续复用。`reason` ∈ `user` `timeout` `target-invalidated` `shutdown` `client-disconnected`。
- 信号：`execute` / `connect` / 各 facet 都带 `signal`。核心自己也有硬守卫（语句超时 + 取消宽限 + 关闭超时），驱动到时还没落定，会话会被直接销毁并报 `database/timeout`——所以**忽略 signal 的驱动最多只能拖到守卫到期**，但会把这条连接作废。
- 服务器侧语句超时：`statementMs` / `timeoutMs > 0` 时尽量用产品自己的机制设一条服务端界限，这样取消命令送不到（killer 连接拨不上、权限不够）语句也会自己结束；服务器拒绝或没有这个变量时静默放弃，别让建连失败，Host 的计时仍是兜底。到期错误要归 `timeout` 而不是 `cancelled`（PostgreSQL 的 57014 要看消息是不是「statement timeout」）。PostgreSQL 的 `statement_timeout` 在 portal 挂起期间仍在计时：续取游标打开前要置 0、关闭后恢复。
- `close()`：幂等、有界。用 `closeWithGrace(close, destroy)` 先优雅关闭、超时再强杀。
- 可选成员：`ping(signal)`（无语句往返的存活检查，否则一条平凡查询）、`reset(signal)`（回滚、关游标、清临时状态，会话仍可用）、`setNamespace(namespace, signal)`（不重连切换默认命名空间）、`reauth(secrets, signal)`（令牌过期后重新认证）。

### 6.4 错误分类：`DriverError`

自己抛错用 `DriverFault`（它本身就是 `DriverError`，`isDriverError` 为真）；`classifyError` 把数据库库的原生错误映射成同一张表并返回**纯对象**。

```ts
{ kind, message, retryable, driverCode?, sqlState?, featureId?,
  details?: { constraint?, table?, column?, hint?, position? } }
```

13 个 `kind`（`DRIVER_ERROR_KINDS`）的判定规则与核心的反应：

| `kind` | 判定 | 核心的反应 |
|---|---|---|
| `auth` | 认证失败：SQLSTATE `28*`、MySQL 1045、ORA-01017 | 普通数据错误，会话继续可用 |
| `permission` | 权限不足：`42501`、`25001` / `25006`（只读事务里写）、MySQL 1142 系、ORA-01031 | `database/permission-denied`，会话继续可用 |
| `syntax` | 语法 / 名称解析错：`42*`（下文的 not-found 码除外）、MySQL 1064、ORA-00900–00999 | 普通数据错误 |
| `constraint` | 唯一键 / 外键 / 检查 / NOT NULL：`23*`、MySQL 1062 / 1452 / 1048、ORA-00001 系 | 普通数据错误；`details` 带 `constraint / table / column` |
| `data` | **值 / 转换错误，语句级失败、会话完好**：`22*`、`P0001`、`25*`（含 PG aborted 事务 `25P02`）、ORA-01722 / 01476 / 018xx | 普通数据错误 |
| `not-found` | 表 / 列 / 序列 / 例程 / 会话不存在：`02*`、`42P01` / `42P02` / `42704` / `42883`、MySQL 1146 / 1054 / 1094、ORA-00942 | `database/not-found`，普通数据错误 |
| `transient` | 锁等待、死锁、临时不可用：`40*`、`53*`–`55*`、`57P03`、MySQL 1213 / 1205、ORA-00060 | 默认可重试 |
| `timeout` | 超时：`57014` 且消息含 timeout、MySQL 3024、`NJS-123`、`ETIMEDOUT` | 默认可重试；run 失败、事务 `lost`（`database/timeout`） |
| `cancelled` | 被取消：`57014`（用户取消）、MySQL 1317、ORA-01013、`AbortError` | run 标为取消（`database/cancelled`） |
| `disconnect` | 连接断了：`08*`、`57P01` / `57P02`、`ECONNRESET` 系、MySQL 2013 / 1053、ORA-12100–12599 / 3113 / 3114 | **会话销毁**（租约作废），事务 `lost` |
| `protocol` | 返回值形状不对 / 驱动内部协议错误 | **会话销毁**。核心对驱动的每个返回值做校验（`driver-output.ts`），不合法也会变成这个 |
| `unsupported` | 这条路径在本目标不可用；带 `featureId`（`unsupportedFeature(id)`） | `database/unsupported` / `feature-unavailable` |
| `unknown` | **只留给不带任何服务端码的客户端库 / Node 自身错误** | 结束「遇错继续」的批次，事务 `lost`。带服务端码的错误**不得**归它 |

- 只有 `disconnect` 和 `protocol` 让 Host 销毁会话（`session-runtime.ts` 的 `classifyError`）；`cancelled` / `timeout` / `unknown` 也会结束「遇错继续」的批次，但会话保留。
- `retryable` 缺省 `retryableByKind(kind)`：只有 `transient` / `timeout` 为 true；`disconnect` 永不自动重试。
- `classifyBySqlState(sqlState, overrides?, fallback = 'unknown')`：公共 SQLSTATE 规则——`overrides`（按产品的精确码）> 内置精确表 > 类前缀（`08`→disconnect、`0A`→unsupported、`22`→data、`23`→constraint、`28`→auth、`40`→transient、`42`→syntax、`42501`→permission、`42P01` 等→not-found、`57014`→cancelled、`XX`→unknown）。各包只写覆盖表（MySQL 用它给 `42S02 / 42S22 / 3D000` 兜底）。
- `hasServerCode(error)`：原生错误带 `code / errno / errcode / sqlState / sql_state / errorNum / number` 之一即为真；合约套件用它拒绝「带码却 unknown」。
- `DriverErrorDetails`：`constraint`（违反的约束 / 索引名）、`table`、`column`、`hint`（PG `hint` 原文）、`position`（语句里 **1 起始**的字符位置：PG `position`、ORA 偏移 + 1）。
- 生成 `message` 前清掉可能带秘密的连接串。

## 7. 规范值 `CellValue` 与列元数据

所有跨边界的值都是判别联合，**不靠字符串前缀猜类型**（`cellValueSchema`）：

| `kind` | 字段 | 规则 |
|---|---|---|
| `null` | | `NULL_CELL` |
| `bool` | `value: boolean` | |
| `number` | `value`（有限 double） | 非有限值必须用 `float-special`（`numberCell()` 自动分流） |
| `float-special` | `value: 'NaN' \| 'Infinity' \| '-Infinity'` | 不能变成 `null`；排序 `-Infinity < 有限 < Infinity < NaN` |
| `int64` | `value` 数字字符串（`/^-?\d+$/`） | 超出 `±2^53` 的整数**必须**用它；首批驱动把所有整数都映射成它 |
| `decimal` | `value` 字符串 + 可选 `scale ≥ 0` | 精确小数不经 double；接受 `.5`、`1.`、`-0`、指数 |
| `text` | `value`；`truncated?: true` | 驱动按 `maxCellBytes` 截断时置 `truncated`（按 UTF-8 字节，不切多字节字符） |
| `bytes` | `base64` + `length`（解码后字节数）；`truncated?: true` | `bytesCell(uint8)`；`length` 必须与 base64 载荷一致（合约套件核对） |
| `temporal` | `subtype: date / time / timestamp / timestamptz / interval`；`value` 字符串；`precision? 0–9` | `value` 用 ISO 8601（`YYYY-MM-DD HH:MM:SS[.ffffff]`，`timestamptz` 末尾 `±HH:MM`，拿不到原时区才用 `Z`）；`interval` 用 PG 文本（`1 day 02:03:04`）或 ISO 8601 持续时间（`P1DT2H3M4S`），与 `literals.intervalLiteral` 一致 |
| `json` | `raw: string` | **服务器原文**：驱动绝不能 `JSON.parse` 再序列化（大整数 `12345678901234567890` 会被舍入）；Client 用 `parseJsonCell` 懒解析，复制 / 导出用 `raw` |
| `array` | `value: CellValue[]`；`elementType?` | 元素按元素类型解码 |
| `opaque` | `typeName` `display`；`reason?: 'unsupported-type' \| 'lob-truncated'`；`fullLength?` | **只读**：不能绑定、不能渲染字面量、不进乐观比对 WHERE；`lob-truncated` 带 `fullLength` |

`ColumnMetadata`：

| 字段 | 来源 / 含义 |
|---|---|
| `name` `ordinal` `nativeType` `logicalType` | 必填；`logicalType ∈ bool integer number decimal text bytes date time timestamp timestamptz interval json array unknown`，决定网格排序 / 过滤 / 编辑输入的解析方式 |
| `label?` | 别名与 `name` 不同时的显示标签 |
| `nullable` `editable` `generated` `identity` | 必填；`generated` / `identity` 列不可写（编辑构造器拒绝） |
| `precision?` `scale?` `length?` `unsigned?` | 按服务器声明：`DECIMAL(p,s)` / `NUMBER(p,s)` / typmod → `precision` / `scale`；`VARCHAR(n)` / `CHAR(n)` → `length`；`TIMESTAMP(n)` / `DATETIME(n)` 的小数位 → `precision`；有 `UNSIGNED` 的产品给 `unsigned`。拿不到就省略，不要凑数 |
| `defaultValue?` | 表列 DEFAULT 表达式原文（表列才有；identity / 生成列不给） |
| `comment?` | 列注释 |
| `source?` | 结果列来自哪张表哪列 `{ namespace?, table?, column? }`（JDBC `getTableName / getColumnName`、PG `tableID / columnID`、MySQL `orgTable`）；表达式列省略；分页包装后仍应指向真实表 |

`RowIdentity` 四种 `kind`：`primary-key`（主键）、`unique-key`（第一个完整非空唯一索引——只在 `uniqueKeyFallback` 允许时作为建议，Host 变更前仍要用户确认）、`rowid`（隐式行定位器别名：Oracle `ROWID`、SQLite `rowid / _rowid_ / oid`；`columns` 里放该别名，表列里没有时补一条合成的只读列）、`none`（不能做表数据编辑）。`rowIdentityCandidates` 列出所有可被用户选作定位器的完整非空唯一索引。用 `deriveRowIdentity(indexes, columns, { rowidAliases, uniqueKeyFallback })` 推导。

## 8. 各 facet 实现要点

### 8.1 `continuation`（`result.continue`）

```ts
{ fetch(request: ContinueRequest): Promise<RowsChunk>, next?(): Promise<ResultSet | undefined>, close(): Promise<void> }
```

- `ContinueRequest { maxRows, fetchSize, maxCellBytes?, maxBytes?, timeoutMs?, signal }`；`RowsChunk { rows, hasMore, warnings }`——`warnings` **必填**（无消息写 `[]`），`hasMore: true` 必须带行（合约套件与 Host 都拒绝空批次 + `hasMore`）。`timeoutMs` 只能收紧该语句已有截止时间，不能把已过期的请求重新计时。
- **游标归属**：只有 `execute({ continuable: true })` 且 `hasMore: true` 时才把游标留在 facet 上；非 continuable 的截断结果报 `hasMore: true` 但不留游标（核心标 `statement-limit`）。没有活动游标时 `fetch` 抛 `unsupported`（如 `DC_NO_ACTIVE_CURSOR`），不要假装空结果。
- **cursor** 模式：服务器端真游标（pg-cursor 命名 portal、oracledb `resultSet`、runner 里暂停的迭代器），一批批取；首次多取 1 行作 `hasMore` 的前瞻。一个会话同时只持有一个游标；新 `execute` / 事务语句先关旧的。`close` 幂等，取完自动清空。
- **offset** 模式：必须提供 `dialect.paginateRead(sql, limit, offset)`（合约套件检查）；每次 `fetch` 重跑 `LIMIT n+1 OFFSET k`，多出的 1 行判断 `hasMore`；会话里记 `{ sql, columns, offset }`；重跑结果的列变了要报 `protocol`。没有 `ORDER BY` 时顺序不保证——界面按 `limits.mode = offset` 提示。
- **`next()`**（声明 `nextResultSet: true` 才实现）：结束当前结果集、前进到下一个还有剩余行的结果集并给出它的下一页；没有则 `undefined`。首批已随 `results[]` 发出，所以 `next()` 给的是该集合第二批起；当前集合的剩余行被放弃。
- `next?(signal?: AbortSignal)` / `close(signal?: AbortSignal)` 的 signal 是可选的向后兼容入口；新实现必须接收并在等待/关闭期间响应它，`fetch` 照旧必传。调用方应把 lease/caller/deadline 合并后的信号传入（Host 接入需同步改 `session-operations` 与 `result-sources` 的调用点）。`fetch` 能取到末尾；分页期间到达的诊断归正在读的那一页（`RowsChunk.warnings`）。

### 8.2 `transaction`（`transaction.managed`）

```ts
{ begin(signal, options?: { isolation?, readOnly?, immediate? }), commit(signal): Promise<{ commandTag: 'COMMIT' | 'ROLLBACK' }>,
  rollback(signal), status(): Promise<TransactionStatus>, savepoint?(name, signal), rollbackTo?(name, signal) }
```

- 事务由 Host 持有（绑定到 SQL 标签或 AI 写入），在一条钉住的会话上按顺序调用；语句仍通过 `execute` 执行。
- **`status()` 每条语句之后都反映服务器实况**：返回值是判别联合 `{ state: 'none' } | { state: 'open', aborted, isolation?, readOnly? } | { state: 'ended', disposition, reason? }`，`disposition` 为 `committed | implicit-commit | rolled-back | error-rollback | unknown`。只有两类提交结束态可让 Host 记成功；回滚类进入回滚终态；`unknown` 立即销毁会话并把事务标 `lost`。能用协议状态就用（PG ReadyForQuery `I / T / E`、MySQL `SERVER_STATUS_IN_TRANS`、SQLite `isTransaction` + runner outcome、Oracle `transactionInProgress`），否则驱动只能用 `transactionEffect` 辅助跟踪并在无法证明时报 `unknown`，绝不能从两个布尔值猜提交。
- **`commit()` 返回服务器标签**：aborted 事务的 COMMIT 服务器回 `ROLLBACK` 标签——这不是错误，如实返回 `{ commandTag: 'ROLLBACK' }`（Host 不做目录失效、按回滚记账）；标签既不是 `COMMIT` 也不是 `ROLLBACK`、或驱动无法确认结果 → 抛 `disconnect`。
- Host 在 `begin` 后用 `status()` 确认真的进入事务、在 `commit / rollback` 后确认真结束了；任何一个不符都按驱动错误处理。取消、超时、断连之后状态不明的事务会被标 `lost` 而不是继续宣称可提交。
- `begin` 选项：`isolation` 必须在 `limits.isolations` 内、`readOnly` 需要 `limits.readOnlyBegin`（Host 已先拦；驱动再拦一次抛 `unsupported` + `featureId`，不发 SQL）；`immediate` = SQLite `BEGIN IMMEDIATE`，其它产品忽略。
- 保存点：`savepoint(name)` / `rollbackTo(name)`，名字规则 `^[A-Za-z_][A-Za-z0-9_]{0,63}$`（Host 与驱动都校验，非法 → `unsupported`）；`ROLLBACK TO` 会清掉 aborted 状态。契约里没有 `RELEASE`。

### 8.3 `catalog`（`catalog.browse` / `ddl` / `routines` / `search`）

| 方法 | 返回 | 说明 |
|---|---|---|
| `namespaces(signal)` | `NamespaceInfo[]`（`{ path: string[], isDefault? }`） | 可切换的命名空间路径；两层产品两级都给 |
| `objects(namespace, { kinds? }, signal)` | `ObjectInfo[]`（`{ name, kind, schema?, comment?, rowsEstimate?, details? }`） | `kinds` 过滤：不要求的种类不花往返。`kind ∈ OBJECT_KINDS`：`table view materialized-view foreign-table sequence trigger type synonym procedure function package package-body other`。`rowsEstimate` 是统计估算，**不要**精确 count |
| `describe(ref, signal)` | `ObjectDescription` | `ref.namespace` 为空时核心已补成当前目标的命名空间。找不到 → `not-found`（不是 `unknown`） |
| `ddl?(ref, signal)` | `string` | 原始 DDL 文本；对 sequence / trigger / type / synonym 同样适用 |
| `routines?(namespace, { kinds? }, signal)` | `RoutineInfo[]`（`{ namespace, name, kind, signature?, hasBody? }`） | `signature` 是参数类型列表（`(integer, text)`）以区分重载；`hasBody` 对 package |
| `routineSource?(ref, signal)` | `RoutineSource { ref, source }` | `ref.name` 可写 `name(signature)` 选重载；返回的 `ref` 是实际匹配到的；零个或多个匹配 → `not-found`，message 列出候选 |
| `search?(text, namespace \| undefined, limit, { kinds? }, signal)` | `ObjectInfo[]` | 名称搜索，最多 `limit` 条；`limit = 0` 直接空 |

`ObjectDescription`：`columns`（带 `defaultValue / comment / precision / scale / length / unsigned`）、`indexes`（`IndexColumn { name, position, direction?: asc | desc | none }`、`partial`、`method`）、`foreignKeys`（`onDelete / onUpdate` 服务器原词，默认 `NO ACTION` 省略）、`rowIdentity` + `rowIdentityCandidates?`、`checkConstraints`（表级 CHECK；列级属于列定义）、`triggers`（`{ name, timing, event }`，服务器原词）、`partition?`（`{ strategy, key? }`）、`comment?`。

`ObjectInfo.details` 的约定（各包按产品填；以下是首批驱动的键名）：序列 `{ dataType, start, increment, min, max, cache, cycle, ownedBy }`（PG）/ `{ minValue, maxValue, incrementBy, cycle, … }`（Oracle / MySQL）；触发器 `{ table, timing, event }`（另可带 `enabled / status / function`）；同义词 `{ target: { schema, name, dbLink? } }`（链尾）；类型 `{ type: enum | domain | composite | range, base?, labels?, hasBody? }`；分区表 `{ partition: { strategy, key } }`；子分区 / 继承表 `{ isInherited: true, parent }`；外部表 `{ server, options }`。`describe` 对同义词先解析到基表（≤ 5 层，跨 DB 链接 → `unsupported`），`ref` 指向基表。

`rowIdentity` 用 `deriveRowIdentity`；`rowIdentity.kind === 'none'` 的对象不能做表数据编辑。目录行的折叠（一个索引多行之类）用 `groupRows`。目录查询的名字全部绑定参数，只拼引号标识符。

### 8.4 `planner`（`planner.estimated` / `planner.analyze`）

`explain(sql, { analyze, params?, verbose?, buffers?, costs?, timeoutMs?, signal }) → PlanOutcome`：

```ts
{ format: 'text' | 'json', text,                      // 原始文本永远是兜底
  summary?: { totalCost?, estimatedRows?, actualRows?, actualTimeMs?, text },   // text 是一句人话
  tree?: { nodes: PlanNode[], tables: PlanTable[] },  // 深度优先；operation 用服务器自己的术语，不要发明通用算子
  raw?: JsonValue }
```

- `analyze: false` 是估计计划（`EXPLAIN`、`EXPLAIN FORMAT=JSON`、`EXPLAIN PLAN` + `DISPLAY`），不执行语句，AI 默认用它。`params` 给了而不能带绑定 EXPLAIN 的驱动抛 `unsupported`。
- `analyze: true` 是**实际计划**，会真执行：MySQL `EXPLAIN ANALYZE`（树形文本，按缩进与行尾统计组解析）、PostgreSQL `EXPLAIN (ANALYZE, FORMAT JSON)`；核心只放行判定为只读的语句（锁读由 `read-lock` / `lockingReadPatterns` 门禁拒绝），AI 路径还要审批。Oracle 把语句包成 `FETCH FIRST 1000 ROWS ONLY` 真跑一遍，再用 `GATHER_PLAN_STATISTICS` + `DBMS_XPLAN.DISPLAY_CURSOR` 读回。
- 树的归一化用 `planNormalizer(maxNodes = 60, maxTables = 30)`（`numberish` 取数），服务器特有的遍历留在驱动里。看不懂的格式就不给 `tree`，只留 `text`。
- 权限 / 版本导致某模式不可用：`probe` 回 `unavailable` + `reason: 'privilege' | 'version'`，按钮会禁用并显示原因。

### 8.5 `sessions`（`session.list` / `session.kill`）

```ts
{ list(signal): Promise<ServerSession[]>, kill(id: string | number, { mode: 'cancel' | 'terminate' }, signal): Promise<void> }
```

- `ServerSession { id, user?, host?, namespace?, command?, state?, elapsedSeconds?, statement?, self?, waitEvent?, blockedBy? }`。**工作台自己的会话标 `self: true`**，`kill` 拒绝结束它（`permission`）。
- `waitEvent`：会话在等什么（PG `wait_event_type:wait_event`、MySQL `PROCESSLIST.STATE`、Oracle `WAIT_CLASS:EVENT`）；空闲给 `null`。`blockedBy`：持有它在等的锁的会话 id（PG `pg_blocking_pids`、MySQL `performance_schema.data_lock_waits`、Oracle `BLOCKING_SESSION`）；产品解析不了就省略，不报错。
- `kill`：`cancel` 只停正在跑的语句（`KILL QUERY` / `pg_cancel_backend`），`terminate` 结束会话（`KILL` / `pg_terminate_backend` / `ALTER SYSTEM KILL SESSION`）。`limits.modes` 之外的模式 → `unsupported`（Host 也先拦）；id 不存在 → `not-found`；没权限 → `permission`。

### 8.6 `edit`（`data.edit`）

只负责**生成**参数化 DML，不执行：

```ts
build(request: EditBuildRequest): Promise<EditPlan>
buildBatch?(requests: readonly EditBuildRequest[]): Promise<EditPlan>   // 多行 VALUES 一条 INSERT；声明 limits.batchInsert 时提供
```

- `build` 用 `buildSimpleEdit(request, hooks)`，hooks 就是会话方言的 `quoteIdentifier / qualify / placeholder / literal`，可选 `keyComparison`（如 MySQL 的 `CAST(? AS JSON)`）、`comparable`（乐观比对里哪些列能 `=`：Oracle 排除 LOB）、`summarize`。
- `buildBatch` 用 `buildBatchInsert(requests, hooks)`：所有请求必须是同一张表的 insert、写同一组列且至少一列；占位符数 = 列数 × 行数。`checkBuildBatch`/`checkBatchPlan` 用三倍样本同时核对 SQL 占位符出现次数、`$1…$N`/`:1…:N` 编号顺序、params 数量与行主序/表列序。
- SDK 的构造器保证了安全规则：key 必须恰好是 `rowIdentity` 的列、写入列必须存在且可写、NULL key 渲染成 `IS NULL`、`expected` 里的 `opaque` 不进比对。
- **`literal()` 返回 `string | undefined`**：渲染不了的值（`opaque`、截断的 LOB、产品拼不出的 IEEE 特殊值）返回 `undefined`，预览回退占位符、导出器跳过该列或写 NULL 并计数——不要抛错。
- 返回的 `statements[].sql + params` 由 Host 在**同一个事务**里逐条通过 `execute` 执行；`preview / summary` 给用户看。配套要求：DML 的 `affectedRows` 报**匹配行**（MySQL 设 `CLIENT_FOUND_ROWS`），否则命中乐观 WHERE 但写入相同值的 UPDATE 会被 Host 当成 `database/edit-conflict` 回滚。

## 9. SDK 自带、不用重写的工具

| 子路径 | 工具 |
|---|---|
| `wire` | 全部类型的 zod schema（`cellValueSchema` `resultSetSchema` `statementOutcomeSchema` `probeResultSchema` `objectDescriptionSchema` …）、`scan(schema, value)`、`FEATURE_LIMITS_SCHEMAS` `REQUIRED_FEATURE_IDS` `STATEMENT_CATEGORIES` `OBJECT_KINDS`、`driverId()` / `productId()` 等 id 构造、`productBadgeIcon()`、`localized()`、`columnsOf()` |
| `runtime` | 错误：`DriverFault` `isDriverError` `isDriverErrorKind` `asDriverError` `retryableByKind` `classifyBySqlState` `hasServerCode` `unsupportedFeature` `cancelledFault` `timeoutFault`；promise：`raceAbort` `settleWithin` `closeWithGrace`；SQL 文本：`quoteIdentifier` `skipLeadingTrivia` `skipCommentAt` `leadingKeyword` `leadingStatement` `sameStatement` `transactionEffect` `implicitCommitFromProfile`；计划：`planNormalizer` `numberish`；能力：`declaredFeatureState` `deriveFeatureStates`；行身份：`deriveRowIdentity` `uniqueKeyCandidates` `isCompleteNotNullIndex` `groupRows`；编辑：`buildSimpleEdit` `buildBatchInsert`；版本：`parseVersion` `compareVersions`；值：`cellToPlainJson` `bytesFromBase64Cell` `numberCell` `isTruncatedCell` `temporalInstant` `parseJsonCell`；sidecar：`SidecarClient` `SidecarReplyError` `serveSidecar`；`validateManifest` `FeatureRegistry` |
| `cells` | 浏览器安全、驱动也可用：`NULL_CELL` `bytesCell` `bytesToBase64` `base64ToBytes` `displayValue` `parseEditText` `parseJsonCell` `compareCells` `compareDecimals` `isDecimalText` `cellToPlainJson` `encodedBytes` `rowBytes` `literalOrUndefined`（递归拒绝 opaque/truncated/非有限 number，并把 renderer 的 undefined/异常归一为 undefined） |
| `sql` | 产品中立的扫描器与切分器：`splitSqlBoundaries` `tokenizeSql` `expandExecutableComments` `scanComment` `scanQuoted` `scanDollar` `scanQQuote` `scanLexicalRun` `scanExecutableComment` `blockOpenersOf` `withSqlLexicalOverrides`；`SqlBoundaryError`（读不了的文本抛它，核心转 `database/bad-request`，绝不按 `;` 猜切） |
| `contract` | §10：`runContractSuite` `checkOutcome` `checkResultSet` `checkRowsChunk` `checkTransactionStatus` `checkProbeResult` `checkPlanOutcome` `checkObjectDescription` `checkDriverError` `checkErrorSamples` `checkLexicalSamples` `checkStatementInvariants` `checkBuildBatch` `ContractViolationError` `FEATURE_PATHS` |

sidecar（`runtime` 子路径的 `sidecar.ts`）：驱动与「拥有数据库库的辅助进程」（SQLite 的 `node:sqlite` runner、JDBC 桥 JVM）之间的唯一通道。JSON lines：请求一行 `{ id, ...payload }`，回复一行 `{ id, ok: true, ...body }` 或 `{ id, ok: false, error }`。`SidecarClient({ spawn, maxFrameBytes?, idleMs?, label?, shutdownRequest? })`：`start()` 拨号失败 → `disconnect`；`request(payload, { timeoutMs?, signal? })` 超时 → `timeout`（进程留着，驱动决定杀不杀）、信号 → `cancelled`；帧超过 `maxFrameBytes`（默认 64 MiB）或非 JSON → `protocol` 并断开；进程意外退出 → 所有挂起请求 `disconnect`；`kill(error)` 立即杀、`close(graceMs)` 先发 `shutdownRequest` 再杀。TypeScript 写的 sidecar 用 `serveSidecar(input, output, handle, { onShutdown })`。线上只有 JSON：int64 以十进制文本、bytes 以 base64。

DriverPack 只能 import：`node:*`、包内相对路径、`@dsh-data-center/driver-sdk` 的 `wire` `cells` `runtime` `contract` `sql` 五个子路径，以及工作区共享的 `@dsh-data-center/database-kit`（`mysql` / `mysql-knowledge` / `oracle` / `oceanbase`；构建时打入 bundle）；`driver-jdbc` 额外允许 `@dsh-data-center/driver-postgres/knowledge`（架构检查 R3 精确放行这些子路径）。**不能** import 核心（`dsh-data-center`）、其它驱动、任何 `@deepseek-ai/dsh-*` Host / Client 实现——`package.json` 的 dependencies 同样检查。反过来，核心代码里也不得出现产品名 / 数据库库名（R1）：产品词汇只在 DriverPack 里。

## 10. 测试

每个驱动都接 SDK 的合约套件 v3（[`contract.ts`](../src/contract.ts)），它把「manifest 声明了什么、probe 说了什么、session 真暴露了什么」三方对齐，并对每个返回值做 zod 校验：

```ts
import { runContractSuite } from '@dsh-data-center/driver-sdk/contract'
import { errorSamples, lexicalSamples } from './<name>-samples.ts'

const report = await runContractSuite(contribution, {
  connect: async (product) => makeSessionWithFakeClient(product.id),   // 返回一条已连接的 DriverSession
  knownFeatureIds: new Set(FEATURE_IDS),                                // 13 个 id（仓库内测试各自列一份；缺省 = manifest 声明的并集）
  // strict: true 为发布门禁：声明 supported 的能力没有对应样本直接失败；过渡期缺省 false 仅兼容旧 harness。
  strict: true,
  samples: {
    execute: { sql: 'SELECT 1' }, namespace: ['app'],
    describe: { namespace: ['app'], name: 't' }, ddl: { namespace: ['app'], name: 't' },
    routineSource: { namespace: ['app'], name: 'f', kind: 'function' }, search: { text: 't' }, explain: 'SELECT * FROM t',
    longRead: 'SELECT * FROM t ORDER BY id',                            // 行数 > 2：续取以 2 行一页取到耗尽
    failingStatement: 'INSERT INTO t VALUES (1)',                       // 服务端拒绝的语句
    failingStatementAborts: false,                                      // PG 为 true（aborted，COMMIT 回 ROLLBACK）；其余 false（仍 open，COMMIT）
    cancel: { sql: 'SELECT <blocking function>', waitUntilRunning: async () => { await waitUntilServerShowsIt() } }, // 真在途后 cancel，必须拒绝为 cancelled
    analyze: 'SELECT * FROM t',                                         // 真 EXPLAIN ANALYZE
    warning: { sql: '<a statement that emits a notice/warning>' },       // 任一结果必须带非空 Diagnostic
    kill: { sql: 'SELECT <blocking function>', targetId: async (_owner, peer) => serverSessionIdOf(peer) }, // 每种 limits.modes 用新 peer
    multiResult: { sql: 'CALL p(?, ?)', params: [...], paramModes: ['in', 'out'], resultSets: 2, outParams: ['p1'] },
    edit: { table: { namespace: ['app'], name: 't' }, columns: [...], rowIdentity: { columns: ['id'], kind: 'primary-key' },
           operation: { kind: 'insert', values: { name: { kind: 'text', value: 'x' } } } }, // limits.batchInsert=true 时必须 insert 形状
  },
  errorSamples, lexicalSamples,
})
```

套件做什么：

1. `validateManifest`（apiVersion 3、必需能力、严格 limits 结构、namespace 对应 `database/service` 字段、未知字段、正则与 marker 合法）+ `load` 是函数。
2. `errorSamples`（`checkErrorSamples`）：对每条样本跑 `classifyError`，kind / 钉住的 `retryable` / `sqlState` / `details` 必须一致；**带服务端码却归 `unknown` 即失败**。样本用 `Object.assign(new Error(msg), { code, errcode, sqlState, … })` 伪造；仓库约定每包一张表、≥ 25 条（sqlite ≥ 12）。
3. `lexicalSamples`（`checkLexicalSamples`）：对每个产品跑 `splitSqlBoundaries`，条数与文本必须完全一致；每包一张表、≥ 30 条难点样本（注释 / 字符串里的 `;`、块体、`$$`、`q'…'`、批终止符、只有注释、尾部无 `;`…）。
4. 每个产品：`session.dialect.quoteIdentifier` 存在；probe 形状合法、不报未声明 id、不漏报已声明 id；`result.continue` 三方一致（声明可用 ⇒ 有 `continuation` facet；probe limits `nextResultSet: true` ⇒ 有 `next()`；probe limits `mode: 'offset'` ⇒ `dialect.paginateRead`）；`transaction.managed` 声明 ⇒ facet 有 `status()`。
5. 逐能力（§4「合约套件」列）：声明可用 ⇒ 对应 facet 成员存在且 probe 不为 `unknown`；声明不可用 ⇒ probe 回 `unavailable`，若有成员则调用必须抛 `unsupported + featureId`。真跑的路径校验返回值：续取每个中间/最终 chunk 都合法并取到 `hasMore:false`；`describe` 结构；`EXPLAIN ANALYZE`；事务 begin → `status.state === 'open'` → 失败语句后按样本断言仍 open/aborted 或有明确结束 disposition、commit 精确返回对应标签且随后 status 为匹配的 ended disposition；`limits.savepoints:true` 必须能 savepoint→rollbackTo 并保持 `state: 'open'`；错误/词法样本与 warning/cancel/kill 样本也进入 `exercised`。
6. `strict:true` 时缺样本直接是违规：`warning`、`cancel`、`describe`（catalog.browse supported）、`analyze`（planner.analyze supported）、`edit`、`longRead`（result.continue supported）、`multiResult`（nextResultSet true）、`kill`（session.kill supported）、`failingStatement`（transaction.managed supported）及其 `failingStatementAborts`，以及非空 `errorSamples`/`lexicalSamples`。无 warning 通道的产品必须显式写 `warning:false`（warnings 数组仍填 `[]`）。`cancel` 启动在途 execute 后调用 `session.cancel('user')`，必须拒绝为 `cancelled`；`kill` 对每种声明 mode 新建 peer，kill 后 peer 必须被中断（cancel→cancelled；terminate→disconnect/cancelled）。没有这些样本的旧 harness 可暂时不加 `strict`，但不得据此声称 §1.12 全量合规。
7. `multiResult` 样本：`results[]` + `next(signal)` 的结果集总数 = `resultSets`，`outParams` 的键集合 = 给定名字。`edit` + `buildBatch`：`checkBatchPlan` 核对占位符出现次数、编号顺序、params 数量及行主序/表列序；缺 `buildBatch` 或计划非法直接报问题。
8. 全部问题汇总成一个 `ContractViolationError` 抛出；通过时返回每个产品的 `ProductContract`（`features[].exercised / probeState / facet`）。

`checkOutcome` 自动做完整递归不变量（含嵌套 array 与 `outParams` 的 `bytes.length`↔base64 解码长度）；`checkResultSet`/`checkRowsChunk`/`schema` 同样拒绝错包。`checkRowsChunk` 要求 `warnings` 必填；`sqlPlaceholderTokens`/`checkBatchPlan`/`checkBuildBatch` 供驱动自己的单测复用。

其它建议：

- 单元测试用假客户端打桩数据库库（`test/drivers/*-session.test.ts`、`*-driver.test.ts`），别依赖真库。
- 真库矩阵：`test/integration/driver-matrix.integration.test.ts` 与各包 `test/integration/<db>-matrix.integration.test.ts`，按环境变量门控（`DC_PG17_URL` `DC_MYSQL_URL` `DC_ORACLE_URL` …），未设置时显式 skip 并写明变量名——默认 `npm test` 不依赖任何真实数据库。
- 仓库内把测试放在 `test/drivers/<name>.test.ts`，`npm test` 的 glob 会自动跑到。
- `test/third-party-driver.test.ts` 证明了一个核心从未听说的驱动只经 `DriverCatalog.register` 就能工作；仓库外的驱动可以照它写一个自己的冒烟测试。
- `test/sdk-package.test.ts` 把 SDK `npm pack` 后在空目录安装、按文档声明编译并跑合约套件——改了本文引用的导出名，它会一起验证。

## 11. 构建、安装、验证

### 仓库内（`packages/driver-<name>/`）

```sh
npm install
npm run build        # SDK → 所有驱动（自动发现 packages/driver-*）→ 核心
npm run typecheck
npm test
npm run check        # 架构规则（含 R1 产品词汇、R3 驱动 import 白名单）+ manifest / 体积预算
npm run verify       # 以上全部
npm run stage        # 产出 stage/dsh-data-center-driver-<name>
dsh plugin --profile desktop add /absolute/path/to/stage/dsh-data-center-driver-<name>
# 重启 dsh
```

- 构建（[build-driver.mjs](../../../scripts/build-driver.mjs)）：esbuild 打成单文件 ESM `lib/driver.js`，`platform: node`、`target: node22`、`zod` external；顶部带 `createRequire` 垫片，所以依赖里调用 `require()` 的 CJS / 原生模块也能用。sidecar 入口（`dshDataCenter.entries`）各打一个 bundle。
- `npm run stage` 产出的是链接（junction）：之后再 stage，产物原地更新，但**驱动改动要重启 dsh**。
- 第一方驱动之外的 DriverPack 不在全家桶 `dsh-data-center-all` 里：无论 profile 装的是全家桶还是单装的核心，第三方驱动都像上面这样单独 `add`，两者可以并存。
- 验证点：工作台页头「诊断」弹框能看到驱动与版本；新建连接的产品下拉出现新产品；注册失败时插件加载失败，manifest 问题清单在 dsh 日志里。
- 顺手更新 [README](../../../README.md) 的「支持的数据库」表和 [支持矩阵](../../../docs/drivers/support-matrix.md)。

### 仓库外（第三方 DriverPack）

- SDK 没有发布到 npm：在仓库里 `npm run build` 后 `cd packages/driver-sdk && npm pack`，在你的项目里安装该 tgz（或 `"file:` 路径"），再装 `zod@^4`。
- `package.json` 用 §2 的骨架（包名可以是你自己的 scope，如 `@acme/dsh-driver-mssql`；`@dsh-data-center/driver-<name>` 只是本仓库构建脚本的约定），**`dsh.bundle.patch` + `cordis.patch.yml` 必须有**，否则 dsh 不知道往 profile 插什么。
- 自己用 esbuild 打包，参数照 §11 的构建说明。
- 测试时 `runContractSuite` 的 `knownFeatureIds` 要显式传 13 个 id（缺省只含你 manifest 声明的）。
- `apiVersion` 必须与已安装核心一致（当前 3），`engines.dsh` 写清最低版本。
- 再强调一次：DriverPack 是进程内可信代码，和 Host 同权限。
- 通过工作台「驱动」设置弹框的「驱动包」从本地目录加载 `node-pack` 时，`package.json` 必须声明纯 JSON manifest：`dshDataCenter.manifest` 可以是内联对象或包内相对路径（也可用 `dshDataCenter.manifestFile`），入口由 `exports["."]` / `main` / `dshDataCenter.entry` 指向并导出 `contribution`，且 `contribution.manifest` 必须与静态 JSON 完全一致。Host 先只读 `inspectExternalDriver({ path })` 校验 manifest 并签发 60 秒一次性 ticket（绑定规范化路径与内容 SHA-256），确认后才 `loadExternalDriver({ path, ticket })` 复制到按摘要命名的快照并 import；检查后文件改动、ticket 重用或缺少静态 manifest 都会在 import 前被拒绝。

## 12. 接入检查清单

- [ ] `package.json`：名字 / `main` / `exports` / `files` / `engines` / `dsh.bundle.patch` / `dshDataCenter.budgetBytes` / `dependencies`（SDK + 数据库库）/ `peerDependencies.zod`；sidecar 另加 `dshDataCenter.entries`
- [ ] `cordis.patch.yml` 含 `dc-driver-<name>` 行；`locale/zh.json` `en.json` 有 `meta`；`icon.svg`
- [ ] `src/index.ts` 只做注册；`src/manifest.ts` 纯数据；`load()` 动态 import 运行时
- [ ] manifest：`apiVersion: 3`；id 格式；`namespaces[0].key` 对应字段且该字段 `role` 为 `database / service`；`fields` / `secretSlots` 无重复 key；enum 有 options
- [ ] `authoring.version: 2`：`extraStringQuotes` `escapeStringPrefixes` `lineCommentRequiresWhitespace` `executableComments` `blockOpeners` `lockingReadPatterns` `writingReadPatterns` `implicitCommitKeywords` 全部给出（空数组也要写）；`batchTerminator` 无则 `''`；`literals` 含 `timestampLiteral / timestamptzLiteral / intervalLiteral / jsonLiteral`；注释空白按 marker 差异化的产品（MySQL）给 `lineCommentWhitespaceMarkers: ['--']`；会话可变转义经 `withSqlLexicalOverrides` 派生有效 profile
- [ ] `statementCategories`：可能写的语句归对（PRAGMA、`SELECT … INTO`、`COPY` 不是 `read`）；锁读归 `read-lock` 或给 `lockingReadPatterns`；至少一条；`keywords` 大写
- [ ] `features`：`query.execute` / `query.cancel` / `transaction.managed` 可用；`result.continue` 带 `limits.mode`；`transaction.managed` 带 `limits`（否则隔离 / 保存点 / 只读全视为不支持）；没实现的不写
- [ ] `connect`：尊重 `signal` 与 `connectMs`，迟到连接自己关，秘密不进日志；TLS 语义按 libpq（`require` 不校验证书）
- [ ] `execute`：一次一条；`results ≥ 1`；`maxRows` 生效；行宽一致；`status` 带 `affectedRows`；`hasMore` 是唯一续取开关、只有 `continuable` 才留游标；`warnings` 进每个结果；信号能真打断
- [ ] `cancel`：真能停、幂等；取消后状态不明的会话作废
- [ ] `probe`：`deriveFeatureStates` 覆盖每个声明能力；版本 / 权限门禁回 `unavailable` + `reason`
- [ ] `classifyError`：穷尽分类；带服务端码的错误不得 `unknown`；`disconnect` / `protocol` 只给真的会话级故障；`details` 填约束 / 表 / 列 / 位置
- [ ] `CellValue`：整数 → `int64`、精确小数 → `decimal`、IEEE 特殊值 → `float-special`、二进制 → `bytes`、`json` 保留原文、LOB 按 `maxCellBytes` 截断且不切多字节字符、不认识的 → `opaque`（只读）
- [ ] `ColumnMetadata`：`precision / scale / length / unsigned` 按服务器声明；表列给 `defaultValue / comment`；结果列能追溯的给 `source`
- [ ] 各 facet：游标能取到末尾；`next()` 只在 `nextResultSet` 时提供；`status()` 回服务器实况、aborted 事务 commit 回 `ROLLBACK` 标签；`objects({ kinds })` 过滤；`rowIdentity` 用 `deriveRowIdentity`；`RoutineInfo.signature`；计划树用 `planNormalizer`；`self: true`、`waitEvent / blockedBy`、`kill({ mode })`；编辑用 `buildSimpleEdit` / `buildBatchInsert`，`literal()` 对不可渲染值返回 `undefined`
- [ ] 样本表：`test/drivers/<name>-samples.ts` 一张错误样本表（≥ 25）+ 一张词法样本表（≥ 30）；`runContractSuite` 通过；真库用例按环境变量门控
- [ ] 合约发布门禁：`runContractSuite(..., { strict: true, samples: { warning, cancel, describe, analyze, edit(insert), longRead, multiResult, kill, failingStatement, failingStatementAborts }, errorSamples, lexicalSamples })`；缺样本就是失败
- [ ] `npm run verify` 全绿（含 R1 / R3 架构检查）；`stage` → `dsh plugin add` → 重启后手测连接 / 查询 / 取消 / 续取 / 对象浏览

## 13. 常见坑

1. **`hasMore` 与游标的事实源不一致**：v3 没有 `continuation: boolean`，`hasMore` 是唯一开关；但合约套件仍会核对 manifest limits ↔ probe limits ↔ facet（声明可用却没 facet、`nextResultSet: true` 却没 `next()`、`mode: 'offset'` 却没 `paginateRead` 都报错）。Host 在 `hasMore: true` 而会话没有 facet 时把结果标 `statement-limit`——报了 `hasMore` 就要真能 `fetch` 到末尾。
2. **PG aborted 事务的 commit 抛错**：服务器对失败事务的 COMMIT 回 `ROLLBACK` 标签而不是错误；驱动要如实返回 `{ commandTag: 'ROLLBACK' }`，Host 才能正确记账（不失效目录、按回滚记账）。抛错会让事务进入 `lost`。
3. **MySQL 取消被报成超时**：`KILL QUERY` 后 mysql2 报 `ER_QUERY_INTERRUPTED`（1317）→ `cancelled`；服务器侧 `max_execution_time` 到期是 3024 → `timeout`。两者都要按码表区分，否则 run 状态与重试判断都错。另外开 killer 连接期间目标语句可能已结束、连接在跑下一条——先用 `sameStatement` 核对 `PROCESSLIST.INFO` 再 `KILL`，比对不上就不杀。
4. **Oracle thin 的 `callTimeout` 要等 PL/SQL 块返回**：普通 SQL 立刻被打断（ORA-01013 → `cancelled`），`DBMS_SESSION.SLEEP` 这类 PL/SQL 块要等块返回才看到中断；`callTimeout` 到期是 `NJS-123` → `timeout`（可重试）。对**空闲**连接 `break()` 会让下一条语句报 ORA-01013——只在有语句在途时才 break，break 后语句却正常结束的话先发 `SELECT 1 FROM dual` 吸收残留。
5. **`json` 单元格 `JSON.parse` 再序列化**：`12345678901234567890` 经过 JS number 会被舍入，原文保真只有 `raw`。PostgreSQL 要把所有类型设成文本解析器，MySQL 用 `jsonStrings: true`，Oracle 接受服务器重新序列化后的文本但驱动自己不要再 parse。
6. **LOB 截断切了多字节字符**：`maxCellBytes` 按 UTF-8 字节计，截断点落在字符中间会产生非法 UTF-8；按字符边界回退，整格不超限就不截。Oracle 的 CLOB 按 UCS-2 码元、SQLite runner 在协议层按字节停。
7. **`literal()` 对不可渲染值抛错**：契约是 `string | undefined`；抛 `TypeError` 到了 Host 会变成内部错误。用 `literalOrUndefined(cell, renderer, column)` 收口：`opaque`、截断值（含嵌套 array 内）、非有限 number、renderer 抛错都返回 `undefined`；MySQL 没有的 NaN 不拼非法字面量。
8. **产品名出现在核心代码里（R1）**：`mysql` `pg` `sqlite` `oracledb` `oceanbase` `sql server` 这些词在 `packages/data-center/src/host | shared | client` 里出现即架构检查失败（唯一例外：Client 的 `editor-dialects.ts` 按 id 注册 CodeMirror 方言）。产品词汇只能在自己的 DriverPack 里。
9. **驱动 import 了核心或 Host 包（R3）**：只允许 `node:*`、包内相对路径（不含 `../../`）、SDK 的 `wire / cells / runtime / contract / sql` 五个子路径与共享的 `@dsh-data-center/database-kit` 子路径（`driver-jdbc` 另允许 `driver-postgres/knowledge`）；import `dsh-data-center`、另一个 `driver-*`、`@deepseek-ai/dsh-{storage,tools,typert,client,credentials,storage-domain}` 都直接失败，`package.json` 的 dependencies 同样检查。
10. **`load()` 里建连接 / 模块顶层 import 数据库库**：包一被 dsh 加载就会执行，拖慢启动还可能报错。永远动态 import。
11. **借用别人的 `editorLanguageId`**（如给 SQL Server 填 `mysql`）：高亮、补全、关键字全是错的。
12. **把可能写的语句归 `read`**：`PRAGMA`、`SELECT … INTO`、`COPY`、带副作用函数的 `SELECT`、`FOR UPDATE` 会被 AI 的 `db_read` 和「执行计划」当只读放行。归 `maintain` / `read-lock` / `unknown`，或给 `lockingReadPatterns` / `writingReadPatterns`。
13. **profile 漏了 v3 新增的必填数组**：`extraStringQuotes` `escapeStringPrefixes` `executableComments` `lockingReadPatterns` `writingReadPatterns` `implicitCommitKeywords` `blockOpeners` 都没有 `?`——没有就给 `[]`；`batchTerminator` 给 `''`。少了就是 zod 形状错误，注册失败。
14. **`transaction.managed` 不写 limits**：`validateManifest` 放行（不写 = 无限制），但 Host 把 `isolations` 读成空、`savepoints` / `readOnlyBegin` 读成 false——隔离级别和只读 begin 的按钮全部消失。要支持就得写全三项。
15. **`status()` 不反映服务器实况**：Host 每条语句后都调它；MySQL / Oracle 的 DDL 隐式提交、`SET autocommit = 1`、手写的 `BEGIN / COMMIT / ROLLBACK`、失败后的死锁回滚都必须反映成准确的 `open` 或 `ended.disposition`。无法证明时只能报 `unknown`，不能沿用旧状态。
16. **probe 漏报 / 多报**：漏报声明能力、多报未声明 id、声明可用却回 `unknown`，合约套件都会报。
17. **忽略 `signal`**：核心的硬守卫到期会销毁会话并报超时；取消宽限内没落定也一样。驱动必须把信号接到数据库库的取消接口上。
18. **取消后继续复用会话**：取消无法确认时（比如 `KILL` 没回执、killer 连接拨不上）要作废会话（后续抛 `disconnect`），否则下一条语句可能跑在上一条还没清干净的连接上。
19. **`unknown` 泛滥**：一个 `unknown` 错误会结束整个「遇错继续」批次，并让事务 `lost`。带服务端码的错误绝不能是 `unknown`——码表外的服务端码按 SQLSTATE 基线兜底，再不行归 `data`。
20. **返回值形状不对**：`results` 为空、行宽不等、`hasMore: true` 却 0 列、`fetch` 回 `hasMore: true` 却 0 行、`bytes.length` 与 base64 不符、未知的 `kind`——Host 的运行时校验（`driver-output.ts`）把它变成 `protocol`，会话被销毁。
21. **`placeholder` 从 0 起算**：SDK 的编辑构造器按 1 起始传位置。
22. **把秘密放进错误信息**：连接失败的原生错误里常带连接串，`classifyError` 生成 `message` 前先清洗。
23. **忘记 `budgetBytes`**：`npm run check` 会报；体积超 hard 上限也会报。
24. **对象不存在报成 `unknown`**：表 / 列 / 对象 / 例程 / 会话不存在一律 `not-found`（`DC_OBJECT_NOT_FOUND` 这类码放 `driverCode`），这是数据错误而不是会话失效。
