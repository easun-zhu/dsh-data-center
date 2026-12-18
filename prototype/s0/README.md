# S0 集成尖刺（prototype/s0）

对应 [总体设计 §15](../../docs/数据库管理插件-总体设计.md) 的 S0 清单，结果记录在 [S0 验证记录](../../docs/数据库管理插件-S0验证记录.md)。这里**不是产品源码**：驱动冒烟用例、一次性探针和"用 DSH 自己的 Electron 跑脚本"的启动器。

```text
prototype/s0/
  package.json                 mysql2 / pg / oracledb（都是纯 JS，含 oracledb Thin）
  smoke/
    helpers.ts                 环境变量、可达性探测、URL 解析
    capability-probe.ts        @@sql_mode / standard_conforming_strings → stringEscapes（M0 适配器候选）
    boundary-cases.ts          切分器 vs 服务器语句边界的一致性断言
    s5-mysql.test.ts           MySQL 8.4 + 5.7（下限门禁）
    s5-postgres.test.ts        PostgreSQL 14 + 17
    s5-sqlite.test.ts          node:sqlite，子进程运行器（取消 = 杀进程）
    s5-oceanbase.test.ts       OceanBase CE MySQL 模式
    s5-oracle.test.ts          oracledb Thin（在系统 Node 和 DSH Electron 下各跑一遍）
    sqlite/                    sqlite-process-client.ts / sqlite-runner.ts
  scripts/
    electron-node.ps1          用 DSH 的 Electron（ELECTRON_RUN_AS_NODE=1）运行任意 node 参数
    dsh-ls.cjs                 列出 DSH 安装里与 S0 相关的包（ASAR 内，须经 electron-node.ps1）
    dsh-dir.cjs                列 ASAR 内某个包的目录：dsh-dir.cjs <pkg> src\client
    dsh-read.cjs               按 行号范围读 ASAR 内源码：dsh-read.cjs <pkg> <相对 src 的路径> [from] [to]
    dsh-grep.cjs               在 ASAR 内某个文件里找字面量：dsh-grep.cjs <pkg> <相对包根的路径> <term>
    dsh-grep-pkg.cjs           在 ASAR 内一个包的全部 .ts/.tsx 里找字面量
    dsh-grep-all.cjs           在所有包里找字面量（含 .css），可加过滤正则：dsh-grep-all.cjs <term> [max] [filter]
    session-log-events.cjs     读落盘的 session.v4.jsonl.zstd（每条 append 一个 zstd 帧），按事件类型正则列出：
                               node session-log-events.cjs <会话目录> "command/|approval/" [max] [data-regex]
    session-log-inspect.cjs    看会话日志容器：帧数、解压大小、首尾行
    probe-*.mjs                一次性探针，保留作为结论证据
```

会话日志在 `%USERPROFILE%\.dsh\sessions\<workspace-key>\<session-id>\session.v4.jsonl.zstd`；Node 24 自带 `zlib.zstdDecompressSync`，流式解码器在第一帧就停，所以要逐帧解。

## 测试环境（Docker Desktop）

```powershell
docker run -d --name dc-mysql84 -p 3308:3306 -e MYSQL_ROOT_PASSWORD=root mysql:8.4
docker run -d --name dc-mysql57 -p 3307:3306 -e MYSQL_ROOT_PASSWORD=root mysql:5.7
docker run -d --name dc-pg14   -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:14
docker run -d --name dc-pg17   -p 5433:5432 -e POSTGRES_PASSWORD=postgres postgres:17
docker run -d --name dc-oracle -p 1521:1521 -e ORACLE_PASSWORD=oracle -e APP_USER=dc -e APP_USER_PASSWORD=dc gvenzl/oracle-free:23-slim
docker run -d --name dc-ob     -p 2881:2881 -e OB_CLUSTER_NAME=dcob oceanbase/oceanbase-ce:latest   # 首次启动约 2 分钟，自带 MySQL 模式租户 test（root@test，空口令）
```

Docker Hub 直连不通时用镜像源再打标签：`docker.m.daocloud.io/library/postgres:14`、`docker.1panel.live/oceanbase/oceanbase-ce:latest`。

Oracle 要等日志出现 `DATABASE IS READY TO USE!`；OceanBase 要等 `boot success!`。

目标可用环境变量覆盖：`DC_MYSQL_URL`、`DC_MYSQL57_URL`、`DC_PG14_URL`、`DC_PG17_URL`、`DC_ORACLE_URL`（`oracle://user:pass@host:1521/service`）、`DC_OB_URL`。

## 运行

```powershell
npm install
npm run test:smoke             # node --test smoke/*.test.ts（系统 Node）
npm run test:smoke:electron    # 同一套用例，用 DSH 的 Electron 跑（Host 真实运行时，ABI 149）
```

不可达的服务器会 `skip`，所以没有容器的机器上也能跑绿；要确认真的跑了，看输出里的 `ℹ skipped 0`。

## 对 preflight 的依赖

`smoke/` 直接 import `../../preflight/src/host/domain/*.ts` 的切分器与版本门禁（`analyzeSql`、`isSupportedVersion`、`requireProduct`、`DomainError`），用真实服务器复核它们的判断。

## 尖刺包 `spike-bundle/`（S1–S3）

一个真实的双面 bundle `dsh-data-center-s0-spike`，装进当前 DSH profile 验证 Remote、main 面板内嵌会话、子路径工具入口与预设：

```text
spike-bundle/
  package.json          dsh.bundle.patch + dsh.client（platform web）；exports . / ./client / ./tools
  cordis.patch.yml      行 dc-spike（Host 半）+ preset-dba-spike（只挂 ./tools 的预设）
  src/service.ts        TypertRemoteService：@Remote ping / report / refuse，@Remote({mode:'stream'}) watch；S4 的 storage domain 策略（policy / setPolicy / prepare / probeNonOwner）；S2 的工作台会话记录（recordWorkbench / workbench）；S7 的 `/db` 命令（Host 作用域）
  src/tools.ts          子路径工具入口（DBA 预设内）：db_spike_ping / db_spike_ask（审批探针）/ db_spike_target（读 /db 绑定）
  src/client/index.tsx  手写 Remote 贡献 + $mount、S1 探针、S4 策略探针、侧栏入口、main 面板（root 工厂 + session 子槽内嵌会话，默认 dba-spike 预设、记录并 retain 工作台会话）、settings.section 自绘表单
  scripts/build-*.mjs   esbuild：Host ESM（包全 external），Client CJS 包进 window.__ModuleLoader__.load 契约
```

```powershell
cd spike-bundle; npm install; npm run build
# 然后用 plugin_manager：remove_bundle dsh-data-center-s0-spike → install_bundle <本目录绝对路径>（Host 行改动需要重装；client.js 由 Client HMR 自动重载）
```

证据文件：`~/.dsh-data-center-s0/spike.log`（Host 与浏览器两侧的探针结果都写在这里）。
