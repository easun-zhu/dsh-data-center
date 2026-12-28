# 开发概览

本页面向要在这个仓库里改代码、接入驱动或排查构建问题的开发者：说明环境要求、仓库布局、检查器强制的包边界规则与日常工作流。构建脚本的逐项说明见 [构建与检查门](./build-and-checks.md)，测试见 [测试](./testing.md)，DSH 版本约束见 [DSH 版本兼容](./compatibility.md)。产品功能与使用方式不在本页范围，见 [安装](../user/install.md) 与根 [README](../../README.md)。

## 环境

| 依赖 | 版本 | 何时需要 | 说明 |
|---|---|---|---|
| Node | ≥ 24 | 构建、测试 | 根 `package.json` 的 `engines.node` 是 `>=24.0.0`；测试用 `--experimental-strip-types` 直接运行 `.ts` |
| DeepSeek Harness（DSH） | `>=0.4.0-rc.1` | 运行插件 | 由 `engines.dsh` 声明，原因与各版本可用性见 [DSH 版本兼容](./compatibility.md) |
| npm workspaces | 随 Node | 安装 | 根 `package.json` 的 `workspaces` 是 `packages/*`，`npm install` 一次装齐所有包 |
| JDK | ≥ 11 | 只有改 JDBC 桥源码时 | `npm run build:bridge` 用 `javac --release 11` 重编 `dc-jdbc-bridge.jar`；只跑 `npm run check` 不需要 JDK |
| 真实数据库 | 可选 | 真库矩阵、发布验证 | 由 `DC_*_URL` 环境变量门控，见 [测试](./testing.md) |

运行 DSH 用哪个 Node 由 DSH 自己决定；Node ≥ 24 只是本仓库构建脚本的要求。

## 仓库布局

| 路径 | 内容 | 入口文档 |
|---|---|---|
| `packages/driver-sdk/` | 公开 Driver SDK，恰好导出五个子路径：`./wire`（JSON-safe DTO 与 zod schema）、`./cells`（唯一 `CellValue` 操作层）、`./runtime`（Host / 驱动接口、manifest 校验、驱动共用纯工具）、`./contract`（`runContractSuite`）、`./sql`（语句切分器 `splitSqlBoundaries`，Host 与 Client 共用的唯一实现） | [README](../../packages/driver-sdk/README.md) · [DriverPack 接入指南](../../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md) |
| `packages/database-kit/` | 传输无关的 MySQL / Oracle 知识内核与 OceanBase 路由规则 | — |
| `packages/driver-mysql/` | MySQL DriverPack（`mysql2`）；薄兼容入口 `knowledge` | [实现说明](../../packages/driver-mysql/README.md) |
| `packages/driver-oceanbase/` | OceanBase MySQL DriverPack（OBServer / ODP） | [实现说明](../../packages/driver-oceanbase/README.md) |
| `packages/driver-postgres/` | PostgreSQL DriverPack（`pg` + `pg-cursor`），额外入口 `knowledge` | [实现说明](../../packages/driver-postgres/README.md) |
| `packages/driver-sqlite/` | SQLite DriverPack（`node:sqlite`），额外入口 `sqlite-runner`（可杀死的 runner 子进程） | [实现说明](../../packages/driver-sqlite/README.md) |
| `packages/driver-oracle/` | Oracle Thin DriverPack（`oracledb`）；薄兼容入口 `knowledge` | [实现说明](../../packages/driver-oracle/README.md) |
| `packages/driver-jdbc/` | JDBC DriverPack：`bridge/`（零依赖 Java 桥 `Bridge.java` 与提交的 `dc-jdbc-bridge.jar`）· `src/jvm.ts`（每驱动组一个 JVM）· `src/session.ts` · `src/adapters.ts`（复用原生包的 `knowledge`）· `src/presets.ts` · `src/jar-inspect.ts` · `src/java-detect.ts` | [JDBC 桥](../drivers/jdbc-bridge.md) |
| `packages/data-center/src/shared/` | `api.ts`（RPC 唯一来源，`API_VERSION = 1`，75 条路由）· `types.ts` · `schemas/` · `features.ts`（13 个能力 id）· `error-codes.ts`（41 个错误码，不依赖 zod）· `tool-presentation.ts` · `preset-capabilities.ts`（11 个预设能力开关） | [架构概览](../architecture/README.md) |
| `packages/data-center/src/host/` | `index.ts` 插件入口 · `kernel.ts` 内核 · `agent-tools.ts` 四个 `db_*` 工具 · `tools.ts` 工具入口 · `agent-tools-mount.ts` · `preset/`（`registrar.ts` · `capabilities.ts` · `persona.ts` · 生成的 `standard-template.ts`）· `config.ts` · `jdbc-slot.ts` · `application/` · `runtime/` · `remote/`（生成控制器 + 审计）· `storage/` · `features/` | [架构概览](../architecture/README.md) |
| `packages/data-center/src/client/` | `index.tsx`（shell）· `shell-bindings.ts` · `workbench/`（`Workbench.tsx` 只做组合，其余视图、`settings/`、`AiPanel`、`mentions` 等）· `store/`（九个 feature store）· `chunks/`（`i18n-en.ts`）· `i18n*.ts` | [Client 模块](../architecture/client-modules.md) |
| `packages/data-center/cordis.patch.yml` | profile 插入行：只有核心 bundle；预设由 Host 注册 | — |
| `packages/bundle-all/` | 全家桶 bundle `dsh-data-center-all`：没有自己的代码，`cordis.patch.yml` 插入核心行与六个驱动行，`dependencies` 精确钉住七个包的版本，一条 `dsh plugin add` 装完 | [安装](../user/install.md#装进-profile) |
| `scripts/` | 构建、生成、检查与打包脚本 | [构建与检查门](./build-and-checks.md) |
| `test/` | 单元 / 运行时 / 合约 / 集成 / E2E 测试 | [测试](./testing.md) |
| `docs/` | 用户、架构、驱动、开发与验证文档 | [文档索引](../README.md) |
| 根文件 | `package.json`（workspace 脚本）· `tsconfig.json`（strict 与 `paths`）· `build-report.json`（上次构建的产物体积） | — |

每个包的细节只在它自己的 README 或指南里维护，本页不重复。

## 包边界（检查器强制）

[`scripts/check-architecture.mjs`](../../scripts/check-architecture.mjs) 剥掉注释后扫描源码文本，违反任一规则即 `npm run check` 失败。规则的权威清单是该脚本的头注释；下表说明每条规则管什么、例外在哪。

| 规则 | 禁止 / 要求 | 例外 |
|---|---|---|
| R1 | 核心（`host/`、`shared/`、`client/`）不得出现数据库产品 id、库名或产品分支；`packages/data-center/package.json` 的 `dependencies` / `peerDependencies` 不得依赖 `mysql2`、`pg`、`oracledb`、`sqlite3`、`better-sqlite3`、`mariadb` | `client/workbench/editor-dialects.ts`：按 `editorLanguageId` 索引的 CodeMirror 语言模块注册表，不含 SQL 与分支 |
| R2 | 核心 Host 不得 import 具体 DriverPack、数据库库，也不得越出 `packages/data-center/src`（四层以上 `../` 即越出 `packages/`） | — |
| R3 | DriverPack 不得 import 核心、另一个 DriverPack，或 DSH Host / Client 实现（`@deepseek-ai/dsh-{storage,tools,typert,client,credentials,storage-domain}`）；`package.json#dependencies` 同样受限；允许的只有 `node:*`、SDK 五个子路径、共享 `@dsh-data-center/database-kit`（`mysql` / `mysql-knowledge` / `oracle` / `oceanbase`）与包内相对路径 | `driver-jdbc` 还可以 import `@dsh-data-center/driver-postgres/knowledge`；`tsconfig.json` 的 `paths` 把 `database-kit` 与 `driver-postgres/knowledge` 解析到源码，打包进各自的 bundle，不从 npm 安装、不产生构建顺序或运行时依赖 |
| R4 | Client 不得 import Host 代码、`node:*` 内置、SDK `./runtime` 与 `./contract`、任何 DriverPack，以及 Host 专属 DSH 包（`dsh-{cycles,storage,storage-domain,tools,typert,credentials}`） | — |
| R5 | Client 对 `shared/api` 与 `shared/schemas` 只能 `import type` | — |
| R6 | 只有 `host/runtime/` 可以把 `DriverSession` 当值使用、调用 `ProductRuntime.connect` 与 `session.execute / probe / cancel / close` | — |
| R6b | 含顶层 `let` / `var` 可变状态的模块只能属于一个 Client chunk：shell 与懒加载 chunk 各自打包，模块级状态互不相通 | `client/i18n.ts`：shell 经 `client/shell-bindings.ts` 的 `installLocale()` 把已绑定的翻译器交给 chunk，不直接 import |
| R7 | `ROUTES`（RPC 权威）只能在 `host/remote/` 下读取 | — |
| R8 | `host/storage/spec.ts` 里每个 `domainTable(...)` 引用的表 schema 必须是 `shared/schemas/*` 导出的 `z.object` 并声明 `schemaVersion` | — |
| R9 | 封闭词表 `Engine / Flavor / SqlDialect`（类型声明或 import）不得出现在核心与 `driver-sdk/src`；`host/` 不得出现旧的 `dsh_data_center` 域字面量（只有 `dsh_data_center_*` 域存在） | — |
| R10 | 生成的 RPC 绑定必须最新（`generate-api.mjs --check`）；已构建的 `lib/index.js` 里 `DatabaseController` 每个方法的参数名必须与 `ROUTES` 的 wire 参数名逐字一致，流式路由再加 `signal` | — |
| R11 | cordis `Service` 子类（`extends TypertRemoteService / Service / DatabaseRemoteBase`）不得声明 `#private` 成员；Remote 方法只能由生成的控制器声明 | `host/remote/base.ts`（`DatabaseRemoteBase` 本身） |
| R12 | 原始 `DriverSession` 与 facet 类型（`ContinueRequest`、`RowsChunk`、`CatalogFacet`、`ContinuationFacet`、`EditFacet`、`PlannerFacet`、`SessionAdminFacet`、`TransactionFacet`）只能出现在 `host/runtime/{session-runtime,session-operations,lease-table,driver-output}.ts` | — |
| R13 | `host/application/query.ts` 与 `host/agent-tools.ts` 必须经 `QueryRuntimePort`，不得点名 `ExecutionSupervisor / ResultStore / ResultSourceManager / TransactionManager` | — |
| R14 | `host/` 的终态与变更副作用必须走持久 outbox 与 `TerminalProcessor`，不得用 `onTerminal` / `onChanged` 回调钩子 | — |
| R15 | 能力 id 只能引用 `shared/features.ts` 的 `FEATURE_SLICES`，不得写 13 个 id 的原始字符串 | `shared/features.ts`（目录本身）与 `shared/api.ts`（审计动作名恰好同拼写） |
| R16 | `client/workbench/` 的视图只通过 `WorkbenchContext.commands` 或 store 命令派发，不得直接 `api.xxx(` 或 `stores.api.` | `workbench-hooks.ts`、`diagnostics.ts`、`driver-registry.ts`、`settings/jdbc-settings.ts`、`mentions.ts`、`bridge.ts`：视图层之外的无头控制器 |
| R17 | `host/application/` 与 `host/agent-tools.ts` 只依赖运行时端口，不得点名具体 manager（`SessionRuntime`、`ConnectionSessions`、`ExecutionSupervisor`、`ResultStore`、`ResultSourceManager`、`TransactionManager`、`TaskCenter`、`WorkScheduler`、`GenerationReaper`、`ArtifactStore`、`LeaseTable`）；从 `./runtime/` 只能 import 端口模块 | 组合根 `kernel.ts` 是唯一可以点名并接线具体 manager 的地方 |
| R18 | 原始 facet 映射（`.facets`）与 `SessionOperations` 工厂 `sessionOperations(` 只能在 `host/runtime/{session-runtime,session-operations,driver-output}.ts` 内使用 | — |
| R19 | `shared/features.ts` 的每个 feature slice 必须贡献一个 Host `FeatureModule`（在 `host/features/index.ts` 加入 `FEATURE_MODULES`）、拥有并挂载 `shared/schemas/<slice>.ts`，并且除非 `required: true`，否则要有 Client 门控或消费者引用 `FEATURE_SLICES.<slice>.<key>` | — |
| R20 | `host/` 的时间与定时器必须来自 `RuntimeEnvironment`，不得用 `AbortSignal.timeout`、`Date.now()`、`setTimeout()` / `setInterval()` 环境全局 | `host/runtime/deadline.ts`（`DeadlineScheduler` 是唯一允许创建原生定时器的实现）、`host/storage/repositories.ts`（独立构造仓储时保留 `Date.now` 默认值，`Kernel` 总是注入时钟） |

## 日常工作流

一次完整改动按这个顺序走：

1. `npm install`：安装所有 workspace 包。
2. 改了 `packages/data-center/src/shared/api.ts` 之后跑 `npm run generate`：重新生成 Host 控制器与 Client Remote 绑定，两个生成文件都提交进仓库。
3. `npm run build`：SDK → 六个 DriverPack → 核心 Host / Client；生成物过期会在这里失败，`build-report.json` 随之更新。
4. `npm run typecheck`：全工作区 strict TypeScript。
5. `npm test`：不需要任何真实数据库；真库用例在环境变量未设时显式 skip。
6. `npm run check`：架构规则 + manifest / 预算 + JDBC 桥 jar 与源码一致。
7. `npm run stage`：产出 `stage/dsh-data-center`、六个驱动目录与 `stage/dsh-data-center-all`，再按 [安装](../user/install.md) 装进 profile。Host 侧改动要重启 dsh，纯 Client 改动刷新页面即可。
8. 涉及 Client 渲染时再跑 `npm run test:e2e:browser`（真实无头浏览器，不计入默认 `npm test`）。

什么时候额外跑什么：

| 场景 | 命令 |
|---|---|
| 改了 JDBC 桥 `packages/driver-jdbc/bridge/dev/**/*.java` | `npm run build:bridge`（需要 JDK）并提交新 jar 与 `SOURCES.sha256`；`npm run check` 会拒绝源码与 jar 不一致 |
| 升级了 DSH，或改了 `shared/preset-capabilities.ts` 的开关 | `DSH_INSTALL_DIR=<安装目录> node scripts/gen-standard-preset.mjs` 重新生成模板，再 `npm run check:preset-drift` |
| 改了任何当前文档 | `npm run check:docs` |
| 提交前 | `npm run verify`（build + typecheck + test + check） |
| 发布前 | [发布验证流程](../verification/release-verification.md) |

## 已知边界

- 不做通用连接池：一次租约一条专用物理会话，SQL / 事务 / 游标 / 导出各自持有自己的租约。
- 不做第三方不受信 DriverPack：驱动包是任意 Node 代码，以插件权限在 Host 进程运行；导入前只做只读校验加用户确认。
- 不做 dsh `ctx.jobs` 式持久重放：重启把非终态导出任务标 `interrupted` 而不重放 SQL。
- 不提供 XLSX 导出：CSV 用 UTF-8 BOM + CRLF，Excel 直接识别。
- 数据编辑只对驱动给出稳定 row identity 且列可编辑的对象开放；未知 / opaque 类型只读；无主键表必须显式选一个唯一键，提交前 Host 重核。
- 没有「影响行数超过 N 就停」的保护：一条没 WHERE 的 `UPDATE` 靠审批卡摘要让你看清，批准后就会全跑。
- Oracle 的 `session.kill` 只支持 `terminate` 且需要 `ALTER SYSTEM` 权限（原生 Oracle 包同此）。
- 本仓库的构建 / 测试 / 打包脚本不会自动改动当前 dsh profile 或删除用户数据。

## 相关页面

- [构建与检查门](./build-and-checks.md)
- [测试](./testing.md)
- [DSH 版本兼容](./compatibility.md)
- [架构概览](../architecture/README.md)
- [DriverPack 接入指南](../../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md)
- [发布验证流程](../verification/release-verification.md)
