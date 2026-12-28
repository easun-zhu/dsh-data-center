> **历史记录** · 原文件 `docs/驱动优化改造方案-2026-12-24.md`（驱动改造方案 v3（完整版，2026-12-24））· 首次提交 2026-12-24 · 状态：已实施（13 步全部完成）；契约细节被 v3 收口方案修订（事务状态联合、结果源分组、hasMore 语义、maxBytes 必填）
> 本文冻结，不再更新；当前契约见 [v3 审查收口方案](2026-12-25-v3-review-closeout.md)。索引：[设计记录](README.md) · [验证记录](../verification/README.md)。

# 驱动改造方案 v3（完整版，2026-12-24）

> 前提：插件仍在开发中，**不考虑兼容**。接口、存储、Host/Client 一次改到位，不留可选字段半成品，不留「二期再补」。
> 原则：不用 JDBC 替换现有驱动包，只借鉴 JDBC 已验证的机制；JDBC 桥接落为「自定义驱动配置」的一种类型，接口按 v3 设计后可直接实现。
> 依据：六份只读审查（SDK、四个驱动包、Host），所有 P1 均在本机 MySQL 8.4.13 / PostgreSQL 17 / Oracle 23ai 上复现；JDBC 行为来自用 `mysql-connector-j 8.4.0` / `ojdbc8 19.18` 真连同一批数据库的探针。

---

## 0. 总览

| 层 | 改什么 | 规模 |
|---|---|---|
| Driver SDK | `apiVersion` 2 → **3**：执行模型（多结果集 / 状态结果 / OUT 参数）、诊断、事务状态、错误模型、值与列元数据、目录深度、会话管理、SQL 词法 profile、sidecar 工具、合约套件 | 中 |
| 四个驱动包 | 按新接口重写相关部分；审查出的 P1/P2/P3 全部修完 | 大 |
| Host | 运行执行器、结果源、事务管理、诊断、导出、编辑、语句门禁、会话、目录、`SessionRuntime` | 大 |
| Client | 输出面板、多结果集、事务面板、列提示、对象树、会话面板、错误卡、导出选项、JSON 查看器 | 中 |
| 文档与测试 | 五份 README、接入指南、支持矩阵、DETAIL；合约套件 v3；真库矩阵扩项 | 中 |
| 自定义驱动配置 | Host 外置驱动注册表 + 设置页；`driver-jdbc` 预留设计 | 预留 |

实施顺序：SDK → SQLite → PostgreSQL → MySQL → Oracle → Host → Client → 文档。每步 `npm run verify` 全绿（带真库环境变量）后单独提交。粗估三周。

### 0.1 分步实施计划（每步一个提交）

| # | 提交 | 范围 | 状态 |
|---|---|---|---|
| 0 | `docs(plan)` | 本文档 | 完成 |
| 1.1 | `feat(sdk): v3 加法` | 不破坏现有编译的部分：`data` kind + `details`、`classifyBySqlState` / `retryableByKind`、`float-special`、`Diagnostic`、`TransactionStatus` / `IsolationLevel`、ColumnMetadata 新字段、FK 动作、`waitEvent` / `blockedBy`、profile 新 optional 字段、字面量 profile 扩展、`cells` 的 `.5` 与 ISO 排序、扫描器按 optional 字段升级、`sidecar`、`buildBatch`、错误 / 词法样本表 runner | 完成 |
| 1.2 | `feat(sdk)!: apiVersion 3` | 契约切换（`results[]` / `status` / `outParams`、`json{raw}`、`commit() → commandTag`、`status()`、`next()`、`kill({mode})`、catalog options、`dialect` 挪会话、profile v2 必填、manifest 校验、合约套件 v3）+ 四驱动包 / Host / Client / 测试的机械适配（行为等价） | 完成 |
| 2 | `feat(sqlite)` | §2 SQLite 全表 + 样本表 + README | 完成 |
| 3 | `feat(postgres)` | §2 PostgreSQL 全表 + 样本表 + README | 完成 |
| 4 | `feat(mysql)` | §2 MySQL 全表 + 样本表 + README | 完成 |
| 5 | `feat(oracle)` | §2 Oracle 全表 + 样本表 + README | 完成 |
| 6 | `feat(host): 执行与结果` | hasMore 唯一开关、release 等在途 fetch、单行超预算、`maxCellBytes` 推导、多结果集 `next()`、命令标签、`outParams`、warnings → 输出面板数据源 | 完成 |
| 7 | `feat(host): 事务与门禁` | `status()` 三态 + `CommitOutcome`、每条语句后复核、aborted 进 view / 事件、隔离 / 只读 / 保存点 API、门禁读 profile、`read-lock` | 完成 |
| 8 | `feat(host): 导出 / 编辑 / 会话 / 目录` | 导出 raw / 跳过 / 重名列 / CSV 公式 / NULL 标记、`buildBatch`、kill 两模式 + waitEvent、目录过滤 / 新类型 / 签名 / 列注释、`use()` lease 信号、存储 schema、外置驱动注册表 | 完成 |
| 9 | `feat(client): 结果区与输出` | 多结果集标签、命令标签卡、OUT 摘要、「输出」面板 | 完成（`73985c1`） |
| 10 | `feat(client): 网格与事务面板` | JSON 懒解析、NaN / Inf、截断标记、列头提示；aborted / 隔离级别 / 只读 / 保存点 | 完成（`d12fce2`；chunk 预算上调 workbench 384 / i18n-en 128 KiB） |
| 11 | `feat(client): 对象树 / 会话 / 错误 / 导出 / AI 卡` | 新类型 + 过滤 + 签名 + 同义词跳转；取消 / 断开 + waitEvent；错误 details；导出选项；AI 工具卡 | 完成（`6a42df4`） |
| 12 | `feat(client): 设置·驱动 + i18n + e2e` | 驱动注册表 UI、中英文案、chunk 预算、e2e | 完成（`1631b79`；浏览器 E2E 5/5，含工作台部件与设置页 harness） |
| 13 | `docs: v3` | 五份 README、接入指南、支持矩阵、DETAIL、根 README；真库矩阵扩项 | 完成（接入指南按 v3 重写；支持矩阵 v3 取代 v2；DETAIL / 根 README 功能段同步；真库矩阵扩项在 S2–S5 已随驱动落地） |

> **2026-12-25 复核修复收口**：针对独立复核发现的问题已按《[v3 审查问题修复与最终收口方案](./v3-审查问题修复与收口方案-2026-12-25.md)》完成修复：安全门禁/词法、结果源与多结果、事务事实、四驱动、Host/Client、文档与真库门禁均已更新。最终 `npm run verify:release` + Docker 真库结果见该方案 §7 与[支持矩阵 v3](./数据库管理插件-支持矩阵-v3.md#9-真库矩阵env-门控)。

---

## 1. SDK v3 目标接口

### 1.1 执行模型

解决：单结果集、`CALL` 多结果集、OUT 参数、DML 缺 `affectedRows` 放行、`hasMore`/`continuation` 四个事实源、诊断消息丢失、ROLLBACK 标签不可见、LOB 无上限、按语句超时。

```ts
export interface ExecuteRequest {
  readonly sql: string
  readonly params?: readonly CellValue[]
  /** 与 params 同长；缺省全为 in。只有声明了 query.execute limits.paramModes 的产品可用。 */
  readonly paramModes?: readonly ParamMode[]            // 'in' | 'out' | 'inout'
  readonly maxRows: number
  readonly fetchSize: number
  readonly offset: number                                // 仅 offset 模式产品使用
  readonly continuable: boolean
  readonly timeoutMs?: number                            // 本条语句的界限（JDBC setQueryTimeout）；缺省用会话值
  readonly maxCellBytes?: number                         // 单个 LOB 的上限，超出截断
  readonly signal: AbortSignal
}

export interface Diagnostic { readonly level: 'info' | 'notice' | 'warning'; readonly code?: string; readonly sqlState?: string; readonly message: string }

export type ResultSet =
  | { readonly kind: 'rows'; readonly columns: readonly ColumnMetadata[]; readonly rows: readonly (readonly CellValue)[]
      /** true ⇒ continuation facet 上有打开的游标（合约套件强制，不再有第二个开关）。 */
      readonly hasMore: boolean
      /** 服务器命令标签：PG 原样（`SELECT 3` / `ROLLBACK`）；其他产品由驱动合成（`SELECT` / `INSERT`）。 */
      readonly commandTag: string
      readonly warnings: readonly Diagnostic[] }
  | { readonly kind: 'status'; readonly commandTag: string
      /** 匹配行数（MySQL FOUND_ROWS 语义）；changedRows 另给。 */
      readonly affectedRows: number
      readonly changedRows?: number
      readonly insertId?: string
      readonly warnings: readonly Diagnostic[] }

export interface StatementOutcome {
  /** 至少一个。多结果集时后面的通过 continuation.next() 取。 */
  readonly results: readonly ResultSet[]
  /** CALL / 匿名块的 OUT / INOUT 参数，按位置命名（p1、p2…或驱动给的名字）。 */
  readonly outParams?: Readonly<Record<string, CellValue>>
}

export interface RowsChunk { readonly rows: readonly (readonly CellValue)[]; readonly hasMore: boolean; readonly warnings: readonly Diagnostic[] }
export interface ContinueRequest { readonly maxRows: number; readonly fetchSize: number; readonly maxCellBytes?: number; readonly signal: AbortSignal }

export interface ContinuationFacet {
  fetch(request: ContinueRequest): Promise<RowsChunk>
  /** 结束当前结果集并前进到下一个；没有更多返回 undefined。只有声明了 result.continue limits.nextResultSet 的产品有。 */
  next?(): Promise<ResultSet | undefined>
  close(): Promise<void>                                 // 关闭整条语句的所有游标
}
```

规则：`status` 结果必带 `affectedRows`（schema 强制），编辑的乐观并发靠它成立；`rows.hasMore` 是续取的唯一开关；`continuation` facet 是否存在由 manifest `result.continue` 决定，合约套件断言三者一致。

### 1.2 事务

解决：PG aborted 事务 commit 报成功、无隔离级别 / 只读 begin / 保存点、MySQL 隐式提交 DDL 让视图失真。

```ts
export type IsolationLevel = 'read-uncommitted' | 'read-committed' | 'repeatable-read' | 'serializable' | 'snapshot'
export interface TransactionBeginOptions { readonly isolation?: IsolationLevel; readonly readOnly?: boolean; readonly immediate?: boolean }
export interface TransactionStatus { readonly open: boolean; readonly aborted: boolean; readonly isolation?: IsolationLevel }
export interface TransactionFacet {
  begin(signal: AbortSignal, options?: TransactionBeginOptions): Promise<void>
  /** 服务器若回了 ROLLBACK（PG aborted 事务），以 commandTag 告知，不抛错；驱动无法确认是否提交时必须抛 disconnect。 */
  commit(signal: AbortSignal): Promise<{ readonly commandTag: 'COMMIT' | 'ROLLBACK' }>
  rollback(signal: AbortSignal): Promise<void>
  savepoint?(name: string, signal: AbortSignal): Promise<void>
  rollbackTo?(name: string, signal: AbortSignal): Promise<void>
  /** 每条语句之后都必须反映服务器实况：能用协议状态的用协议状态（PG ReadyForQuery、MySQL server status），否则驱动自己跟踪。 */
  status(): Promise<TransactionStatus>
}
```

`limits`：`transaction.managed` 声明 `{ isolations: IsolationLevel[]; savepoints: boolean; readOnlyBegin: boolean }`。Host 在事务内每条语句后调 `status()`：`open=false` → 以 `implicit-commit` 结束事务；`aborted=true` → 视图标红，commit 前提示「实际会回滚」。

### 1.3 错误模型

解决：数据级错误无家可归、码表外全 `unknown`、细节丢失。

```ts
export const DRIVER_ERROR_KINDS = ['auth','permission','syntax','constraint','data','cancelled','timeout','disconnect',
  'transient','unsupported','protocol','not-found','unknown'] as const
export interface DriverError {
  readonly kind: DriverErrorKind
  readonly driverCode?: string; readonly sqlState?: string
  readonly message: string; readonly retryable: boolean; readonly featureId?: string
  readonly details?: { readonly constraint?: string; readonly table?: string; readonly column?: string; readonly hint?: string; readonly position?: number }
}
```

- 新增 `data`：`22xxx`、`P0001`、ORA-01722/01476/018xx 这类「值/转换错误，语句级失败，会话完好」。
- SDK 提供公共规则，各包码表只做覆盖：`classifyBySqlState(state, overrides)`（`08*`→disconnect、`22*`→data、`23*`→constraint、`25P02`→data、`40*`/`57P03`→transient、`42*`→syntax、`42501`→permission、`02*`→not-found、`53*`/`54*`/`58*`→transient），`retryableByKind(kind)`。
- 合约：**带服务端码的错误不得归 `unknown`**，合约套件对每个包跑一张「错误样本 → 期望 kind」表。
- `dialect.literal` 改为 `string | undefined`：渲染不了返回 undefined，由导出决定跳过或写 NULL，不再抛 `TypeError` 变成 `database/internal`。

### 1.4 值与列元数据

解决：JSON 大整数舍入、NaN/Inf 显示成 null、LOB 整体进内存、列精度/默认值/注释缺失、`.5` 小数无法过滤。

```ts
export type CellValue =
  | { kind: 'null' } | { kind: 'bool'; value: boolean } | { kind: 'number'; value: number }
  | { kind: 'float-special'; value: 'NaN' | 'Infinity' | '-Infinity' }
  | { kind: 'int64'; value: string } | { kind: 'decimal'; value: string; scale?: number }
  | { kind: 'text'; value: string; truncated?: true }
  | { kind: 'bytes'; base64: string; length: number; truncated?: true }
  | { kind: 'temporal'; subtype: 'date'|'time'|'timestamp'|'timestamptz'|'interval'; value: string; precision?: number }
  | { kind: 'json'; raw: string }                       // 服务器原文；需要结构时由 Client 懒解析
  | { kind: 'array'; elementType?: string; value: readonly CellValue[] }
  | { kind: 'opaque'; typeName: string; display: string; reason?: 'unsupported-type' | 'lob-truncated'; fullLength?: number }

export interface ColumnMetadata {
  name: string; label?: string; ordinal: number; nativeType: string; logicalType: LogicalType
  nullable: boolean; editable: boolean; generated: boolean; identity: boolean
  precision?: number; scale?: number; length?: number; unsigned?: boolean
  defaultValue?: string; comment?: string
  /** 结果列来自哪张表哪一列（JDBC getTableName/getColumnName）；驱动给不了就省略。 */
  source?: { namespace?: string; table?: string; column?: string }
}
```

- `temporal.value` 的格式在指南里钉死：ISO 8601（`YYYY-MM-DD HH:MM:SS[.ffffff]`，`timestamptz` 末尾 `±HH:MM`，服务器给不了原时区时才用 `Z`）；`interval` 用 PG 文本格式（`1 day 02:03:04`）或 ISO 8601 持续时间（`P1DT2H3M4S`）之一，profile 的 `literals.intervalLiteral` 声明。
- `cells.ts`：`normalizeDecimal` 接受 `.5` / `1.` / `-0`；temporal 按 ISO 解析排序；`parseEditText` 对非 text 列的空串返回 undefined；json 列先 `JSON.parse` 再判；导出 / 复制为 INSERT 优先 `raw`。
- LOB：驱动按 `maxCellBytes` 截断，`truncated: true` 或 `opaque{reason:'lob-truncated'}`；Oracle 用 Lob 流读，SQLite runner 在协议层就按字节停。

### 1.5 目录

解决：`ObjectKind` 只有 6 种、无触发器/序列/同义词/check 约束/分区、FK 动作与索引方向缺失、重载例程无法定位、两层命名空间无法表达。

```ts
export type ObjectKind = 'table'|'view'|'materialized-view'|'foreign-table'|'sequence'|'trigger'|'type'|'synonym'
  |'procedure'|'function'|'package'|'package-body'|'other'
export interface NamespaceInfo { readonly path: readonly string[]; readonly isDefault?: boolean }
export interface ObjectInfo { name: string; kind: ObjectKind; schema?: string; comment?: string; rowsEstimate?: number; details?: JsonObject }
export interface ForeignKeyInfo { name: string; columns: string[]; references: {...}; onDelete?: string; onUpdate?: string }
export interface IndexInfo { name; kind; columns: readonly { name: string; direction?: 'asc'|'desc'|'none'; position: number }[]; partial?; method? }
export interface ObjectDescription {
  ref; kind; columns; indexes; foreignKeys: ForeignKeyInfo[]; checkConstraints: { name: string; expression: string }[]
  triggers: { name: string; timing: string; event: string }[]
  partition?: { strategy: string; key?: string }
  rowIdentity; rowIdentityCandidates?; comment?
}
export interface CatalogFacet {
  namespaces(signal): Promise<NamespaceInfo[]>
  objects(namespace, options: { kinds?: readonly ObjectKind[] }, signal): Promise<ObjectInfo[]>
  describe(ref, signal): Promise<ObjectDescription>
  ddl?(ref, signal): Promise<string>                 // 对 sequence / trigger / type / synonym 同样适用
  routines?(namespace, options: { kinds?: readonly RoutineKind[] }, signal): Promise<RoutineInfo[]>
  routineSource?(ref, signal): Promise<RoutineSource>   // ref.name 可写 `name(signature)`；返回的 ref 是实际匹配到的
  search?(text, namespace, limit, options: { kinds?: readonly ObjectKind[] }, signal): Promise<ObjectInfo[]>
}
```

### 1.6 会话管理

```ts
export interface ServerSession { id; user?; host?; namespace?; command?; state?; elapsedSeconds?; statement?; self?
  waitEvent?: string; blockedBy?: readonly (string | number)[] }
export interface SessionAdminFacet {
  list(signal): Promise<ServerSession[]>
  kill(id, options: { mode: 'cancel' | 'terminate' }, signal): Promise<void>   // limits: { modes: [...] }
}
```

### 1.7 执行计划

`explain(sql, { params?: readonly CellValue[]; analyze: boolean; options?: { verbose?: boolean; buffers?: boolean; costs?: boolean }; timeoutMs?; signal })`。参数化语句可 `EXPLAIN`；锁读语句由门禁拒绝（§1.9）。

### 1.8 生命周期与连接

```ts
export interface DriverSession {
  probe(signal): Promise<ProbeResult>
  execute(request): Promise<StatementOutcome>
  cancel(reason): Promise<void>            // 只对在途语句；服务器确认停止后才 resolve，确认不了抛 disconnect
  readonly dialect: DialectRuntime          // 从 ProductRuntime 挪到会话：字面量转义依赖 sql_mode / search_path 等会话状态
  ping?(signal): Promise<void>
  reset?(signal): Promise<void>             // 回滚、关游标、清临时状态
  setNamespace?(namespace, signal): Promise<void>
  reauth?(secrets, signal): Promise<void>
  close(): Promise<void>
  readonly facets: DriverSessionFacets
}
export interface ProductRuntime {
  validateConnection(draft): Promise<ConnectionIssue[]>
  authenticate?(draft, signal): Promise<{ secrets: Record<string,string>; expiresAt?: number }>   // OAuth / IAM 令牌
  connect(request): Promise<DriverSession>
  readonly valueCodec: ValueCodec
  classifyError(error): DriverError
}
```

`FieldRole` 增 `charset | timezone | sessionVariables`；`FieldSpec` 增 `sensitive?: boolean`。

### 1.9 SQL 词法 profile

解决：PG `E'…\'…'`、MySQL `"a;b"` / `5--3` / `/*! … */`、`WHILE … END WHILE`、嵌套注释、`[]` 标识符、`GO` 不切分、Oracle `/`、门禁用核心正则枚举产品语法（`FOR KEY SHARE` 漏网）。

```ts
export interface SqlAuthoringProfile {
  version: 2
  editorLanguageId: string
  identifierQuote: '"' | '`' | '['
  stringQuote: "'"
  extraStringQuotes?: readonly string[]          // MySQL '"'
  stringEscape: 'standard' | 'backslash'
  escapeStringPrefixes?: readonly string[]       // PG 'E'
  lineComments: readonly string[]
  lineCommentRequiresWhitespace?: boolean        // MySQL '-- '
  blockComments: readonly { start: string; end: string; nested?: boolean }[]
  executableComments?: readonly string[]         // MySQL '/*!'：内容按代码进入 skeleton
  supportsDollarQuote: boolean; supportsQQuote?: boolean
  anonymousBlock?: boolean; routineObjectKeywords?: readonly string[]
  blockOpeners: readonly string[]                // BEGIN / CASE / LOOP / WHILE / IF / REPEAT，END 按名匹配
  batchTerminator?: string                       // 'GO'、'/'：独占一行，终止语句且不属于语句
  statementCategories: Readonly<Record<string, StatementCategory>>   // 新增 'read-lock'
  lockingReadPatterns?: readonly string[]        // 'FOR\s+(NO\s+KEY\s+)?UPDATE' 等，作用于 skeleton
  writingReadPatterns?: readonly string[]        // 'INTO\s+(OUTFILE|DUMPFILE)'、'INTO\s+TEMPORARY'
  implicitCommitKeywords?: readonly string[]     // MySQL / Oracle 的 DDL 列表
  keywords: readonly string[]
  literals: SqlLiteralProfile                    // 增 timestampLiteral / timestamptzLiteral / intervalLiteral / jsonLiteral
}
```

扫描器：`WHILE` 入块；`[]` 配对；`nested` 按产品；`batchTerminator` 独占行切分；`executableComments` 的内容剥掉标记后当代码；合约套件用各产品的「难点样本表」锁定（每张表 ≥ 30 条）。

### 1.10 数据编辑

`EditFacet.build` 不变；增 `buildBatch?(requests: readonly EditBuildRequest[]): Promise<EditPlan>`（多行 VALUES 一条 INSERT，导入场景）；`expectedPredicates` 跳过 `opaque`；应用时 `affectedRows` 由类型保证存在。

### 1.11 sidecar 工具

把 SQLite 的 `protocol.ts` / `runner-client.ts` 提炼为 SDK `sidecar`：JSON lines 帧、请求 id、超时、`maxBytes`、子进程崩溃 → `disconnect`、空闲退出、`close()` 杀进程。SQLite 改用；JDBC 桥接直接用。

### 1.12 合约套件 v3

逐项执行并断言：`describe` 结构、`cancel` 真打断、`continue` 到耗尽、`nextResultSet`、`outParams`、`warnings`、`status()` 三态、`savepoint`、`kill` 两种模式、`buildBatch` 占位符数 = 参数数、`bytes.length` 与 base64 一致、错误样本表、词法样本表。`validateManifest` 检查必需 feature、`namespaces[].key` 与字段对应、`apiVersion === 3`。

---

## 2. 驱动包改造清单（审查项全部收口）

### MySQL（`driver-mysql`）

| 项 | 做法 |
|---|---|
| 错误分类 | 公共 SQLSTATE/errno 规则 + 覆盖表；OB 负数码（`-4012` timeout、`-5065` cancelled、`-4014/-5066` disconnect）；`unknown` 只留给 mysql2 客户端错误 |
| 翻页 | `isWrapRefusal` 补 1060/3954/1234；尾随 `--`/`#` 先补换行；`WITH … SELECT` 纳入封顶；评估 mysql2 行事件做首批截断，做不到就保持 OFFSET 并写清限制 |
| 多结果集 / OUT | `CALL` 用 `results[]` + `continuation.next()`；`paramModes` 映射到 mysql2 的 `execute` 占位 |
| 诊断 | 结果头 `warningCount > 0` 时补 `SHOW WARNINGS` |
| 事务 | server status 跟踪 `status()`；`begin({isolation})` → `SET TRANSACTION ISOLATION LEVEL`；savepoint；DDL 后 `status()` 复核（隐式提交）；`changedRows` 单独给 |
| 时间 / 类型 | `dateStrings` 保持；JSON 走 `raw`；`affectedRows` = 匹配行 |
| 字面量 | `dialect` 挪到会话，按 `sql_mode` 决定反斜杠转义；`NO_BACKSLASH_ESCAPES` 下用 `''` |
| 列元数据 | mysql2 字段的 `length`/`decimals` → `precision/scale`；`describe` 给 `defaultValue/comment`；`source` 来自字段 `table/orgName` |
| TLS | `prefer` 失败回退明文一次；增 `sslCa/sslCert/sslKey` |
| 计划 | 文本回退按列拼接；Aurora 版本按实跑探测；OB `EXPLAIN ANALYZE` 样本入表 |
| OB | `SET ob_query_timeout`（实测后）；KILL 在事务内 1235 的处理 |
| 安全 | `flags: ['FOUND_ROWS', '-LOCAL_FILES']`；`routineSource` → `not-found`，支持 `name(signature)` |
| 目录 | 触发器、序列（MariaDB）、check 约束、FK 动作、索引方向、`objects({kinds})` |
| 会话 | `kill({mode})`：`KILL QUERY` / `KILL CONNECTION`；`PROCESSLIST.STATE` → `state` |
| 错误细节 | 1062 / 1452 的约束名、表名进 `details` |

### PostgreSQL（`driver-postgres`）

| 项 | 做法 |
|---|---|
| 错误分类 | `22*`→data、`P0001`→data、`25P02`→data、`08P01`→syntax、`53*/54*`→transient；`hint/column/constraint/table` 进 `details` |
| 事务 | `commit()` 返回 `ROLLBACK` 标签；`status()` 用 ReadyForQuery 三态；隔离级别、`readOnly`、savepoint；`WITH … SELECT`/`RETURNING` 也走游标路径 |
| 续取 | `#closeCursor()` 先 `assertUsable` + 短超时；取消匹配改全文哈希 |
| 诊断 | `client.on('notice')` 缓冲进当前语句的 `warnings`，语句外到达的进下一条 |
| 类型 | `float-special`；uuid/inet/cidr/macaddr/bit/xml/money/enum → `text`；range/composite → `opaque{reason}`；json 走 `raw`；typmod → precision/scale |
| 例程 | `routineSource` 按 `pg_get_function_identity_arguments` 匹配 `name(signature)`；package n/a |
| 目录 | 触发器、序列、类型、FDW、check 约束、FK 动作、索引方向、分区（`pg_partitioned_table`）、列注释/默认值 |
| 会话 | `kill({mode})`：`pg_cancel_backend` / `pg_terminate_backend`；`wait_event`、`pg_blocking_pids` |
| 编码 | 不可绑定值抛 `DriverError('unsupported')` |
| TLS | `ssl: disabled/prefer/require/verify-full` + `sslCa/sslCert/sslKey` |

### Oracle（`driver-oracle`）

| 项 | 做法 |
|---|---|
| 错误分类 | `data` kind：014xx/017xx/018xx/065xx；009xx→syntax；01xxx 约束→constraint；NJS 超时/断连；ORA 偏移进 `details.position` |
| 时间 | 去掉 `DB_TYPE_TIMESTAMP` 的 `fetchAsString`，按 `Date` 到毫秒；TSTZ 本地偏移；`literals.timestamptzLiteral` 渲染 `TIMESTAMP '… TZH:TZM'`；README 写明微秒 / 原时区在 Thin 下不保真 |
| 值 | `.5` 规范化；INTERVAL 对象 → 文本；`NUMBER(0,-127)` 不拼精度；23ai BOOLEAN → bool；LOB 流读 + `maxCellBytes` |
| 会话 | 小写 schema 大写重试；在途跟踪后只在有语句时 `break()`；NLS/`ALTER SESSION` 进 `raceAbort`；`setNamespace` 不重连 |
| 事务 | `SET TRANSACTION ISOLATION LEVEL / READ ONLY`；savepoint；`status()` 本地跟踪（DDL 隐式提交按类别） |
| 目录 | 同义词链式解析；`PACKAGE BODY` 源码；列注释；物化视图去重；触发器、序列、check 约束、分区、FK 动作 |
| 行身份 | 堆表暴露 `ROWID` 为可编辑身份（无主键表可改） |
| 计划 | 重名列 → `DC-PLAN-AMBIGUOUS`；`FOR UPDATE` 由门禁拒绝 |
| 诊断 | `CREATE` 后查 `USER_ERRORS` 给编译警告 |
| 会话 | `V$SESSION` 的 `EVENT/WAIT_CLASS/BLOCKING_SESSION`；`limits.modes: ['terminate']` |

### SQLite（`driver-sqlite`）

| 项 | 做法 |
|---|---|
| 错误分类 | 常见消息 → syntax/constraint；errcode 1 默认 data；20/25 → constraint/syntax；`ATTACH` 按 `stage` 分（open 期才 disconnect）；int64 范围校验 |
| 协议 | 改用 SDK sidecar；`maxBytes` 预算；`WITH … RETURNING` 的 `affectedRows`；多语句 `prepare()` 截断检测 |
| 事务 | `status()` 本地跟踪；`immediate` 选项；`SQLITE_BUSY` 分类保持 transient |
| 目录 | `COLLATE NOCASE`；`nullable` 只看 `notnull`；`INTEGER PRIMARY KEY DESC` 非别名；隐藏 FTS/rtree 影子表；`defaultValue`；声明类型 → precision/scale |
| 配置 | URI 文件名；`busy_timeout` 可配 |
| 取消 | 仍为杀进程，README 写明；`node:sqlite` 暴露 `sqlite3_interrupt` 后改为真取消 |

---

## 3. Host 改造清单

| 模块 | 改什么 |
|---|---|
| 运行执行器 | 消费 `results[]`：一条语句多个结果、`status` 结果显示命令标签；`outParams` 进语句摘要 |
| 结果源 | 只看 `hasMore`（删四处交叉核对）；`release` 等待在途 fetch；单行超预算立即结束；`fetchMore` 失败不再写 `statement-limit`；`maxCellBytes` 由 `maxMb` 推导下发 |
| 事务 | `status()` 三态 + `CommitOutcome`；每条语句后复核（隐式提交 → `tx/ended`）；`aborted` 进 `TransactionView` 与 `tx/state` 事件；隔离级别 / 只读 begin / 保存点 API |
| 诊断 | `warnings` 进运行事件日志；新增「输出」面板数据源 |
| 语句门禁 | 删除核心里的产品正则，改读 profile 的 `lockingReadPatterns / writingReadPatterns / implicitCommitKeywords`；`read-lock` 按写风险处理 |
| 导出 | JSON 用 `raw`；`literal() === undefined` → 跳过该列或写 NULL 并计数；重名列 `_2` 后缀；CSV 公式注入防护（设置项）与 NULL 标记（设置项） |
| 编辑 | `affectedRows` 类型保证；`buildBatch` 用于多行插入；保留 `kind/driverCode/sqlState/details` |
| 会话 | kill 两种模式；等待事件 / 阻塞者展示 |
| 目录 | 类型过滤；新对象类型；例程签名；列注释 / 默认值 / 精度 |
| `SessionRuntime` | `use()` 把 lease 级信号并进 facet 调用；`dialect` 从会话取 |
| 存储 | 四域 schema 同步改，不做迁移 |
| 外置驱动注册表（预留 D） | 从指定路径加载 DriverPack → `validateManifest` → 注册；诊断里显示来源；卸载即反注册 |

## 4. Client 改造清单（按页面）

整体布局、连接管理、AI 对话、历史 / 任务面板不动；以下按区域列出，类型「改」= 现有组件调整，「新增」= 新面板。

| 页面 / 区域 | 变化 | 类型 | 规模 |
|---|---|---|---|
| 结果区 · 语句结果 | 一条语句多个结果集 → 多个结果标签（`结果 1`、`结果 2`）；DML / DDL 的 `status` 结果显示命令标签卡片（`INSERT 0 3`、`CREATE TABLE`）与 `affectedRows / changedRows`，不再是空表格；`CALL` 的 OUT 参数显示在摘要里 | 改 | 中 |
| 结果区 · 「输出」 | 与历史 / 任务并列的固定标签：info / notice / warning 列表（PG NOTICE、MySQL warnings、PL/SQL 编译警告），可清空 | 新增 | 小 |
| 结果网格 | JSON 单元格懒解析原文；`NaN / Infinity` 显示为文本；被截断的 LOB 显示「已截断（原长 N）」；列头提示显示注释 / 默认值 / 精度 / 来源表 | 改 | 中 |
| 事务面板 | `aborted` 红标，提交前提示「本事务有语句失败，提交实际会回滚」；隔离级别下拉、只读开始、保存点列表（添加 / 回滚到）；DDL 隐式提交后如实结束 | 改 | 中 |
| 工具栏 · 执行计划 | 参数化语句也能解释；锁读语句的拒绝提示来自 profile | 改 | 小 |
| 对象树 / 对象浏览 | 新对象类型：序列、触发器、类型、同义词、包 / 包体；类型过滤；例程带签名（重载可分辨）；同义词点击跳到底表；列注释 / 默认值在列节点的提示里 | 改 | 中 |
| 连接详情 · 数据 | Oracle 无主键堆表可按 ROWID 编辑；列提示同网格 | 改 | 小 |
| 连接详情 · 会话 | 「取消查询」与「断开会话」两个动作；等待事件、被谁阻塞 | 改 | 小 |
| 错误展示（通知 / 消息详情 / 历史） | 显示约束名、表、提示、位置；`data` 类错误样式与 `constraint` 同级；编辑失败保留厂商码 | 改 | 小 |
| 导出菜单 · 设置 | 导出选项：CSV 公式防护开关、NULL 标记；INSERT 导出遇不可渲染列给明确提示并计数 | 改 | 小 |
| AI 工具卡 | 显示命令标签与输出消息 | 改 | 小 |
| 设置 · 驱动（预留） | 添加本地驱动包（`node-pack` 目录 / `jdbc` jar + 预设）、测试加载、信任确认、卸载 | 新增 | 中 |
| 连接表单 | 不动；新 `FieldRole`（charset / timezone / SSL 证书）由驱动声明后自然出现 | — | 无 |

配套：中英文文案、e2e 测试（`browser-e2e.ts` 与各 harness）、i18n chunk 预算复查。

## 5. 文档与测试

- 五份 README、接入指南（按 v3 重写 §3–§8 与常见坑）、支持矩阵（能力列按新 limits 重排）、DETAIL、根 README。
- 合约套件 v3（§1.12）；每包一张错误样本表、一张词法样本表；真库矩阵扩项：aborted 事务 commit、warnings、多结果集、savepoint、隔离级别、kill 两模式、时间精度、特殊浮点、LOB 截断、错误分类矩阵。

---

## 6. 自定义驱动配置（预留设计）

目标：用户在设置页指定**本地数据库驱动包**即可接入，不改代码、不装插件。

| 类型 | 用户提供 | 实现 |
|---|---|---|
| `node-pack` | DriverPack 目录 | Host 外置注册表 `import()` → 校验 → 注册 |
| `jdbc` | jar 路径（可选 `javaHome`）、产品预设、URL 模板 | `driver-jdbc` 包 + Java sidecar（复用 SDK sidecar 工具） |

JDBC 类型按 v3 实现的要点：

- 配置：`{ id, label, kind: 'jdbc', jars: [...], driverClass?: auto, javaHome?: auto, preset: 'mysql'|'oracle'|'oceanbase'|'generic', urlTemplate, properties }`；启动时扫 `META-INF/services/java.sql.Driver`，`java` 缺失 → `unavailable(configuration)`。
- manifest 由预设生成：字段、命名空间、`SqlAuthoringProfile` 复用 mysql / oracle 包的 profile；能力保守声明：`query.execute / cancel / result.continue / transaction.managed` 必有，`catalog.browse / search` 走 `DatabaseMetaData`，`ddl / routines / planner / sessions` 按预设 SQL 逐个加。
- 执行模型映射：`getMoreResults()` → `results[]` / `next()`；`CallableStatement` OUT → `outParams`；`getWarnings()` → `warnings`；`setQueryTimeout` + `Statement.cancel()`，**桥接层自己打标**（两个驱动都把取消报成超时异常，MySQL 对 `SLEEP` 取消还正常返回）；类型走 typed getter（ojdbc 19c 的 `getObject` 返回 `oracle.sql.*`，MySQL YEAR→`Date`、TIME 超 24 h 抛错）；错误按 SQLState + 厂商码 + 异常类名三者分类（MySQL 超时异常 SQLState 为 null）。
- 生命周期：一份配置一个 JVM，会话按 id 复用；JVM 退出 → 其下全部会话 `disconnect`；空闲自动退出；只在 stdio 上通信。
- 安全：jar 是用户指定的任意代码，添加时明确确认；路径只存 profile。
- 版本：Oracle 用 `ojdbc11` 23.x（19.18 不认识 23ai 的 JSON / BOOLEAN）；Connector/J 8.4.0、oceanbase-client 2.4.18 可直接用。

v3 已为它留好的接缝：sidecar 工具、`apiVersion 3` 的完整能力声明、`facts` 开放字典（`transport: 'sidecar'`、`jvm`）、Host 外置注册表。

---

## 7. 影响汇总

| 变化 | 用户可感知 | 风险 |
|---|---|---|
| 错误分类 + `data` kind | 拼写 / 转换错误不再销毁会话；「遇错继续」真的继续 | 低；错误样本表锁定 |
| 事务 `status()` + `CommitOutcome` | PG 失败事务不再假报已提交；aborted 有标记；MySQL DDL 后事务视图如实结束 | 中；事务管理器状态机重写 |
| `results[]` / `status` 结果 / `outParams` | `CALL` 能看到全部结果集与 OUT 参数；DML 显示命令标签 | 中；执行器、结果源、Client 语句表重写 |
| `hasMore` 唯一开关 | 无感 | 低；删交叉核对 |
| JSON `raw` / `float-special` / LOB 截断 | 大整数不再被改写；NaN/Inf 正确显示；大 LOB 不再卡死 | 低 |
| profile 驱动的门禁 | 锁读、`INTO OUTFILE` 等按写风险处理；E-string / `"a;b"` 脚本正常执行 | 中；词法样本表锁定 |
| `apiVersion` 3 | 旧构建的包直接拒绝注册 | 无（全部在仓库内同步改） |
| 存储 schema 变更 | 旧 profile 数据不迁移 | 开发期可接受 |
| 自定义驱动配置 | 设置页可添加本地驱动 | 预留，不影响现有功能 |
