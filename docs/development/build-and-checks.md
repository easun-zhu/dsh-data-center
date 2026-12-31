# 构建与检查门

本页逐项说明 `scripts/` 下的构建、生成、检查与打包脚本：每个脚本做什么、产出什么、失败意味着什么，以及 Client 分块预算、文档门、预设模板漂移与 JDBC 桥 jar 的具体契约。架构规则 R1–R20 的正文在 [开发概览](./README.md#包边界检查器强制) 的「包边界」一节，本页只说明检查器怎么跑。

## 脚本一览

所有脚本都以仓库根为工作目录运行；[`packages.mjs`](../../scripts/packages.mjs) 是其余脚本共用的布局工具，不单独运行。DriverPack 一律由 `discoverDrivers()` 从 `packages/driver-*` 发现（排除 `driver-sdk`，按名排序），没有任何脚本点名具体驱动。

| 脚本 | 命令 | 做什么 | 产出 | 失败意味着什么 |
|---|---|---|---|---|
| [build-sdk.mjs](../../scripts/build-sdk.mjs) | `node scripts/build-sdk.mjs`（`npm run generate` 的第一步，也被 `build.mjs` 首先调用） | esbuild 以 `platform: neutral` 打包五个入口 `wire`、`cells`、`runtime`、`contract`、`sql-boundaries`，`zod` 与 `node:*` 外置；再用 `tsc --emitDeclarationOnly` 生成 `.d.ts`，并把相对 `.ts` 引用改写成 `.js` | `packages/driver-sdk/lib/*.js` + `.d.ts` + sourcemap | esbuild 或 `tsc` 非零退出 |
| [build-driver.mjs](../../scripts/build-driver.mjs) | `node scripts/build-driver.mjs <name>` | 打包一个 `packages/driver-<name>`：`src/index.ts` → `lib/driver.js`，再加 `package.json#dshDataCenter.entries` 声明的额外入口（如 SQLite 的 `sqlite-runner`、三个原生包的 `knowledge`）；`zod` 外置；每个产物过 `node --check` | `packages/driver-<name>/lib/*.js` | 未给名字（usage，退出 2）；`package.json#name` 不是 `@dsh-data-center/driver-<name>`；esbuild 失败；产物语法检查失败 |
| [build.mjs](../../scripts/build.mjs) | `npm run build` | 顺序：`build-sdk` → `generate-api --check` → 每个 DriverPack → 核心 Host（`index`、`tools`）→ Client shell → 五个按需 chunk → 写 `build-report.json`；Client 产物校验 banner / footer 契约 | `packages/data-center/lib/{index,tools,client,client.workbench,client.settings,client.editor,client.result-edit,client.i18n-en}.js`、`build-report.json` | 生成的 RPC 绑定过期；任一驱动失败；Client banner / footer 不匹配 |
| [generate-api.mjs](../../scripts/generate-api.mjs) | `node --no-warnings scripts/generate-api.mjs [--check]` | 从 `packages/data-center/src/shared/api.ts` 的 `ROUTES` 生成 Host 侧 `host/remote/generated-controller.ts`（`DatabaseController`，每个路由一个方法，流式路由加 `signal: AbortSignal`）与 Client 侧 `client/generated-api.ts`（descriptor、`DatabaseApi` 类型、`createDatabaseApi` 代理）；`--check` 只比对不写 | 两个生成文件，已提交进仓库 | `--check`：`generated source is stale: <path> (run npm run generate)` |
| [build-bridge.mjs](../../scripts/build-bridge.mjs) | `npm run build:bridge` / `npm run check:bridge`（`npm run check` 的最后一步） | 无参数：用 JDK（`JAVA_HOME`，否则 `PATH` 上的 `javac`）以 `--release 11` 编译桥源码，脚本自己写 zip（stored 条目 + CRC-32），manifest 带 `Main-Class`、`Jdbc-Bridge-Version: 2` 与源码 / 类文件 SHA-256，并写 `SOURCES.sha256`；`--check` 不需要 JDK：校验 `SOURCES.sha256` 与当前源码哈希一致、jar 可读、manifest 字段、类列表（含 `Bridge.class` 与 `Json.class`）与类字节 | `packages/driver-jdbc/bridge/dc-jdbc-bridge.jar` + `SOURCES.sha256` | build：找不到 JDK（`set JAVA_HOME or put javac on PATH`）或 `javac` 失败；check：源码哈希变了（`run npm run build:bridge and commit the jar`）、jar 缺失 / 损坏、manifest 或类字节与记录不符 |
| [gen-standard-preset.mjs](../../scripts/gen-standard-preset.mjs) | `node scripts/gen-standard-preset.mjs [--check]` | 从安装目录的 `dsh-web-app/presets/standard.patch.yml` 生成 `host/preset/standard-template.ts`（去掉 `persona` 行，其余逐字保留，`!!js` 标量保留 Loader 形式 `{ __jsExpr }`）；`--check` 在内存里重新生成并逐字节比对；找不到安装时打印 skip 并退出 0 | `packages/data-center/src/host/preset/standard-template.ts` | `--check`：模板过期；Standard 预设布局不是 `preset-standard` / `standard` / `plugins[]` 或没有恰好一行 `persona` 时抛错 |
| [check-preset-drift.mjs](../../scripts/check-preset-drift.mjs) | `npm run check:preset-drift` | 第一步调 `gen-standard-preset.mjs --check`；第二步核对 `shared/preset-capabilities.ts` 的 11 个开关：每行恰好归一个开关、没有开关指向模板里已不存在的行、没有无主行 | 无 | 模板漂移；行被两个开关同时声明；开关命名了不存在的行；Standard 行不属于任何开关 |
| [check-architecture.mjs](../../scripts/check-architecture.mjs) | `npm run check`（第一步） | 剥注释后按 R1–R20 扫描源码文本，同时跑 `generate-api --check` 并读已构建的 `lib/index.js` 核对 `DatabaseController` 参数名 | 无 | 任一规则违反；`lib/index.js` 缺失（先 build） |
| [check-manifest.mjs](../../scripts/check-manifest.mjs) | `npm run check`（第二步） | 核对每个包的 `package.json`：`name` / `version`、`exports` 指向存在的已构建文件（不得指向 `./src/`）、`files` 条目存在、`dsh.bundle.patch` 存在且插入本包名；每个 DriverPack 的 `cordis.patch.yml` 含 `dc-driver-` 行、`lib/driver.js` 与声明的额外入口已构建；全家桶 `packages/bundle-all` 另有自己的契约——patch 插入的行必须恰好是核心行加每个驱动自己 patch 里的行（id 与包名一致），每个被插入的包都在 `dependencies` 里以该包当前版本精确声明，`engines.dsh` 与核心相同，`locale/{zh,en}.json` 含 `meta`、`docs/DETAIL.md` 存在；`locale/{zh,en}.json` 含 `meta`；`packages/data-center/docs/DETAIL.md` 存在；Client shell 与 chunk 的 banner / footer 契约且不引用 Host 专属包；体积预算（见下） | 无 | 任一项不符；超过硬预算 |
| [check-docs.mjs](../../scripts/check-docs.mjs) | `npm run check:docs` | 文档门，见下文「文档门 check:docs」 | 无 | 版本不一致、过期声明、断链、DETAIL 或支持矩阵缺关键句 |
| [stage.mjs](../../scripts/stage.mjs) | `npm run stage`（= `build` + `stage`） | 把核心、每个 DriverPack 与全家桶的 `files` 条目镜像到 `stage/`：只写字节有变化的文件（运行中的 DSH 在 Windows 上可能占着未变的 sidecar JAR），删除构建不再产出的顶层条目，但保留每个 `files` 条目的顶层目录（`docs/DETAIL.md` 保住 `docs`），并在末尾断言每个 `files` 条目确实存在于产物里；staged `package.json` 去掉 `@dsh-data-center/driver-sdk` 与 `@dsh-data-center/database-kit` 工作区依赖（都已编进每个 Host bundle）；根目录 `LICENSE` 与包内 `README.md` 一并镜像（npm 会把它们收进 tarball）；全家桶目录下再建 `node_modules/<包名>` junction 指向兄弟 stage 目录（只在 `stage/` 内部指向），重现 pnpm 安装后的依赖形状 | `stage/dsh-data-center`、`stage/dsh-data-center-driver-{jdbc,mysql,oceanbase,oracle,postgres,sqlite}`、`stage/dsh-data-center-all`，各含 `LICENSE` | `files` 条目缺失（先 build）；全家桶的某个依赖没有对应的 staged 包；`node_modules/` 下本该是 junction 的位置是真实目录；staging 后某个 `files` 条目不在产物里 |
| [market-index.mjs](../../scripts/market-index.mjs) | `npm run market:index`（`--offline` 不访问 npm） | 从全家桶、核心与每个 DriverPack 的 `package.json` 与 `locale` meta 生成 Discover 页的 format-1 索引 `market/index.json`，图标拷到 `market/icons/`，版本与 `publishTimestamp` 来自 `npm view <name> time`；写完用桌面版自带的 `@deepseek-ai/dsh-plugin-market-index` 校验（普通 Node 读不到 `app.asar` 时用 `DSH_NODE_EXECUTABLE` 重跑自己，找不到安装则 skipped） | `market/index.json`、`market/icons/*.svg` | `npm view` 失败；索引无效（带 JSON 路径） |
| [publish.mjs](../../scripts/publish.mjs) | `npm run publish`（`--dry-run` 不需要登录） | 先跑 `stage.mjs`，再按「核心 → 每个 DriverPack → 全家桶」的顺序在各自 `stage/` 目录里 `npm publish`（继承终端，浏览器 2FA 可用）；每个包先 `npm view <name>@<version>`，已发布则跳过，失败即停 | npm 上的八个包 | staging 失败；某个 `npm publish` 非零退出（重跑同一命令从断点继续） |
| [packages.mjs](../../scripts/packages.mjs) | — | `discoverDriverDirs()`：`packages/` 下以 `driver-` 开头、排除 `driver-sdk` 的目录名排序；`discoverDrivers()`：去掉前缀 | — | — |

## 构建顺序与产物

`npm run build` 的顺序固定，每一步独立可复现：

1. **SDK**：`build-sdk.mjs` 清空并重建 `packages/driver-sdk/lib`。
2. **生成物核对**：`generate-api.mjs --check`。生成的 RPC 绑定是提交进仓库的源文件，`shared/api.ts` 改了而没跑 `npm run generate` 就在这一步失败。
3. **DriverPacks**：`discoverDrivers()` 发现的每个 `packages/driver-*` 各跑一次 `build-driver.mjs`；核心脚本不点名任何驱动，新包不需要改脚本。
4. **核心 Host**：esbuild `platform: node`，`@deepseek-ai/*` 与 `zod` 外置，入口 `src/host/index.ts` → `lib/index.js`、`src/host/tools.ts` → `lib/tools.js`，banner 注入 `createRequire` 垫片。
5. **核心 Client**：esbuild `format: cjs`、`platform: browser`、minify，`react` / `react-dom` 外置。`src/client/index.tsx` → `lib/client.js`（外壳），四个懒加载入口 → `client.{workbench,settings,editor,i18n-en}.js`。每个产物以 `window.__ModuleLoader__.load({ id: "dsh-data-center", … })` 开头、以 `return module.exports; } });` 结尾；外壳还暴露 `globalThis.__dshDataCenterRequire`，chunk 经 scope 内的 `require.async("./client.<name>.js")` 加载，URL 由 DSH 模块系统管理。
6. **报告**：`build-report.json` 记录每个 `lib/*.js` 的字节数与 Client 产物按来源包的字节归因（`clientAttribution`）；它只供预算与文档消费，不影响运行时。

## Client 分块预算

`check-manifest.mjs` 对下表每个产物做硬预算 / 警告线检查：超过 `hard` 即失败，超过 `warn` 只打印警告。数值与 [build-report.json](../../build-report.json) 的当前值对照：

| 产物 | 硬预算 | 警告线 | 当前字节 |
|---|---:|---:|---:|
| `lib/client.js`（ModuleLoader 外壳 + 槽位入口） | 136 KiB | 124 KiB | 84,943 |
| `lib/client.workbench.js` | 416 KiB | 400 KiB | 395,997 |
| `lib/client.settings.js`（五个设置弹框 + JDBC 配置） | 112 KiB | 100 KiB | 96,426 |
| `lib/client.editor.js`（CodeMirror） | 512 KiB | 480 KiB | 482,734 |
| `lib/client.result-edit.js`（结果集单行编辑） | 64 KiB | 48 KiB | 35,275 |
| `lib/client.i18n-en.js` | 136 KiB | 128 KiB | 126,098 |
| `lib/index.js`（核心 Host） | 3,200 KiB | 3,000 KiB | 702,700 |
| `lib/tools.js`（`db_*` 工具入口） | 160 KiB | 128 KiB | 92,955 |

每个 DriverPack 在自己的 `package.json#dshDataCenter.budgetBytes` 声明预算（字节，`warn ≤ hard` 的整数），`check-manifest.mjs` 汇总后一并检查：

| DriverPack 产物 | 硬预算 | 警告线 | 当前字节 |
|---|---:|---:|---:|
| `driver-mysql/lib/driver.js` | 4,194,304 | 3,584,000 | 1,754,747 |
| `driver-oceanbase/lib/driver.js` | 4,194,304 | 3,584,000 | 1,764,389 |
| `driver-postgres/lib/driver.js` | 2,097,152 | 1,638,400 | 430,684 |
| `driver-sqlite/lib/driver.js` | 524,288 | 393,216 | 180,849 |
| `driver-sqlite/lib/sqlite-runner.js` | 131,072 | 98,304 | 88,917 |
| `driver-oracle/lib/driver.js` | 8,388,608 | 7,340,032 | 1,317,222 |
| `driver-jdbc/lib/driver.js` | 2,097,152 | 1,572,864 | 488,279 |

三个原生包的 `knowledge.js` 入口没有单独预算，只出现在 `build-report.json` 里。「当前字节」是写本页时 `build-report.json` 的值，下次构建会变。

## 架构检查

`check-architecture.mjs` 的规则正文（R1–R20、R6b 及各自例外）在 [开发概览 · 包边界](./README.md#包边界检查器强制)。它读源码文本而非 bundle，唯一例外是 R10 读 `lib/index.js` 核对 `DatabaseController` 的参数名：DSH 网关从打包后的方法文本推导参数名，压缩器改名会让挂载成功但首个 RPC 调用失败。

## 文档门 check:docs

`npm run check:docs` 只对「当前契约」文档生效；带日期的设计稿是历史记录，不在范围。它检查：

| 检查 | 规则 | 失败信息 |
|---|---|---|
| 版本一致 | 根 `package.json` 与 `packages/data-center/package.json` 的 `version` 相等 | `package versions differ: root …, core …` |
| 无开发后缀 | `version` 不以 `-vN` 结尾 | `release version still contains a development suffix: …` |
| 当前文档存在且无过期声明 | 覆盖 `docs/` 下所有当前页面（排除 `docs/design/` 与 `docs/verification/records/`）以及根 README、`DETAIL.md`、各包 README / 指南；不得出现带 `-v2` 开发后缀的旧版本号、Driver API 的 v2 表述、`apiVersion` 为 2 的表述、旧的布尔 `TransactionStatus`、`history` 域仍是记录版本 1 的旧说法 | `missing current document: …` / `stale <label>` |
| 相对链接可解析 | 每个 Markdown 链接（去掉 `#` 与 `?`，解码百分号）相对所在文件存在；`scheme:` 与 `#` 开头的跳过 | `broken local link … -> …` |
| DETAIL 两遍门 | `packages/data-center/docs/DETAIL.md` 同时含 `verify:release` 与 `twice` | `… release verification must document the two-pass leak/flake gate` |
| 支持矩阵历史域 | [支持矩阵](../drivers/support-matrix.md) 的 `dsh_data_center_history` 行同时写版本 2、`schemaVersion: 2` 与 `backup-and-skip` | `support matrix: history domain must be version 2 …` |

## 预设模板漂移

`database-dba` 预设的 Standard 行来自安装目录的 `dsh-web-app/presets/standard.patch.yml`，由 `gen-standard-preset.mjs` 生成为 TS 模板 [`standard-template.ts`](../../packages/data-center/src/host/preset/standard-template.ts)，并记录来源版本 `STANDARD_TEMPLATE_SOURCE`（当前 `dsh-web-app@0.4.0-rc.1 presets/standard.patch.yml`）。

脚本这样定位安装目录：

1. 读 `DSH_INSTALL_DIR`，Standard 预设路径是 `resolve(DSH_INSTALL_DIR, '..', 'dsh-web-app', 'presets', 'standard.patch.yml')`。
2. 路径未设或文件不可读时，若 `DSH_NODE_EXECUTABLE` 已设且当前不在 Electron 里，脚本用 `DSH_NODE_EXECUTABLE` 以 `ELECTRON_RUN_AS_NODE=1` 重新运行自己：桌面版安装位于 `app.asar` 内，普通 Node 读不到，DSH 运行时能读。
3. 仍然找不到就打印 `gen-standard-preset: skipped (DSH_INSTALL_DIR is not set | Standard preset not readable at …)` 并退出 0，仓库外的构建照常通过。

找到后用安装目录自己的 `yaml` 包解析（`createRequire(<DSH_INSTALL_DIR>/../../package.json)`），`!!js` 标量保留 Loader 序列化形式 `{ __jsExpr }`；校验第一条 `insert` 的 `id` 是 `preset-standard`、`config.id` 是 `standard`、`plugins` 是数组，去掉恰好一行 `persona`（DBA 人设替代它），其余行逐字写入 `STANDARD_ROWS`，版本取 `dsh-web-app/package.json`。

`npm run check:preset-drift` 做两件事：

- 调 `gen-standard-preset.mjs --check`：提交的模板必须与重新生成的结果字节相等。
- 核对 [`shared/preset-capabilities.ts`](../../packages/data-center/src/shared/preset-capabilities.ts) 的 11 个能力开关与 `STANDARD_ROWS` 的对应关系——每行恰好归一个开关：一行被两个开关声明、开关命名了模板里已没有的行、或 Standard 行不属于任何开关，都报 problem。

两步在找不到 DSH 安装时都跳过（退出 0）。升级 DSH 后先 `DSH_INSTALL_DIR=<安装目录> node scripts/gen-standard-preset.mjs` 再跑 `check:preset-drift`，见 [DSH 版本兼容](./compatibility.md)。

## JDBC 桥 jar

JDBC 桥是零依赖 Java，源码在 `packages/driver-jdbc/bridge/dev/dsh/datacenter/jdbc/*.java`，提交的 jar 是 `packages/driver-jdbc/bridge/dc-jdbc-bridge.jar`，旁边的 `SOURCES.sha256` 记两行：源码哈希与类文件哈希。

| 命令 | 需要 JDK | 做什么 |
|---|---|---|
| `npm run build:bridge` | 是（`JAVA_HOME`，否则 `PATH` 上的 `javac`） | `javac --release 11 -encoding UTF-8` 编译到临时目录；脚本自己写 zip（manifest 在最前、stored 条目、真实 CRC-32，不依赖 `jar` 工具）；manifest 含 `Main-Class: dev.dsh.datacenter.jdbc.Bridge`、`Jdbc-Bridge-Version: 2`、`Jdbc-Bridge-Sources-Sha256`、`Jdbc-Bridge-Classes-Sha256`；写 `SOURCES.sha256` |
| `npm run check:bridge`（`npm run check` 的最后一步） | 否 | 读 `SOURCES.sha256` 对比当前源码哈希；直接解析 jar 的中央目录，校验每个条目 stored、CRC 正确、无重复；核对 manifest 字段、类列表含 `Bridge.class` 与 `Json.class`、所有类在 `dev/dsh/datacenter/jdbc/` 下且以 `CAFEBABE` 开头 |

改了 `.java` 之后必须 `npm run build:bridge` 并把新 jar 与 `SOURCES.sha256` 一起提交，否则 `npm run check` 失败并提示：`the bridge sources changed since the jar was built (<旧哈希前 12 位> -> <新哈希前 12 位>); run npm run build:bridge and commit the jar`。桥的运行时设计见 [JDBC 桥](../drivers/jdbc-bridge.md)。

## stage 与安装

`npm run stage` 先 `build`，再把 `packages/data-center`、每个 DriverPack 与全家桶 `packages/bundle-all` 的 `files` 条目镜像到 `stage/`。它只写字节变化的文件（运行中的 DSH 在 Windows 上可能占着未变的 sidecar JAR），删除构建不再产出的文件，并且从不触碰任何 DSH profile。全家桶没有自己的构建产物，stage 为它在 `stage/dsh-data-center-all/node_modules/` 下建七个 junction 指向兄弟 stage 目录（只在 `stage/` 内部指向），与 pnpm 从 npm 安装后的兄弟包布局一致，DSH 因此能从全家桶自己的目录解析出它插入的七行。按 [安装](../user/install.md) 用本地路径把 `stage/dsh-data-center*` 装进 profile 时，DSH 建的是链接（junction）：之后再跑 `npm run stage`，产物原地更新——Host 侧改动要重启 dsh，纯 Client 改动刷新页面即可。

## verify 与 verify:release

| 命令 | 内容 |
|---|---|
| `npm run verify` | `build` → `typecheck` → `test` → `check` |
| `npm run verify:release` | `check:release-env`（四个真库 URL 必填，缺则失败）→ [`verify-release.mjs`](../../scripts/verify-release.mjs)（两轮 `verify` + `check:docs` + `test:e2e:browser`） |

完整流程与记录方式见 [发布验证流程](../verification/release-verification.md)。

## 相关页面

- [开发概览](./README.md)
- [测试](./testing.md)
- [DSH 版本兼容](./compatibility.md)
- [JDBC 桥](../drivers/jdbc-bridge.md)
- [安装](../user/install.md)
- [发布验证流程](../verification/release-verification.md)
