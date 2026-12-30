# JDBC 桥内部

本文说明 `@dsh-data-center/driver-jdbc` 怎样把一个本地 JDBC jar 变成普通驱动包：它在核心里的定位、包结构、从只读识别到保存的信任链、每个驱动组一个 JVM 的生命周期、Java 运行时探测、预设与兼容模式、执行语义、桥的构建校验与测试。读者是维护者或 DriverPack 作者；在界面里接入一个 JDBC 驱动的操作步骤见 [连接管理](../user/connections.md)。设计决策的完整记录见 [JDBC 驱动接入设计记录](../design/2026-12-27-jdbc-driver-integration.md)。

## 目录

- [定位：普通 DriverPack](#定位普通-driverpack)
- [包结构](#包结构)
- [信任链](#信任链)
- [每个驱动组一个 JVM](#每个驱动组一个-jvm)
- [Java 运行时探测](#java-运行时探测)
- [预设与兼容模式](#预设与兼容模式)
- [执行语义](#执行语义)
- [构建与校验](#构建与校验)
- [测试](#测试)
- [预算](#预算)

## 定位：普通 DriverPack

核心 Host 源码里没有 `jdbc` 分支，也不 import 任何驱动包（架构规则 R2）。一个保存的 JDBC 配置在核心眼里只是 `source.kind === 'jdbc'` 的外置驱动包，经同一个 `DriverCatalog`、同一份连接表单、同一组 `db_*` 工具与结果管线工作。Java 相关的一切（读 jar、找 Java、起 JVM、会话）都在 `driver-jdbc` bundle 里；核心只编排：

| 侧 | 文件 | 职责 |
|---|---|---|
| 核心 Host | `packages/data-center/src/host/jdbc-slot.ts` | cordis 服务 `dataCenterJdbc`：`attach(provider)` / `current()` / `bind(registry)`。核心在 `apply` 里先建 slot、再开运行时内核，所以比内核早加载的 bundle 把 provider 排队，`bind` 时交给 `JdbcRegistry`；之后再 `attach` 立即转发。同一时刻只允许一个 provider，重复 attach 抛错 |
| 核心 Host | `packages/data-center/src/host/application/jdbc-drivers.ts` | `JdbcRegistry`：持久化配置、一次性识别 ticket、快照、把每个保存的驱动注册为外置包、重启重放、Java 设置。没有 provider 时视图照常渲染，只是 `providerInstalled: false` |
| 驱动包 | `packages/driver-jdbc/src/index.ts` | cordis 入口：`inject = ['dataCenterJdbc']`，`apply` 创建 `JdbcProvider` 并 attach 到 slot；dispose 时 detach 并 `shutdown()` 所有 JVM |
| 契约 | `packages/driver-sdk/src/jdbc.ts`（经 `driver-sdk/wire` 导出） | `JdbcProvider` / `JdbcDriverConfig` / `JavaSettings` 等 JSON-safe 类型，两侧都只依赖这一份 |

每条 JDBC 配置持久化在 `controlState.drivers`（`jdbc[]` 与 `java`），重启时 `replay()` 重新注册而不启动任何 JVM；jar 字节在信任之后发生变化（摘要或驱动类不一致）的配置标为「需要重新确认」、保持未注册，快照缺失或损坏的标为待修复、绝不从用户可变路径回填。

## 包结构

| 路径 | 作用 |
|---|---|
| `bridge/dev/dsh/datacenter/jdbc/Bridge.java` · `Json.java` | 零依赖 Java 桥：stdin / stdout 上的 JSON lines；`hello` 实例化恰好一个 `java.sql.Driver`（不走 `DriverManager`），每个会话调用它的 `connect(url, props)`；`BRIDGE_VERSION = "2"`，单帧上限 32 MiB |
| `bridge/dc-jdbc-bridge.jar` · `bridge/SOURCES.sha256` | 提交的构建产物与源码 / 类文件摘要；`npm run build:bridge` 重建 |
| `src/index.ts` · `src/provider.ts` | 入口与 `createJdbcProvider()`：`inspectJars` · `javaRuntime` · `testLoad` · `createContribution` · `jvms` · `javaChanged` · `driverRemoved` · `shutdown` |
| `src/jvm.ts` | `JvmManager`：分组键、启动参数、空闲退出、kill / forget / closeAll、「驱动」弹框的进程表 |
| `src/session.ts` | `JdbcSession`：execute / 游标续取 / 事务 / cancel / close，全部走桥的帧 |
| `src/adapters.ts` | 复用原生包知识：把桥的 `query` 帧包成 PostgreSQL / Oracle / MySQL facet 工厂需要的查询回调，绑定值转成桥的 `EncodedParam` |
| `src/presets.ts` | 数据：`generic` / `mysql` / `postgresql` / `oracle` / `oceanbase-mysql` / `oceanbase-oracle` 六个预设（URL 模板、端口、属性白名单与默认、驱动类、流式策略、占位符、事务事实、复用哪个原生包） |
| `src/jar-inspect.ts` · `src/zip-reader.ts` | 只读识别：SHA-256、`META-INF/services/java.sql.Driver`、`META-INF/MANIFEST.MF` 的标题 / 版本 |
| `src/java-detect.ts` | Java 运行时探测 |
| `src/manifest.ts` | `manifestFor(config, preset)`：按 URL 模板的占位符生成连接字段，产出 `apiVersion 3` 的 `DriverManifest`，一个配置一个产品 |
| `src/protocol.ts` | 帧类型与 `BRIDGE_VERSION` / `BRIDGE_MAX_FRAME_BYTES` / `BRIDGE_MAIN_CLASS` |
| `src/runtime.ts` · `errors.ts` · `values.ts` · `dialect.ts` · `edit.ts` · `catalog-generic.ts` · `native-errors.ts` | `ProductRuntime` 装配、错误分类（SQLSTATE + 预设厂商码表）、值编解码、方言与占位符改写、通用编辑 facet、通用 `DatabaseMetaData` 目录 |

## 信任链

JDBC 驱动的 jar 是任意代码，信任级别与 `node-pack` 外置驱动相同：以插件权限运行，隔离靠进程边界与你的信任决定，没有 Java 沙箱。链路分四步，每一步只读上一步的产物：

1. **识别（只读）**。「驱动」弹框选定数据库类型与 jar 后，`inspectJdbcDriver(req)` 调 `provider.inspectJars(paths, presetId)`：对每个 jar 流式算 SHA-256 再整读一次比对（读取期间变化即拒绝），大小上限 512 MiB，读 `META-INF/services/java.sql.Driver` 列出的驱动类与 `META-INF/MANIFEST.MF` 的 `Implementation-Title` / `Implementation-Version`；驱动类取预设期望的那个，否则第一个声明的。这里不加载任何类。Host 随后把识别过的 jar 复制到 ticket 私有的 `.staging/<token>/` 目录再哈希一次，签发一次性 ticket（`jdbc_` 前缀、60 秒、绑定 owner、jar 摘要、预设与候选驱动类）；识别成功后用户的原始路径不再被读取。
2. **信任 → 测试加载**。你确认后，`testJdbcDriver(req)` 凭 ticket（不消费）复核暂存文件，用临时配置 `jdbc-test-*` 调 `provider.testLoad`：`JvmManager.acquire` 起一个 JVM，`hello` 加载驱动类并回报版本，`acceptsUrl` 问驱动是否接受由 URL 模板渲染出的样例地址；测试完立即关闭这个 JVM。此步什么都不注册。
3. **保存**。`saveJdbcDriver(req)` 在第一个 `await` 之前消费 ticket（即使保存失败也不能重放），再次复核暂存文件，`snapshotJars` 把 jar 复制到数据目录下按内容寻址的 `storages/dsh_data_center_jdbc/<digest>/<name>`（`dshHomePath` 给出；先写临时文件、重哈希、原子改名；已存在的文件重哈希而不是只看大小）。配置先持久化到 `controlState.drivers.jdbc[]`，再经 `DriverCatalog.registerExternal(contribution, { kind: 'jdbc', jars, digest, driverClass })` 注册；重新保存走 `replaceExternal`，对 `driverId` 的引用得以保留，注册失败则回滚配置。JVM 的 `-cp` 只引用快照。
4. **重放与卸载**。重启后 `replay()` 只重读快照，不碰用户路径：摘要或驱动类变了 → 「需要重新确认」；快照缺失 / 损坏 → 待修复。`unloadJdbcDriver` 先反注册（会话被驱逐）再删配置，`provider.driverRemoved` 让 `JvmManager.forget` 关掉无人共用的 JVM，并清理不再被任何配置引用的快照目录（摘要被别的驱动共用的保留）。

## 每个驱动组一个 JVM

分组键由 `jvmGroupKey(config, identity)` 现算、不存储：桥协议版本 + 知识版本 + 平台 + `familyId` + `presetId` + `driverClass` + classpath（桥 jar 摘要与每个驱动 jar 的摘要，顺序保留）+ 解析后的 `javaHome` / `javaExecutable` / `javaVersion` / `javaVendor` + `maxHeapMb` + `jvmOptions`。全部相等才共用一个进程；原地升级 Java 会产生新组。

```text
java -Xmx<maxHeapMb>m -XX:+UseSerialGC -XX:TieredStopAtLevel=1 -Xss512k -XX:-UsePerfData
     -Dfile.encoding=UTF-8 -Dsun.stdout.encoding=UTF-8 -Dsun.stderr.encoding=UTF-8 -Djava.awt.headless=true
     [-Ddev.dsh.jdbc.debug=true]  <jvmOptions…>
     -cp <bridge.jar>;<快照 jar…>  dev.dsh.datacenter.jdbc.Bridge
```

协议是 JSON lines：请求一行 `{ "id": 1, "kind": "…", … }` 进 stdin，回复一行 `{ "id": 1, "ok": true, … }` 或 `{ "id": 1, "ok": false, "error": { message, className, sqlState, … } }` 出 stdout。帧类型：`hello` · `acceptsUrl`（注册前）· `open` · `close` · `ping` · `cancel` · `status` · `transaction` · `execute` · `fetch` · `next` · `cursorClose` · `statementClose` · `query` · `metadata`（会话）· `shutdown`。读线程解析帧并派发；每个会话独占一个单线程 executor（JDBC `Connection` 不能并发使用），`cancel` 留在读线程上，因为会话线程正卡在它要中断的语句里。

| 事件 | 行为 |
|---|---|
| 首次使用 | `acquire(config, settings)` 按分组键取已有组或起一个新 JVM；同键并发启动共享同一个 Promise。`hello` 回报的 `BRIDGE_VERSION` 或 `driverClass` 与预期不符 → 协议错误，JVM 立即被杀 |
| 驱动类加载 | 每个组只在 `hello` 时加载一次驱动类；之后每个会话调用 `driver.connect`，不再走类加载器 |
| 空闲 | 最后一个会话关闭后按 `idleMinutes`（默认 5 分钟）计时退出；SDK sidecar 自带的空闲计时器关掉（`idleMs: 0`），有打开会话的 JVM 永不因空闲退出 |
| 取消未确认 | `cancel` 发出后 5 秒（`CANCEL_GRACE_MS`）内 `ping` 仍得不到回答 → 杀掉该组的 JVM，组内所有会话 `disconnect`（`DC_JDBC_CANCEL_UNCONFIRMED`） |
| Java 设置变化 | `setJavaSettings` 先 `provider.javaChanged` → `closeAll`：所有 JVM 关闭，会话收到 `DC_JDBC_RUNTIME_CLOSED`，下一次操作在新运行时下重连；关不掉就不持久化新设置 |
| 卸载 | `forget(driverId)`：组里再没有已配置的成员且没有会话时立即关闭（Windows 才会释放 jar 句柄） |
| stdin 关闭 | 桥自行退出，JVM 永远不会比拉起它的 Host 活得久；意外退出时组内每个会话经退出监听器收到 `disconnect` |

`jvms()` 给「驱动」弹框的进程表：每组一行（键、驱动 id、pid、常驻内存 MB，缓存 2 秒；Windows 用 `tasklist`，Linux 读 `/proc`，其它用 `ps`）。

## Java 运行时探测

`detectJava(settings)` 按以下顺序找 Java，候选必须含 `bin/java[.exe]` 且 `java -version` 报告主版本 ≥ 11（`MIN_JAVA_MAJOR`；桥以 `--release 11` 编译，Java 8 的 `1.8.0_392` 读作 8）：

1. 「驱动」弹框里显式指定的 Java 目录——某个驱动自己的 `javaHome` 覆盖优先于全局手动目录（`configuredJavaHome`）。
2. `JAVA_HOME`。
3. `PATH` 上第一个 `java`（照原样使用，可以是 shim；真实 home 经 `-XshowSettings:properties -version` 的 `java.home` 读回）。
4. 平台常见安装目录：Windows 下 `ProgramFiles` / `ProgramFiles(x86)` 的 `Java` · `Eclipse Adoptium` · `Microsoft` · `Zulu` · `Amazon Corretto` · `BellSoft`，macOS `/Library/Java/JavaVirtualMachines/*/Contents/Home`，Linux `/usr/lib/jvm/*`；目录名看起来更新的排前面，最终仍以探测结果为准。

命令不经 shell、10 秒超时、stdout 与 stderr 都读。结果不缓存：弹框的「测试」（`testJavaRuntime`）按需运行，注册表每次起 JVM 前重新探测。找不到或版本过旧时 manifest 照常注册，连接时返回 `unsupported`（`DC_JDBC_JAVA_MISSING`）；显式目录无效会如实报出，不会被自动探测结果悄悄替换。

## 预设与兼容模式

预设（`src/presets.ts`）是数据不是代码：「驱动」弹框为一个数据库类型显示什么（URL 模板、默认端口、连接属性白名单、期望的驱动类），以及 JDBC 会话后来从哪个原生包复用什么。新增一个数据库 = 新增一个预设文件，零 Java 改动。

| 预设 id | 适用 | URL 模板 · 端口 · 驱动类 | 流式 · 占位符 | 复用 |
|---|---|---|---|---|
| `generic` | 任何 JDBC 驱动（自定义数据库的「通用」兼容模式） | 用户填写 · — · jar 声明的第一个 | `plain`（Connector/J、OceanBase Connector/J、pgjdbc 按驱动类自动启用各自游标策略） · `?` | 无：只用 `DatabaseMetaData`（执行 / 取消 / 续取 / 事务 / 通用目录 / 按主键编辑；无执行计划、会话管理、DDL） |
| `mysql` | 内置 MySQL；TiDB · StarRocks · Doris | `jdbc:mysql://{host}:{port}/{database}` · 3306 · `com.mysql.cj.jdbc.Driver`（回落 `com.mysql.jdbc.Driver`） | `mysql-cursor` · `?` | `database-kit/mysql`：目录 SQL（含 DDL、触发器、签名）、`EXPLAIN`、会话、批量 INSERT |
| `postgresql` | 内置 PostgreSQL；Kingbase · openGauss | `jdbc:postgresql://{host}:{port}/{database}` · 5432 · `org.postgresql.Driver` | `postgres-tx-cursor` · `$n` | `driver-postgres/knowledge`：目录 SQL、`EXPLAIN`、会话 |
| `oracle` | 内置 Oracle | `jdbc:oracle:thin:@//{host}:{port}/{service}` · 1521 · `oracle.jdbc.OracleDriver` | `plain` · `:name` | `database-kit/oracle`：目录 SQL、`DBMS_XPLAN`、会话（仅 `terminate`） |
| `oceanbase-mysql` | 内置 OceanBase（MySQL 模式） | `jdbc:oceanbase://{host}:{port}/{database}` · 直连 2881 / ODP 2883 · `com.oceanbase.jdbc.Driver` | `mysql-cursor` · `?` | `database-kit/mysql` 目录、计划、会话与批量 INSERT；与原生驱动共用 OBServer / ODP 路由字段 |
| `oceanbase-oracle` | 内置 OceanBase（Oracle 模式） | `jdbc:oceanbase://{host}:{port}/{database}` · 直连 2881 / ODP 2883 · `com.oceanbase.jdbc.Driver` | `mysql-cursor` · `?` | `database-kit/oracle` 的 `oceanbase-oracle` profile：Oracle 语义目录 / 计划 / 会话、DDL 回退、只读事务与批量 INSERT；Oracle 方言但按 `?` 位置绑定 |

内置族的 `familyId` 与产品 id 对齐（`mysql` / `postgres` / `oracle` / `oceanbase-mysql` / `oceanbase-oracle`），其中 OceanBase MySQL 由独立原生驱动 `driver-oceanbase` 提供，OceanBase Oracle 只由 JDBC 提供。OceanBase 用 `jdbc:oceanbase://` 与 `com.oceanbase.jdbc.Driver`，默认 `useCursorFetch=true` + `useServerPrepStmts=true`，Oracle 模式仍是 OceanBase Connector/J 的 `?` 绑定。连接表单与原生驱动共用 `access`：`observer` 生成 `user@tenant`、`odp-cluster` 生成 `user@tenant#cluster`、`odp-service` 生成 `user@SERVICE:name`，`raw-observer` / `raw-odp` 原样传递完整登录名。端口留空按接入方式取 2881 / 2883；不再根据端口号猜测 OBServer 或 ODP。直连 OBServer 带集群名会被拒绝，SERVICE 与租户 / 集群互斥。

JDBC 预设新建时默认关闭 TLS：MySQL 预设（含自定义数据库的 MySQL 兼容模式）默认 `sslMode=DISABLED`，PostgreSQL 预设（含 PostgreSQL 兼容模式）默认 `sslmode=disable`，OceanBase 两种模式默认 `useSSL=false`；Oracle Thin 预设使用明文 TCP URL。需要加密时在驱动表单的「连接属性」中显式修改对应参数，Oracle Thin 需将 URL 模板改为 `tcps`。

自定义数据库（达梦 → oracle 或 generic，TiDB → mysql，Kingbase → postgresql…）仍选一个兼容模式：「通用」「MySQL 兼容」「PostgreSQL 兼容」「Oracle 兼容」。

`./knowledge` 入口只导出 facet 工厂、方言、词法 profile 与错误表，不含数据库库；`driver-jdbc` 对它的 import 是架构规则唯一允许的跨驱动引用（R3），经 tsconfig `paths` 从源码打包，不产生构建顺序或运行时依赖。适配器只需要一个 `query(sql, params, signal, maxRows) → rows[]` 回调，所以 JDBC 连接的分类、引用与词法和原生连接完全一致。

## 执行语义

- **取消**。`cancel(reason)` 先中止在途请求，桥收到 `cancel` 帧后在专用线程上调用 `Statement.cancel()`；随后排在语句之后的 `ping` 确认它已结束。5 秒内回到 `idle` → 会话继续可用（PostgreSQL 与 Oracle 正常如此）；回到 `dead`（驱动在取消后关掉了连接，已知情形是 Connector/J 开启服务器端游标，预设默认 `useCursorFetch=true`）→ 本次会话如实报 `disconnect`（`DC_JDBC_CANCEL_CLOSED_CONNECTION`），重连即可；超时无回答 → 杀 JVM。语句错误回报 `connectionClosed: true` 时会话同样标为断开（`DC_JDBC_CONNECTION_CLOSED`）。
- **事务与保存点**。打开连接时桥记录该物理连接的初始 `autoCommit / readOnly / transactionIsolation`；每次 `begin` 都把本次隔离级别和只读模式显式下发给驱动（未传的字段恢复为初始值），`commit` / `rollback`、异常回滚与只读游标结束后再恢复三项初始状态。这样 Connector/J、pgjdbc 等把只读或隔离级别保存在物理连接上的驱动不会把上一笔事务的状态带入下一笔。`begin` 前已有事务会明确报错，不再用 `setAutoCommit(true)` 静默提交半笔事务。`commit` 返回服务器的事实 `{ commandTag: 'COMMIT' | 'ROLLBACK' }`，事务已中止时显式 `rollback` 而不是假装提交；`status()` 从桥的 `autoCommit` 与 TS 侧记录的 disposition 组成判别联合（`committed` / `rolled-back` / `implicit-commit` / 带原因的 `unknown`），`aborted` 由桥跟踪（PostgreSQL 经 SQLSTATE `25P02`）；MySQL / Oracle 的 DDL 隐式提交由 TS 侧按预设与 `implicitCommitKeywords` 跟踪。OceanBase Connector/J 两种模式都支持 `Connection.setReadOnly`（驱动执行 `SET SESSION TRANSACTION READ ONLY / READ WRITE`），因此两个 OceanBase 预设都声明 `readOnlyBegin: true`；Oracle JDBC 的 `Connection.setReadOnly` 只是提示，只读连接仍标 `policy-only`。保存点只在预设允许时提供，名字须匹配 `[A-Za-z_][A-Za-z0-9_]{0,63}`。
- **对象命名空间**。Oracle JDBC 的 URL 路径是 service 名，目标 schema 通过 `ALTER SESSION SET CURRENT_SCHEMA` 应用（ORA-01435 时按字典大写重试），与原生 Oracle 一致；OceanBase Oracle 的 schema 放在 Connector/J URL 路径里，不额外发 `CURRENT_SCHEMA`；MySQL / OceanBase MySQL 的数据库目标则直接进入 URL 的 `{database}`。
- **Oracle / OceanBase Oracle 类型**。连接建立后先执行 Oracle profile 的 `NLS_DATE_FORMAT / NLS_TIMESTAMP_FORMAT / NLS_TIMESTAMP_TZ_FORMAT`，让 JDBC `getString` 的文本不依赖账号默认值（OceanBase Oracle 对单条 NLS 语法不支持时容忍，连接中断 / 权限错误不吞）。桥识别 OceanBase Connector/J 的专有类型码：`BINARY_FLOAT=100` / `BINARY_DOUBLE=101` 读作 `number`（含 NaN / Infinity），`TIMESTAMP WITH TIME ZONE=-101` / `TIMESTAMP WITH LOCAL TIME ZONE=-102` 读作 `timestamptz`，`ROWID=-8` 读作 `text` 而非 opaque；参数回写接受 Oracle NLS 的 `yyyy-MM-dd HH:mm:ss[.fff] +08:00 / Asia/Shanghai` 与带时间的 Oracle `DATE`。`catalog.describe` 生成的合成 `ROWID` 因此可以原样作为编辑 WHERE 的文本绑定，`data.edit.limits.rowidAliases` 为 `['ROWID']`。OceanBase Oracle 预先声明 `batchInsert: true`，与适配器实际提供的 `buildBatch` 一致。
- **能力探测**。`probe()` 在 JDBC Oracle 兼容会话上按产品检查：原生 Oracle 检查 `PLAN_TABLE`、完整实际计划路径（`GATHER_PLAN_STATISTICS` + `V$SESSION.PREV_SQL_ID` + `DBMS_XPLAN.DISPLAY_CURSOR`）与 `V$SESSION`；OceanBase Oracle 检查直接 `EXPLAIN`、完整实际计划路径（`FETCH FIRST 1000` + `SYS.DBMS_XPLAN.DISPLAY_CURSOR()`）与 `SYS.V$SESSION`，不访问 `PLAN_TABLE`。权限不足（ORA-00942 / 01031 / 01039）将对应能力降级为 `unavailable(privilege)`，其他语句 / 会话故障不会把功能谎报为可用。OceanBase MySQL 仍在连接后探测一次 `EXPLAIN ANALYZE`。
- **游标续取**。`execute` 带 `continuable` 时桥保留 `cursorId`；`fetch` 按 `maxRows` / `maxBytes` / `maxCellBytes` 与语句 deadline 分页。最终页只关闭 `ResultSet`，`Statement` 会保留到 Host 调用 `next()`、由 `getMoreResults()` 明确确认没有后续结果集后再关闭；`cursorClose` 同样只结束当前结果集，整体提前关闭由随后的 `statementClose` 完成，对 `mysql-cursor` 流式会先取消。严格按 JDBC 规范在已关闭 `Statement` 上抛错的驱动（Connector/J、ojdbc、OceanBase Connector/J）因此不会在末页被误判成续取失败。流式策略按预设：`mysql-cursor`（`setFetchSize` + `useCursorFetch`；缺失的 `useCursorFetch=true` / `useServerPrepStmts=true` 在连接时自动补齐，用户显式写 `false` 则不覆盖）、`postgres-tx-cursor`（`setFetchSize` + 可续取读语句在自动提交时由桥用隐式事务包住，游标耗尽、提前关闭或出错时提交 / 回滚并恢复自动提交；`status()` 仍报告自动提交）、`plain`（只调用 `setFetchSize`，是否按批取数由驱动决定）。`generic` 连接若驱动类是 Connector/J 或 pgjdbc，会自动采用对应的 `mysql-cursor` / `postgres-tx-cursor`，不需要选 MySQL / PostgreSQL 兼容模式；其他未知驱动没有通用办法强制游标，仍依赖驱动自己遵守 `setFetchSize`，大结果应选匹配的兼容模式或改写 SQL 限定范围。
- **多结果集与 OUT 参数**。SQL 以 `CALL` 开头或 `paramModes` 含非 `in` 时走 `CallableStatement`；每次 `next()` 返回的 rows / status 都继续携带同一个 `stmtId`，只有 `getMoreResults()` 返回 `false` 且 `getUpdateCount()` 为 `-1` 时才结束并关闭语句；`next()` 返回的 rows 若超过单帧预算也会转成普通游标继续 `fetch()`。`registerOutParameter` 的值进 `outParams`（键 `p<index>`，按线格式解码：字符串为 `text`、数值为 `number`；Oracle 的 OUT 标量按文本返回）；`getWarnings` 进 diagnostics（级别 warning、sqlState、厂商码、正文）。
- **占位符**。你按预设写 `?`（MySQL / OceanBase / 通用）、`$n`（PostgreSQL）或 `:name`（Oracle），到 JDBC 的永远是 `?`（`bindJdbcSql` 改写，跳过字符串与注释）；OceanBase Oracle 模式的内部 Oracle 知识 SQL 在适配器里把 `:n` 重写为位置 `?` 并按出现顺序重排参数。

## 构建与校验

| 命令 | 做什么 |
|---|---|
| `npm run build:bridge` | `scripts/build-bridge.mjs`：找 `javac`（`JAVA_HOME`，否则 `PATH`），以 `--release 11 -encoding UTF-8` 编译 `bridge/dev/dsh/datacenter/jdbc/*.java`，脚本自己写 jar（stored 条目、真实 CRC-32，不依赖 `jar` 工具），manifest 带 `Main-Class`、`Jdbc-Bridge-Version: 2`、源码 SHA-256 与类文件 SHA-256；同时写 `bridge/SOURCES.sha256`，让校验不需要 JDK。需要 JDK；改了 `Bridge.java` / `Json.java` 后运行并提交 jar 与 `SOURCES.sha256` |
| `npm run check:bridge` | 同一脚本的 `--check`（`npm run check` 也包含）：重算源码摘要，直接读 jar 的中央目录校验 CRC、manifest 字段、类清单（含 `Bridge.class` 与 `Json.class`，全部在 `dev/dsh/datacenter/jdbc/` 下且以 `CAFEBABE` 开头）与类摘要；源码自 jar 构建后有变化即失败 |

## 测试

| 文件 | 需要 | 覆盖 |
|---|---|---|
| `test/driver-jdbc.test.ts` | 无 | ZIP 读取器；jar 只读识别（ServiceLoader、折行 manifest、每个 jar 的 SHA-256，包摘要与核心算法一致）；Java 探测顺序与版本 / 厂商解析；预设与 provider |
| `test/jdbc-settings.test.ts` | 无 | Host `JdbcRegistry`：无 provider 时视图照常渲染但不可操作；ticket 签发 / 过期 / 跨 owner；保存注册为 `source.kind === 'jdbc'`、卸载反注册、`setJavaSettings` 持久化、重启 `replay()` 与「需要重新确认」 |
| `test/jdbc-jvm.test.ts` · `test/jdbc-session.test.ts` | 无 | `JvmManager` 分组、空闲退出、未确认取消杀 JVM、`closeAll`；`JdbcSession` 的取消 / 事务 / 续取——用 `test/helpers/fake-bridge.ts` 这个 Node 写的假桥接进程 |
| `test/jdbc-mysql-knowledge.test.ts` | 无 | MySQL 知识入口在 JDBC 侧的复用 |
| `test/jdbc-bridge.test.ts` | 本机 JDK + 网络 | 提交的桥接 jar 在真实 JVM 里跑 H2 内存库（2.3.232，SHA-256 钉死）：execute、绑定、游标、事务、目录、错误分类、取消；另有严格关闭语义的 ContractDriver 回归 604 行按 200 / 200 / 200 / 4 分页并在最终页后探测 `next()`。H2 首次从 Maven Central 下载到 `node_modules/.cache/dsh-dc/h2.jar`；无 JDK 或无网时显式 skip |
| `test/integration/jdbc-matrix.integration.test.ts` | `DC_MYSQL_URL` / `DC_PG17_URL` / `DC_ORACLE_URL` + `DC_JDBC_MYSQL_JAR` / `DC_JDBC_PG_JAR` / `DC_JDBC_ORACLE_JAR` | 厂商 JAR 对真实 MySQL / PostgreSQL 17 / Oracle：连接与 probe、绑定参数、多页游标、事务与保存点、错误分类、复用的原生目录 / 计划 / 会话、编辑 facet 与 SDK 合约套件。JAR 不提交（许可），缺省查 `node_modules/.cache/dsh-dc/` 下的 `mysql-connector-j-8.4.0.jar` · `postgresql-42.7.4.jar` · `ojdbc11-23.5.0.24.07.jar`，否则显式 skip |
| `test/integration/oceanbase-jdbc.integration.test.ts` | `DC_OB_URL`（如 `mysql://root@test@127.0.0.1:2881/test`）、`DC_OB_ORACLE_URL`（如 `oracle://app@oracle_tenant@127.0.0.1:2881/APP`）、可选 `DC_OB_ODP_URL` / `DC_OB_CLUSTER` + 可选的 `DC_OB_JDBC_JAR`（默认 `node_modules/.cache/dsh-dc/oceanbase-client-2.4.18.jar`） | 真实 OceanBase + OceanBase Connector/J：MySQL 模式覆盖 probe、绑定参数、多页游标、早关游标、目录 / 计划 / 编辑 / 事务 / 保存点 / 错误分类 / 取消 / 会话管理，以及 96 MB 堆下 10 万行分页流式取数；ODP 覆盖 `root@test#obcluster` 路由与分页；Oracle 模式覆盖无 `ALL_MVIEWS` 的对象列表、NLS、Oracle 类型码、`ROWID` 编辑与只读 / 隔离级别恢复 |

默认 `npm test` 不需要 JDK、网络或真实库：真链路用例全部按上表显式 skip。

## 预算

`packages/driver-jdbc/package.json` 用 `dshDataCenter.budgetBytes.driver` 声明 `lib/driver.js` 的预算：hard 2,097,152 B（2 MiB）/ warn 1,572,864 B（1.5 MiB），当前 461,377 B（`build-report.json`）。`npm run check` 的 `check-manifest.mjs` 读这组数字，超 hard 失败、超 warn 告警。`bridge/dc-jdbc-bridge.jar` 在 `files` 里随包分发，不计入这组预算。

## 相关页面

- [JDBC 驱动接入设计记录](../design/2026-12-27-jdbc-driver-integration.md) — 冻结的设计决策
- [支持的数据库与驱动包](README.md) — 产品与驱动包速览
- [支持矩阵](support-matrix.md) — JDBC 声明的能力、RPC 路由与体积预算
- [连接管理](../user/connections.md) — 界面里接入 JDBC 驱动的步骤
- [架构概览](../architecture/README.md) — DriverPack → Product → ProductRuntime
- [DriverPack 接入指南](../../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md) — manifest 与 facet 契约
