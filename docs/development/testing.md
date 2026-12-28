# 测试

本页说明这个仓库的测试怎么跑、各文件属于哪一类、真库矩阵由哪些环境变量门控，以及写新测试要遵守的约定。测试框架是 Node 内置的 `node:test`，直接以 `--experimental-strip-types` 运行 `.ts`，不依赖 Jest / Vitest / Playwright / Puppeteer。

## 怎么跑

```bash
npm test
# 等价于
node --no-warnings --test --experimental-strip-types --test-timeout=30000 "test/**/*.test.ts"
```

- 默认 `npm test` 不需要任何真实数据库、JDK 或浏览器：真库、JDBC 桥、E2E 用例在条件不满足时显式 skip，skip 原因写明缺哪个变量。
- glob 只匹配 `*.test.ts`，所以 `test/e2e/browser-e2e.ts`、`test/helpers/*` 与 `test/drivers/*-samples.ts` 不在默认范围内。
- 单文件超时 30 s。

只跑一个文件：

```bash
node --no-warnings --test --experimental-strip-types test/runtime-lifecycle.test.ts
```

浏览器 E2E（先 `npm run build`，超时 90 s；需要本机有 Chrome / Edge）：

```bash
npm run test:e2e:browser
```

## 测试地图

| 文件 | 类别 | 依赖 | 说明 |
|---|---|---|---|
| `test/client-*.test.ts`、`catalog-service`、`control-plane`、`control-watch`、`repositories`、`tasks`、`task-publication`、`terminal-publication`、`edit-client`、`credentials`、`scripts-service`、`feature-modules` 等 | 单元 | 无 | Client store 与纯函数、Host 应用服务与仓储（内存存储域）、outbox 终态发布 |
| `test/sdk-*.test.ts`、`cell-values`、`plan-normalization`、`tool-presentation` | SDK 单元 | 无 | `@dsh-data-center/driver-sdk` 的 wire / cells / runtime 纯工具与工具卡展示 |
| `test/runtime-lifecycle`、`runtime-deadlines`、`runtime-scheduler`、`runtime-ownership`、`runtime-sessions`、`runtime-connection-sessions`、`runtime-lease-signal`、`runtime-error-kinds`、`runtime-transaction-status`、`runtime-multi-result`、`runtime-lexical-gate`、`runtime-config-service`、`runtime-smoke`（均为 `.test.ts`） | 运行时故障注入 | 假驱动 + 内存存储 + 虚拟时间 | 提前退流、取消宽限、超时、事务 FIFO、结果续取、所有权与租约信号、错误分类、多结果集 |
| `test/runtime-fault-matrix.test.ts`、`test/runtime-contract.test.ts` | 运行时故障注入 | 同上 | 驱动返回违反 schema 的 wire 值、驱动分类器损坏；状态机与所有权契约（每条都是一次审查发现被违反过的规则） |
| `test/runtime-generations.test.ts` | 运行时 | 同上 | generation 失效：改连接 / 凭据 / 驱动后旧审批、预览与续取失效 |
| `test/runtime-longrun.test.ts` | 长跑回归 | 同上 | 数百轮准入 / 游标 / 导出任务 / 产物配额竞争后账本归零；`WorkScheduler` 不残留分组与定时器 |
| `test/query-rules.test.ts` | 规则 | 无 | 钉住共用切分器（`@dsh-data-center/driver-sdk/sql`）与语句分类 |
| `test/edit.test.ts` | 规则 | 无 | 表数据编辑的乐观并发：零影响行报 `database/edit-conflict` 并整体回滚 |
| `test/agent-tools.test.ts`、`test/host-agent-tools-mount.test.ts`、`test/host-preset-capabilities.test.ts` | AI 工具 | 假驱动 | 四个 `db_*` 工具的结果有界、审批门端到端、`agent/created` 时按预设挂工具、能力开关到预设行 |
| `test/remote-receiver.test.ts` | 契约 | 无 | 守护 cordis Proxy `this`：Remote 方法经 shadow Proxy 调用，`#private` 会触发 V8 品牌检查 |
| `test/third-party-driver.test.ts`、`test/external-driver*.test.ts`、`test/driver-jdbc.test.ts` | 驱动加载 | 无 | 外置 `node-pack` 的只读预检 / ticket / 快照、`driver-jdbc` 的 manifest 与预设 |
| `test/drivers/*.test.ts` + `*-samples.ts` | DriverPack 合约 | 无（SQLite 用真实 `node:sqlite` runner 子进程） | 每个包接入 SDK 的 `runContractSuite`：声明的每个能力必须有对应 facet，probe / outcome / catalog / plan 的返回值逐项 zod 校验；错误样本与词法样本 |
| `test/jdbc-jvm.test.ts`、`test/jdbc-session.test.ts`、`test/jdbc-settings.test.ts`、`test/jdbc-mysql-knowledge.test.ts` | JDBC | 假桥接进程 | `JvmManager` 分组与关闭、`JdbcSession`、Host 注册表（ticket / 快照 / 重放 / 卸载）、MySQL 知识入口复用 |
| `test/jdbc-bridge.test.ts` | JDBC 真桥 | JDK ≥ 11 + H2 | 提交的 jar 在本机 JDK 上跑 H2 内存库走通真实链路；H2 `2.3.232` 首次从 Maven Central 下载到 `node_modules/.cache/dsh-dc/h2.jar`（校验 SHA-256）；无 JDK / 无网时 skip |
| `test/client-i18n.test.ts`、`test/client-i18n-coverage.test.ts` | i18n | 无 | locale JSON 与每个 `t('…')` 源句都有英文词条 |
| `test/integration/*.integration.test.ts` | 真库矩阵 | `DC_*_URL` | 见下文「真库矩阵」 |
| `test/e2e/browser-e2e.ts`（+ `*-harness.tsx`、`result-source-harness.ts`） | 浏览器 E2E | 本机 Chrome / Edge | 见下文「浏览器 E2E」 |

### 浏览器 E2E

`test/e2e/browser-e2e.ts` 不引入 Playwright / Puppeteer：用 Node 内置 `WebSocket` 直连本机无头 Chrome / Edge 的 DevTools 协议，由各 harness（`browser-harness.tsx`、`grid-harness.tsx`、`settings-harness.tsx`、`result-pane-harness.tsx`、`workbench-parts-harness.tsx`）在 `window` 上报告结果。浏览器可执行文件按顺序探测：`DC_E2E_BROWSER` → `CHROME_PATH` → Windows 常见的 Chrome / Edge 安装路径 → Linux / macOS 常见路径；一个都没有时显式 skip（`no Chromium/Edge executable found; set DC_E2E_BROWSER to run the browser E2E`）。

它验证的内容：

- shell 测试按 dsh 真实路由形态服务真实构建产物 `lib/client.js` + `lib/client.*.js`：DSH 把 shell 注册进带版本的 combo URL，包内 chunk 只在 `/plugins/dsh-data-center/client.<name>.js?rev=<artifact revision>` 提供；Client 经 scope 内的 `require.async` 加载 chunk，不从 `document.currentScript` 猜 URL。
- `i18n-en`、`workbench`、`editor` 按需拉取，真实 Workbench + CodeMirror 渲染；结果区在新标签隐藏、运行尝试时打开、经自身按钮关闭。
- `watchControl` 从 0 开始，一次失效事件刷新连接列表，日志被逐出后的 gap 触发 resync 并从 `minSeq - 1` 续上。
- grid 测试从源码打包真实 `ResultGrid`，检查滚动后冻结列的几何；settings 测试驱动五个设置弹框（含语言切换后的英文限制项、12 个 AI 开关、驱动包加载 / 卸载、诊断轮询）；result-pane 测试检查计划标签的选中与关闭。

## 真库矩阵

真库用例都在 `test/integration/`，每个目标在对应变量未设置或为空时显式 skip，skip 原因写变量名（例如 `DC_PG17_URL is not set`）。URL 形式：`mysql://user:pass@host:port/db`、`postgres://user:pass@host:port/db`、`oracle://user:pass@host:port/service`；OceanBase MySQL 的租户写在用户名里，例如 `mysql://root@test@127.0.0.1:2881/test`（`root@test` 为用户名，租户为 `test`）。

| 环境变量 | 数据库 | 文件 |
|---|---|---|
| `DC_MYSQL_URL` | MySQL | `driver-matrix`、`mysql-matrix`、`jdbc-matrix` |
| `DC_PG14_URL` | PostgreSQL 14 | `driver-matrix` |
| `DC_PG17_URL` | PostgreSQL 17 | `driver-matrix`（PG 17 深矩阵只由它门控）、`jdbc-matrix` |
| `DC_ORACLE_URL` | Oracle | `driver-matrix`、`oracle-matrix`、`jdbc-matrix` |
| `DC_OB_URL` | OceanBase MySQL 直连 OBServer | `driver-matrix`、`oceanbase-native`、`oceanbase-jdbc` |
| `DC_OB_ODP_URL` | OceanBase MySQL 经 ODP | `oceanbase-native` |
| `DC_OB_CLUSTER` | ODP 集群路由名，未设时用 `obcluster` | `oceanbase-native` |
| `DC_JDBC_MYSQL_JAR` / `DC_JDBC_PG_JAR` / `DC_JDBC_ORACLE_JAR` | 厂商 JDBC JAR 路径 | `jdbc-matrix`；未设时查 `node_modules/.cache/dsh-dc/` 下的 `mysql-connector-j-8.4.0.jar`、`postgresql-42.7.4.jar`、`ojdbc11-23.5.0.24.07.jar` |
| `DC_OB_JDBC_JAR` | OceanBase Connector/J JAR 路径 | `oceanbase-jdbc`；未设时查 `node_modules/.cache/dsh-dc/oceanbase-client-2.4.18.jar` |

文件名均以 `.integration.test.ts` 结尾。`driver-matrix` 对原生目标跑 SDK 合约套件；`mysql-matrix`、`oracle-matrix` 与 PG 17 深矩阵按产品跑更深场景；`jdbc-matrix` 用提交的桥加厂商 JAR 走通 execute、CALL 多结果与 OUT、游标、事务、目录、计划、取消与会话管理；`oceanbase-native` 验证 `driver-oceanbase` 直连 OBServer 与经 ODP 的 `tenant#cluster` 路由；`oceanbase-jdbc` 对 OceanBase MySQL 模式用提交的桥、`oceanbase-client` 与 96 MB JVM 堆走通游标续取、目录 / 计划 / 编辑 / 事务 / 取消 / 会话管理以及 10 万行流式结果。JAR 因许可证不提交。`npm run verify:release` 要求前四个基础 URL 必须存在，缺则直接失败，见 [发布验证流程](../verification/release-verification.md)。

## 写新测试的约定

- **放哪里**：Host 运行时与应用服务放 `test/runtime-*.test.ts` 或按 feature 命名的 `test/<feature>.test.ts`；Client store / 纯函数放 `test/client-*.test.ts`；DriverPack 放该包的 `test/drivers/<driver>*.test.ts` 并接入 `runContractSuite`；需要真库放 `test/integration/<product>-matrix.integration.test.ts`。文件名以 `.test.ts` 结尾才会被默认 glob 匹配。
- **假驱动**：`createFakeDriver(productId, behavior)`（[`test/helpers/fake-driver.ts`](../../test/helpers/fake-driver.ts)）是一个 SQL 面很小的确定性 DriverPack，`FakeBehavior` 开关模拟慢查询（`slowMs`）、忽略取消（`ignoreCancel`）、失败（`failWith`）、挂起的关闭 / 提交 / 回滚 / 游标关闭 / 连接（`closeHangs`、`commitHangs`、`rollbackHangs`、`cursorCloseHangs`、`connectHangs`）、探测失败 / 挂起（`probeFail`、`probeHangs`），以及故障矩阵用的非法 wire 值（`invalidProbe`、`invalidOutcome`、`invalidChunk`、`invalidCatalog`、`invalidPlan`、`classifyThrows`、`classifyMalformed`）。
- **测试内核**：`createTestKernel({ behavior, productId, config, storage })`（[`test/helpers/kernel.ts`](../../test/helpers/kernel.ts)）返回 `{ kernel, catalog, storage, credentials, driver, config, dir, setRuntime, close }`——真实 `RuntimeKernel` + `MemoryStorageDomain` + `MemoryCredentialStore` + 假驱动；`config` 可以把定时器缩到毫秒，传入上一个已关闭内核的 `storage` 可以模拟 Host 重启。每个测试在 `try / finally` 里调 `close()`。
- **虚拟时间**：`createVirtualEnvironment()` / `VirtualClock` / `VirtualScheduler`（[`test/helpers/virtual-time.ts`](../../test/helpers/virtual-time.ts)）实现与 `DeadlineScheduler` 相同的 `RuntimeScheduler` 面，定时器只在测试推进时钟时触发；超时 / 宽限场景用它，不要真等。
- **显式 skip**：真库 / JDK / 浏览器类用例统一写成 `const SKIP = url === undefined || url === '' ? '<ENV> is not set' : false`，再 `test(name, { skip: SKIP }, …)`；不要静默返回。
- **JDBC 假桥**：[`test/helpers/fake-bridge.ts`](../../test/helpers/fake-bridge.ts) 是 Node 写的 `dc-jdbc-bridge` 替身（同一套 JSON lines 协议），`FAKE_BRIDGE_MODE` 选故障（`exit-on-hello`、`reject-url`、`hang-on-execute`），`FAKE_BRIDGE_LOG` 把 Host 发出的每一帧记到文件。
- **抖动预算**：默认 `npm test` 必须稳定；发布验证把全套跑两遍，第二遍抓定时器 / 监听器 / 会话泄漏与时序抖动，见 [发布验证流程](../verification/release-verification.md)。

## 相关页面

- [开发概览](./README.md)
- [构建与检查门](./build-and-checks.md)
- [发布验证流程](../verification/release-verification.md)
- [JDBC 桥](../drivers/jdbc-bridge.md)
- [支持矩阵](../drivers/support-matrix.md)
