# 支持的数据库与驱动包

本文列出 dsh-data-center 能连接的数据库产品、承载它们的 DriverPack、各自的连接字段与 TLS 语义，以及通过本地 JDBC jar 接入其它数据库的路径。读者是选型或安装驱动的你；每个能力的完整契约（limits、探测门禁、Config、RPC、存储）见 [支持矩阵](support-matrix.md)，新驱动的接入流程见 [DriverPack 接入指南](../../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md)。

## 目录

- [核心不打包数据库库](#核心不打包数据库库)
- [产品与驱动包](#产品与驱动包)
- [能力矩阵摘要](#能力矩阵摘要)
- [连接字段与 TLS](#连接字段与-tls)
- [通过 JDBC 接入](#通过-jdbc-接入)
- [接入一个新数据库](#接入一个新数据库)

## 核心不打包数据库库

核心 Host 只认 Driver SDK 的 manifest、能力声明与运行时 facet，不认识任何具体数据库产品，也不 import 任何驱动包。每个 DriverPack 只打包自己的数据库库，核心 bundle 里一个驱动都没有：

| 驱动包 | 打包的数据库库 |
|---|---|
| `driver-mysql` | `mysql2` |
| `driver-oceanbase` | `mysql2`，复用共享 MySQL 会话内核与 OceanBase 路由规则 |
| `driver-postgres` | `pg` + `pg-cursor`（命名 portal 续取） |
| `driver-oracle` | `oracledb`（Thin 模式） |
| `driver-sqlite` | 无；用 Node 内置 `node:sqlite`，经可杀死的 runner 子进程运行 |
| `driver-jdbc` | 零依赖 Java 桥 `bridge/dc-jdbc-bridge.jar`；厂商 JDBC jar 由你本地提供 |

只装你用的驱动即可。一个驱动都不装核心也能启动：连接列表照常可读，界面提示「需安装驱动」。

想一次装齐就用全家桶 `dsh-data-center-all`：它只含一份插入核心行与六个驱动行的 `cordis.patch.yml`，`dependencies` 精确钉住七个包的版本，一条 `dsh plugin add` 装完。它与「单装核心 + 驱动」二选一，见 [安装与启用](../user/install.md#装进-profile)。

## 产品与驱动包

| 驱动包 | 产品 id | 最低版本 | 连接方式 | 实现说明 |
|---|---|---|---|---|
| `driver-mysql` | `mysql` | 无硬性下限；实际执行计划需 ≥ 8.0.18 | MySQL 协议（`mysql2`） | [README](../../packages/driver-mysql/README.md) |
| `driver-oceanbase` | `oceanbase-mysql`（原生）；Oracle 模式使用 JDBC 预设 | OceanBase CE / 企业版；实际计划与超时由探针确认 | OBServer / ODP 的 MySQL 协议（`mysql2`） | [README](../../packages/driver-oceanbase/README.md) |
| `driver-postgres` | `postgres` | ≥ 12 | PostgreSQL 协议（`pg`） | [README](../../packages/driver-postgres/README.md) |
| `driver-sqlite` | `sqlite` | — | 文件 / `:memory:`，runner 子进程 | [README](../../packages/driver-sqlite/README.md) |
| `driver-oracle` | `oracle` | ≥ 12c | Oracle Thin / Easy Connect（`oracledb`） | [README](../../packages/driver-oracle/README.md) |
| `driver-jdbc` | 每个保存的 JDBC 配置一个产品（`familyId` = 数据库类型） | Java 11+ | 本地 JDBC jar，每个驱动组一个 JVM | [JDBC 桥内部](jdbc-bridge.md) |

前置：DeepSeek Harness `engines.dsh >=0.4.0-rc.1`；Node ≥ 24 仅构建需要；要用 JDBC 时另需 Java 11+（自动检测 `JAVA_HOME` → `PATH` → 常见安装目录，或在「驱动」弹框里指定）。

## 能力矩阵摘要

✅ 可用 · 🔍 可用但按版本 / 权限 / 只读模式探测门禁 · ❌ 不支持。完整契约（limits、`probe()` 门禁、TLS 取值）见 [支持矩阵 §1](support-matrix.md#产品--能力矩阵)。

| 能力 | MySQL / OceanBase-MySQL | PostgreSQL ≥ 12 | SQLite | Oracle ≥ 12c |
|---|---|---|---|---|
| 查询 · 取消 · 事务 | ✅ | ✅ | ✅（杀 runner 子进程） | ✅ |
| 结果续取 | ✅ offset | ✅ 游标（命名 portal） | ✅ 游标 | ✅ 游标 |
| 对象浏览 · DDL · 搜索 | ✅ | ✅ | ✅ | ✅ |
| 存储过程 / 函数 | 🔍 需 `SHOW_ROUTINE` | ✅ | ❌ | ✅ |
| 实际执行计划（界面「执行计划」） | 🔍 ≥ 8.0.18 | ✅ | — | 🔍 需 `V$` 目录可读 |
| 估计执行计划（AI `db_explain` 默认） | ✅ `EXPLAIN FORMAT=JSON` | ✅ | — | 🔍 需 `PLAN_TABLE` 可读 |
| 服务器会话列表 / 结束 | ✅ | ✅ | ❌ | 🔍 需 `V$SESSION` / `ALTER SYSTEM` |
| 表数据编辑 | ✅ | ✅（json / xml 不参与比对） | ✅（`rowid`） | ✅（仅 text / bool 参与比对） |
| 会话级只读强制 | ✅ | ✅ | ✅ | 策略层 |
| 手动事务 limits | 4 档隔离 / 保存点 / 只读 | 3 档隔离 / 保存点 / 只读 | `serializable`，无保存点 | 2 档隔离 / 保存点 / 只读 / ROWID 编辑 |
| 会话取消 / 断开 | 两者 | 两者 | — | 仅断开（需 `ALTER SYSTEM` 权限） |

OceanBase Oracle 不在原生 Oracle 表中占列，只通过 OceanBase JDBC / Connector/J 预设连接；其目录、计划、类型和编辑知识来自共享 Oracle 内核。JDBC 连接的能力取决于兼容模式，见下文「通过 JDBC 接入」。

## 连接字段与 TLS

连接表单完全由驱动的 `ProductManifest.fields` 渲染，默认值不写死在界面里；密码只进 DSH credentials，不落连接记录。

| 产品 | 字段（`·` 分隔，括号为默认） | 秘密槽 | TLS 取值 |
|---|---|---|---|
| MySQL | `host` · `port`(3306) · `user` · `database`(可空) · `tls`(默认 `prefer`) | `password`（可选） | `disabled / prefer / require / verify-ca / verify-full` |
| OceanBase | `host` · `port`(可空：直连 2881 / ODP 2883) · `access` · `user` · `tenant` / `cluster` / `service`（按接入方式显示） · `database`(可空) · `tls`(默认 `disabled`) | `password`（可选） | `disabled / prefer / require / verify-ca / verify-full` |
| PostgreSQL | `host` · `port`(5432) · `user` · `database`(可空，默认按用户名) · `ssl`(默认 `disabled`) | `password`（可选） | `disabled / prefer / require / verify-full` |
| SQLite | `path`（`:memory:` 或文件）· `busyTimeoutMs` | 无 | 无 TLS |
| Oracle | `host` · `port`(1521) · `user` · `service`(必填) · `tls`(默认 `disabled`) | `password`（可选） | `disabled / prefer / require` |

MySQL 原生新建连接默认 `prefer`（优先 TLS、不校验证书，握手失败回退明文）；其他支持 TLS/SSL 的内置产品默认 `disabled`。生产或不可信网络请显式选择 `verify-full` / `require` 等模式。MySQL / OceanBase / PostgreSQL 另有 `sslCa / sslCert / sslKey`（PEM 路径），只在 TLS 未禁用时显示。TLS 语义统一 libpq：`require` 只加密不校验证书，`verify-ca` 校验证书链不校验主机名，`verify-full` 校验证书链与主机名（`sslCa` 留空用系统信任库）。OceanBase 的 `access` 显式选择直连 OBServer、ODP 集群、ODP SERVICE 或完整登录名，不从端口猜测；新建 / 编辑表单只显示当前接入方式需要的 `tenant` / `cluster` / `service` 输入框，见 [原生驱动说明](../../packages/driver-oceanbase/README.md)。目录、SQL 标签与 AI 绑定三处解析到同一个目标。

## 通过 JDBC 接入

在「驱动」弹框里指定本地 JDBC jar，即可接入一个数据库：内置的 MySQL / PostgreSQL / Oracle 以及 OceanBase（MySQL / Oracle 模式）可以附加 JDBC 连接方式（复用共享兼容内核的目录 / 计划 / 会话知识），自定义数据库（达梦、TiDB、Kingbase…）选一个兼容模式。OceanBase 用 `com.oceanbase.jdbc.Driver` 与 `jdbc:oceanbase://`，连接表单与原生包共用 `access + user + tenant/cluster/service` 模型和默认端口规则；Oracle 模式由 JDBC 提供完整协议与类型支持。jar 只读识别 → 信任后在一个用完即弃的 JVM 里测试加载 → 保存为普通驱动包。

| 能力 | 通用模式（任何 JDBC 驱动） | MySQL / PostgreSQL / Oracle / OceanBase 兼容或内置模式 |
|---|---|---|
| 查询 · 取消（`Statement.cancel()`）· 事务 / 保存点 · 游标续取 · 多结果集与 OUT 参数 | ✅ | ✅ |
| 对象浏览 · 搜索 · 例程 | 🔍 `DatabaseMetaData` | ✅ 复用原生包的目录 SQL（DDL、触发器、签名） |
| 执行计划 | — | 🔍 复用原生包（MySQL / PostgreSQL `EXPLAIN`、Oracle `DBMS_XPLAN`） |
| 服务器会话列表 / 结束 | — | ✅ 复用原生包 |
| 表数据编辑 | ✅ 主键 / 唯一键 | ✅ + 批量 INSERT |

取消走 `Statement.cancel()`：PostgreSQL 与 Oracle 上会话可继续使用；Connector/J 与 OceanBase Connector/J 开启服务器端游标（预设默认 `useCursorFetch=true`）时驱动可能关闭连接，本次会话如实报 `disconnect`，重连即可。Oracle 的 OUT 标量返回文本。OceanBase 两种模式都默认启用 `useCursorFetch=true` + `useServerPrepStmts=true`，Oracle 模式复用 OceanBase 专用 profile 并使用 `?` 位置绑定；共享桥接层在每笔托管事务后恢复物理连接的初始只读与隔离级别，并把 Connector/J Oracle 模式的专有数值、时区时间和 `ROWID` 类型映射到标准单元格。JDBC 预设同样默认关闭 TLS：MySQL `sslMode=DISABLED`、PostgreSQL `sslmode=disable`、OceanBase `useSSL=false`，Oracle Thin 使用明文 TCP URL；需要加密时在连接属性（Oracle 为 URL 协议）中显式开启。操作步骤见 [连接管理](../user/connections.md)；分组、信任链、JVM 生命周期与构建见 [JDBC 桥内部](jdbc-bridge.md)。

## 接入一个新数据库

新数据库 = 一个新的 DriverPack，核心零改动。流程与契约见 [DriverPack 接入指南](../../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md)：包骨架、manifest 每个字段、13 个能力 id、会话 / facet 契约、错误表、合约测试与构建安装步骤；配套一个受 typecheck 约束的最小示例 [`examples/minimal-driver.ts`](../../packages/driver-sdk/examples/minimal-driver.ts)。

- manifest（`DriverManifest` / `ProductManifest`）是连接表单、方言词法、能力声明的唯一来源；`apiVersion 3`，其它版本在注册时被拒。
- `query.execute` · `query.cancel` · `transaction.managed` 是必需能力；其余按产品声明，声明的每个能力都必须有对应 facet 并通过 `runContractSuite`。
- 产品差异只在 DriverPack：核心 Host 源码不得出现产品 id 或分支，也不得 import 具体驱动包。
- 首批驱动的实现说明可作为模板：[driver-mysql](../../packages/driver-mysql/README.md) · [driver-oceanbase](../../packages/driver-oceanbase/README.md) · [driver-postgres](../../packages/driver-postgres/README.md) · [driver-sqlite](../../packages/driver-sqlite/README.md) · [driver-oracle](../../packages/driver-oracle/README.md)。

## 相关页面

- [支持矩阵](support-matrix.md) — 产品 × 能力、limits、Config、RPC、存储
- [JDBC 桥内部](jdbc-bridge.md) — `driver-jdbc` 的信任链、JVM 与构建
- [连接管理](../user/connections.md) — 新建连接、TLS、导入导出、JDBC 操作步骤
- [设置](../user/settings.md) — 「驱动」弹框与运行限制
- [架构概览](../architecture/README.md) — DriverPack → Product → ProductRuntime
- [DriverPack 接入指南](../../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md) — 新驱动的完整契约
