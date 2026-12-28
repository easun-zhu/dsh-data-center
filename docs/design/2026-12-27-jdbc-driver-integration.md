> **历史记录** · 原文件 `docs/JDBC驱动接入设计-2026-12-26.md`（JDBC 驱动接入设计（方案 A：Java sidecar，2026-12-26））· 首次提交 2026-12-27 · 状态：已实施（2026-12-27）；部分 RPC 名在实施后演化（loadJdbcDriver → testJdbcDriver + saveJdbcDriver 等）
> 本文冻结，不再更新；当前契约见 [JDBC 桥内部](../drivers/jdbc-bridge.md)。索引：[设计记录](README.md) · [验证记录](../verification/README.md)。

# JDBC 驱动接入设计（方案 A：Java sidecar，2026-12-26）

> 状态：已实施（2026-12-27）。依据：v3 已留好的接缝（`packages/driver-sdk/src/sidecar.ts`、`DriverCatalog`、`apiVersion 3`）、《[驱动优化改造方案](./驱动优化改造方案-2026-12-24.md)》§6 的预留设计，以及对四个驱动包与 Host 现状的逐文件核对。落地范围：Host `JdbcRegistry` / 持久化 / RPC、`driver-jdbc`（桥接 jar、JvmManager、会话、三类预设）、MySQL / PostgreSQL / Oracle 的 `knowledge` 复用、Client「驱动」弹框；默认测试用假桥接 + H2 真桥接，`test/integration/jdbc-matrix.integration.test.ts` 另以真 MySQL / PostgreSQL / Oracle 与厂商 JDBC JAR 验证（env 门控）。
>
> 目标：用户在工作台「驱动」设置弹框里指定**本地 JDBC 驱动 jar** 即可接入一个产品，不改代码、不装插件；现有 MySQL / PostgreSQL / Oracle 也能以 JDBC 方式使用，与原生驱动并存。
> 非目标：不用 JDBC 替换原生四包；不做通用 SQL 网关 / OSGi；不把四包重构成"可切换传输"。

---

## 0. 三个问题的直接回答

| 问题 | 回答 |
|---|---|
| 怎样才算"方便集成" | **对用户**：「驱动」设置弹框按数据库类型组织——内置的 MySQL / PostgreSQL / Oracle 各自可以「添加 JDBC 驱动」，也可以「新建自定义数据库」；全局一个「Java 运行时」路径设置（自动检测，可指定）；**每种数据库的每个驱动版本各一个 JVM**（数据库类型、驱动版本、Java 运行时、JVM 选项都相同的配置共用一个），驱动类在 JVM 里只加载一次，由插件按需拉起，没有服务也没有安装步骤；保存后连接管理里立即可选，重启自动恢复。**对开发者**：新增一个产品 = 新增一个预设文件（URL 模板 + 表单字段 + 属性白名单 + 复用哪个原生包的目录 / 计划 / 会话 facet），Java 桥一行不改。**对架构**：JDBC 版本就是一个普通的 `DriverContribution`，走同一个 `DriverCatalog`、同一张连接表单、同一套 `db_*` 工具与结果管线；Host 核心不出现 "jdbc" 分支，只是 `source.kind === 'jdbc'` 的包。 |
| 现有驱动能否也用 JDBC | **能。** 内置 `mysql` / `postgresql` / `oracle` 预设各自生成**独立的驱动包**（如 `jdbc-mysql-84`），产品标签「MySQL（JDBC）」，带 ring 徽标，与原生「MySQL」并列在连接表单里；连接记录引用 `driverId/productId`，两者互不干扰。 |
| 现有驱动要不要改代码 | **运行时零改动**：原生四包的 session / runtime / 传输层一行不动。为了让 JDBC 预设**复用**原生包已验证的目录 SQL、计划、会话、错误表而不是复制一份，建议两处小而行为等价的调整（§8.1）：MySQL 抽出 facet 工厂（PG / Oracle 早就有）、MySQL 错误码表导出纯函数。不做也能上线，只是 JDBC 版 MySQL 在 v1 只有通用目录深度。 |

---

## 1. 总览

### 1.1 分层

```
工作台页头「驱动」弹框              连接表单 / 工作台 / db_* 工具
      │ inspect → (信任) → load / unload          │  与原生产品完全一致
      ▼                                             ▼
Host: JdbcRegistry（新）──▶ DriverCatalog.registerExternal(contribution, { kind:'jdbc', … })
      │ 配置持久化 controlState.drivers.jdbc[]      ← 重启重放注册，不启动 JVM
      ▼
packages/driver-jdbc（新包）
  ├ presets/         预设 = 数据（TS 模块，JSON 形状）：generic · mysql · postgresql · oracle · …
  ├ manifest.ts      config + preset → DriverManifest（过 validateManifest）
  ├ session.ts       DriverSession：执行 / 取消 / 续取 / 事务 / 编辑 + 装配 facets
  ├ facets-*.ts      把原生包的 facet 工厂接到桥接的 query 上（复用产品知识）
  ├ protocol.ts      帧类型（沿用 SQLite protocol.ts 的 EncodedParam / RawCell 形状）
  ├ jvm.ts           JvmManager：java 探测、分组键 → 每组一个 SidecarClient、启动参数、生命周期
  ├ jar-inspect.ts   不启动 Java 读 jar 元信息 + SHA-256
  ├ java-detect.ts   javaHome → JAVA_HOME → PATH → 平台常见目录
  └ bridge/          Bridge.java → dc-jdbc-bridge.jar（预编译提交，零依赖，--release 11）
      │ SDK sidecar.ts（不改）：JSON lines over stdin/stdout
      ▼
JVM（每个驱动组一个：同类型 + 同驱动版本 + 同 Java + 同 JVM 选项才共用；驱动 jar 在 -cp 上，只加载一次）
      ：reader 线程 + 每会话工作线程 + Statement.cancel()
      ▼
jdbc driver jar(s) → 数据库
```

### 1.2 设计原则

1. **JDBC 版本是普通 DriverPack。** `DriverCatalog` 不区分它；差别只在 `source.kind`。
2. **一个驱动一个 JVM，驱动类只加载一次。** "同一个驱动" = 数据库类型、驱动类、驱动 jar 字节、Java 运行时、JVM 选项全部相同（§4.4）；这样的配置共用一个 JVM，任何一项不同就独立一个。JVM 按需拉起、空闲退出，常见用法（一两种数据库）与单 JVM 方案开销相同；换来的是最朴素的类加载（驱动 jar 直接在系统类路径上，没有子优先类加载器的 JNI / 同名资源 / 静态注册坑）、可按驱动配置的 `-D` 系统属性（时区、Kerberos、trustStore、报错语言），以及崩溃 / OOM / 取消失效杀进程只影响该驱动。一个会话一个 `Connection`；按会话开 JVM 不可取（`maxOpenSessions = 32` 会占 2–5 GB）。JVM 崩溃 → 该组会话 `disconnect`（Host 本来就按会话处理断连，下次使用自动重连）。
3. **产品知识留在 TS 侧、按预设复用。** 桥接层只懂 JDBC，不懂 MySQL / Oracle；目录 SQL、DDL、explain、会话查询、词法 profile、错误表来自预设指向的原生包，或 `generic` 预设的 `DatabaseMetaData`。
4. **只走 stdio、只用 JSON。** 沿用 SDK sidecar：有界帧、请求 id、超时、空闲退出、崩溃 → `disconnect`。
5. **信任级别与 node-pack 相同。** jar 是任意代码；一次性 ticket 绑定 jar 清单的 SHA-256；执行的是复制到数据目录的快照。

---

## 2. 设置弹框与用户路径

### 2.1 「驱动」设置弹框的结构（按数据库类型区分）

```
工作台页头 › 驱动
├ Java 运行时            自动检测: Temurin 17.0.13 · C:\Program Files\Eclipse Adoptium\jdk-17…   [测试] [配置…]
│    └ 配置弹框          Java 目录（自动检测 / 指定目录 · 测试）· JVM 参数（最大堆内存 · 空闲退出）· 运行中的 JVM（每个驱动组一行：驱动 · 状态 · 内存 · PID）
├ JDBC 驱动（按数据库）   表头：数据库 · 原生 · JDBC 驱动 · 状态 · 操作
│    MySQL               内置    未配置                                                      [添加]
│    PostgreSQL          内置    pgjdbc 42.7.4 · 1 个 jar                                    [+ 添加] [编辑] [卸载]
│    Oracle              内置    ojdbc11 23.5.0 · 2 个 jar                                    [+ 添加] [编辑] [卸载]
│    达梦 DM8            —       DmJdbcDriver18 8.1.3 · [通用]                                [+ 添加] [编辑] [卸载]
│    TiDB                —       Connector/J 8.4.0 · [MySQL 兼容] · 需要重新确认                 [+ 添加] [编辑] [卸载]
│    [+ 新建自定义数据库]          → 显示名 · 兼容模式（通用 / MySQL / PostgreSQL / Oracle 兼容）· 驱动 jar · URL 模板 · 属性 · 高级
└ 驱动包                  现有 node-pack 列表（不变）
```

> 页面与 Host 已接通（2026-12-27）：`client/workbench/settings/JdbcSettings.tsx`（Java 运行时行与配置弹框、JDBC 表、添加 / 编辑 / 新建自定义数据库表单、卸载确认）的数据来自 `jdbc-settings.ts` 的 RPC 控制器（`useJdbcSettings()`）；内存预览存储与 fixture 已删除。识别 / 测试加载 / 保存 / 卸载 / Java 设置都经 Host RPC，配置持久化在 `controlState.drivers`，重启由 `JdbcRegistry.replay()` 重新注册。

- 一行一种数据库类型。内置类型（MySQL / PostgreSQL / Oracle）自带原生驱动，JDBC 是**可选的附加连接方式**；自定义类型只有 JDBC。
- 一种数据库类型可以配多个 JDBC 驱动（例如两个 Connector/J 版本、或同一类型的不同发行版），每个各自一个 `driverId`、**各自一个 JVM**（版本不同就是不同的驱动），显示名用 jar 的 `Implementation-Title / Version` 自动生成。
- 「Java 运行时」是**全局设置**，所有 JDBC 驱动共用；单个驱动可在高级选项里覆盖 `javaHome`（老驱动要求特定 Java 版本时用）。覆盖了 `javaHome` 或 `jvmOptions` 的驱动自成一组 JVM。

### 2.2 两条添加流程

| 流程 | 表单 | 结果 |
|---|---|---|
| 已有数据库 → 添加 JDBC 驱动 | 数据库类型固定；驱动 jar（可多选）→ 自动识别驱动类 / 版本；URL 模板（预设默认可改）；连接属性（预设白名单）；高级：`javaHome` 覆盖、JVM 选项（如 `-Duser.timezone=UTC`） | 该类型下多一种连接方式「JDBC · Connector/J 8.4.0」，表单字段与原生一致，能力与原生**对齐**（复用原生包的目录 / 计划 / 会话） |
| 新建自定义数据库 | 显示名（如「达梦 DM8」）；**兼容模式**：通用 / MySQL 兼容 / PostgreSQL 兼容 / Oracle 兼容；驱动 jar（可多选）→ 自动识别；URL 模板（必填，给占位符提示）+ 默认端口；连接属性；高级 | 新增一种数据库类型，出现在连接表单的产品列表。兼容模式决定深度：通用 = 执行 / 取消 / 续取 / 事务 / `DatabaseMetaData` 目录 / 基于主键的编辑；兼容某内置产品 = 复用该原生包的词法 profile、目录 SQL、计划、会话 |

「兼容模式」是预设真正的威力：TiDB / OceanBase / StarRocks / Doris 选 MySQL 兼容，Kingbase / openGauss 选 PostgreSQL 兼容，达梦选 Oracle 兼容或通用——不为每个产品写代码。

两条流程都是四步：选 jar → 自动识别 → 测试加载（在信任确认**之后**，因为加载驱动类就会跑静态初始化）→ 保存。保存成功即 `registerExternal`，连接管理立刻可选。

路径不手输：Java 目录、驱动 jar、驱动包目录都带「浏览…」/「选择文件…」。桌面版用 DSH 预加载暴露在页面上的两个窄桥——`__DSH_DIRECTORY_PICKER__.pick()` 打开系统文件夹对话框返回绝对路径（工作区目录流程同一机制），jar 走 `<input type="file" multiple>` 多选再经 `__DSH_HOST_PATHS__.pathFor(file)` 取绝对路径（对话里 `@路径` chip 同一机制）；Host 侧零改动。远程 Web 页面没有这两个桥，按钮不出现，保留手输作为回退（后续可由 Host 经 `ctx.directoryPicker` 服务补一条 `pickPath` RPC）。实现在 `client/workbench/settings/path-pickers.ts`。

编辑 = 换 jar 或改属性后重新走「识别 → 测试 → 保存」：同一 `driverId` 重新注册，引用它的连接记录不受影响，会话被驱逐一次；jar 变了就是另一个驱动组——旧 JVM 关闭，新的按需启动。卸载：驱逐会话 → `unregister` → 该 JVM 若无其他配置共用则关闭 → 删记录与快照；引用该 `driverId` 的连接记录保留但标为「驱动已卸载」。

### 2.3 连接管理里怎么用

- 新建连接的产品列表**按数据库类型分组**：每种类型下先列原生（有则），再列 JDBC 变体并标注驱动版本——「MySQL › 原生」「MySQL › JDBC · Connector/J 8.4.0」「达梦 DM8 › JDBC · DmJdbcDriver18 8.1」。分组只是 Client 对 catalog 的呈现（按 `familyId` 归并），数据模型仍是独立的 `driverId / productId`。
- 选中后表单与原生一致（同一预设复用同一套 `fields / secretSlots / namespaces`）。
- 已有连接要换连接方式 = 换产品：同一预设的字段相同，可后续提供「切换为 JDBC / 切换为原生」一键动作（可选）。
- 用户什么时候选 JDBC：Kerberos / GSSAPI（`pg` 不支持，pgjdbc 支持）、Oracle Wallet / 代理认证 / `oracle.net.*` 属性、MySQL 企业认证插件（LDAP / FIDO / Kerberos，mysql2 不支持）、只认证 JDBC 的中间件、公司规范要求厂商驱动、原生 JS 驱动在某版本上有 bug 而 JDBC 稳定。

---

## 3. 配置模型与持久化

```ts
// shared/types.ts
export type DriverPackSource =
  | { readonly kind: 'node-pack'; readonly path: string; readonly digest: string }
  | { readonly kind: 'jdbc'; readonly jars: readonly string[]; readonly digest: string; readonly javaHome?: string }

export interface JdbcDriverConfig {
  readonly id: string                 // 稳定；同时就是 driverId，如 'jdbc-mysql-84'
  readonly familyId: string           // 分组：内置预设 id（'mysql'）或自定义类型 id
  readonly familyLabel: LocalizedText // 分组显示名：内置的「MySQL」或用户填的「达梦 DM8」
  readonly label: LocalizedText       // 连接方式显示名，自动来自 jar：「JDBC · Connector/J 8.4.0」
  readonly preset: 'generic' | 'mysql' | 'postgresql' | 'oracle' | string   // 兼容模式
  readonly jars: readonly { readonly path: string; readonly digest: string; readonly size: number; readonly name: string }[]
  readonly driverClass?: string        // 缺省取 services 文件里的唯一项；多个时必填
  readonly javaHome?: string           // 覆盖全局设置；缺省用全局，再缺省自动探测
  readonly urlTemplate: string         // 含 {host} {port} {database} {service} 等占位
  readonly properties?: Readonly<Record<string, string>>   // 预设白名单内
  readonly jvmOptions?: readonly string[]                   // 高级；与 javaHome 一起决定 JVM 分组；属于信任确认的一部分
  readonly enabled: boolean
  readonly createdAt: number
}

export interface JdbcDriversState {
  /** 全局「Java 运行时」；缺省自动探测。 */
  readonly javaHome?: string
  readonly jdbc: readonly JdbcDriverConfig[]
}

export interface JavaRuntimeView {
  readonly source: 'setting' | 'driver-override' | 'JAVA_HOME' | 'PATH' | 'common-dir' | 'none'
  readonly javaHome?: string
  readonly version?: string            // '17.0.13'
  readonly ok: boolean
  readonly problem?: string             // 未找到 / 版本低于 11 / 目录里没有 bin/java
}
```

- **JVM 分组键**不单独存储，由 `JvmManager` 从配置推导（§4.4）：`familyId + driverClass + jars[].digest + javaHome + jvmOptions`，任一不同即独立 JVM。
- **存放**：`controlState.drivers: JdbcDriversState`（control 域与连接、策略同处；缺省 `{ jdbc: [] }`，旧记录读出补齐，不做迁移）。
- **启动**：`JdbcRegistry.replay()` 对每条 `enabled` 配置重算 digest：jar 缺失或变更 → 不注册，「驱动」弹框标红「需要重新确认」；否则直接 `registerExternal`。**全程不启动 JVM**，与 node-pack 不同，JDBC 配置是用户配置而不是临时导入，必须跨重启。
- **快照**：加载时把 jar 复制到插件数据目录 `jdbc/<digest>/`，JVM 的 `-cp` 只引用快照；用户原路径之后被替换，不影响已信任的字节。

---

## 4. Java 探测与 JVM 生命周期

### 4.0 谁拉起 JVM

**由插件的 Host 进程拉起**，没有任何服务、守护进程或安装步骤：`SidecarClient.start()` 用 `child_process.spawn(java, args, { stdio: pipe, windowsHide: true })` 启动 `java`，JSON lines 走 stdin / stdout。

- **每个驱动组一个 JVM**（§4.4）：数据库类型、驱动版本、Java 运行时、JVM 选项都相同的配置共用；任何一项不同就各开一个。装了五个驱动但今天只用一个，机器上就只有一个 JVM；三个不同的驱动同时在用，就是三个。
- **按需**：「测试加载」时为该驱动拉起一次做 `hello`（实例化 `Driver`、读版本），随后空闲退出；日常在该驱动组首次连接时拉起；某组无会话 5 分钟后自行退出；组内最后一个驱动卸载时被杀。
- **每个驱动组就是一个独立的 `java` 进程**：`-D` 系统属性互不影响（时区、Kerberos 配置、trustStore、报错语言），一组崩溃 / OOM / 被杀不波及其他组。
- **DSH 退出 / 崩溃不留孤儿**：桥接把 stdin EOF 当作退出信号——父进程一死管道即关闭，JVM 立即结束所有连接并退出；正常退出走 `catalog.shutdown → 驱逐会话 → JvmManager.closeAll()`。
- **`java` 路径来源**（优先级从高到低）：该驱动的 `javaHome` 覆盖 → 全局「Java 运行时」设置 → `JAVA_HOME` → `PATH` → 平台常见目录。「驱动」弹框的「测试」按钮就是跑一遍探测 + `java -version`，返回 `JavaRuntimeView`。

### 4.1 探测（`java-detect.ts`）

候选目录按 §4.0 的优先级逐个验证：必须存在 `bin/java[.exe]`；运行 `java -version` 解析主版本（Java 8 打到 stderr，9+ 打到 stdout，两边都读）。常见目录：Windows `%ProgramFiles%\Java\jdk*`、Eclipse Adoptium、Microsoft、Zulu、Amazon Corretto；macOS `/usr/libexec/java_home -V` 与 `/Library/Java/JavaVirtualMachines/*`；Linux `/usr/lib/jvm/*`。要求 **≥ 11**；桥接 jar 用 `--release 11` 编译。第一个通过的候选胜出；全局设置指向的目录不合格时在弹框里直接标红，不静默回退到自动探测（用户指定了就该被尊重）。

找不到 Java：manifest 照常注册（产品可见），「驱动」弹框提示；连接时报 `unsupported`（`DC_JDBC_JAVA_MISSING`）并说明怎么装或怎么指定 `javaHome`。

### 4.2 启动

```
<java> -Xmx512m -XX:+UseSerialGC -XX:TieredStopAtLevel=1 -Xss512k -XX:-UsePerfData
        -Dfile.encoding=UTF-8 -Dsun.stdout.encoding=UTF-8 -Dsun.stderr.encoding=UTF-8 -Djava.awt.headless=true
        [-Ddev.dsh.jdbc.debug=true]
        -cp "<bridge.jar>;<该驱动组的 jar 快照…>"  dev.dsh.datacenter.jdbc.Bridge
```

`jvmOptions` 追加在后，允许覆盖。JVM 选项是分组键的一部分：改了就是另一个 JVM，所以可以放心给某个驱动配 `-Duser.timezone=UTC`、`-Djava.security.auth.login.config=…`、`-Duser.language=en`（Oracle 报错语言）这类进程级属性，不会波及别的驱动。参数说明见附录 A。系统类路径 = 桥接 jar + **该驱动组的驱动 jar 快照**，驱动类由此只加载一次（§4.4）。堆上限 512 MB 是"最大"不是"预占"：每个 JVM 实际常驻约 60–120 MB（探针项 B8 实测）。

### 4.3 生命周期（`JvmManager`：按分组键，每组一个 `SidecarClient`）

| 事件 | 处理 |
|---|---|
| 某驱动组首次 `connect` | 按 `jvmGroupKey` 没有运行中的 JVM → `start()`（`-cp` 带上该组的驱动快照）→ `hello`（校验 `bridgeVersion`、Java 版本；**此时实例化 `Driver`，返回 `driverClass / driverVersion / majorVersion`**）→ 缓存 |
| 同组的另一个 `driverId` 首次 `connect` | 复用运行中的 JVM，直接 `open`；不重启、不重新加载 |
| 不同驱动组的驱动首次 `connect` | 各自 `start()`；进程互不可见 |
| 某组无会话空闲 | `idleMs`（默认 5 min）→ SDK 发 `{ kind: 'shutdown' }` → JVM 退出；下次 connect 重新启动并重新加载驱动类（冷启 0.5–2 s） |
| JVM 异常退出 | `onUnexpectedExit` → **该组所有 `driverId` 的**会话收到 `disconnect`（`DC_SIDECAR_EXIT`），stderr 尾部进错误消息；其他组的 JVM 不受影响；`SidecarClient` 不可复活，丢弃后下次 connect 新建 |
| `cancel` 超过 `cancelGraceMs` 仍未确认 | 会话已按契约失效；桥接的 `cancel` 没回音 → `kill()` 该组 JVM → 该组所有会话 `disconnect`，下次使用自动重连；其他驱动不受影响 |
| 全局「Java 运行时」设置变更 | `closeAll()`：所有 JVM 的会话 `disconnect`，下次 connect 用新的 Java 启动 |
| 卸载 / 编辑驱动 | 驱逐该 `driverId` 的会话 → `unregister` → 该组若已无其他启用的 `driverId` 则 `close()`（进程退出即释放 jar 句柄）→ 快照只在 digest 不再被任何配置引用时删除。编辑换了 jar = 新 digest = 新组，旧组照此关闭，新组按需启动 |

### 4.4 JVM 分组：什么算"同一个驱动"

**规则：数据库类型、驱动类、驱动 jar 字节、Java 运行时、JVM 选项全部相同，才算同一个驱动、共用一个 JVM；任何一项不同就各开一个 JVM。驱动类在一个 JVM 里只加载一次。**

分组键由 `JvmManager.jvmGroupKey(config)` 从配置推导，不单独存储：

| 键里的字段 | 为什么 |
|---|---|
| `familyId` | 数据库类型。自定义数据库即使复用同一个 jar（如 TiDB 与 MySQL 都用 Connector/J 8.4）也自成一组——`-D` 可以按数据库类型配（时区最典型），彼此的崩溃 / 杀进程互不波及 |
| `driverClass` | 同一个 jar 可能带多个驱动类（`com.mysql.cj.jdbc.Driver` 与 `com.mysql.jdbc.Driver`） |
| `jars[].digest`（排序后） | 驱动版本或发行版不同 = 字节不同，就是不同的驱动 |
| `javaHome`（驱动覆盖值，否则全局设置） | 不同的 `java` 可执行文件 |
| `jvmOptions` | JVM 选项作用于整个进程 |

不在键里、按连接生效的：`label`、`urlTemplate`、`properties`。两个 `driverId` 键完全相同（用户把同一个 jar 加到同一类型两次，「驱动」弹框会提示合并）时共用一个 JVM，`JvmManager` 按键引用计数，组内最后一个配置卸载时才关闭进程。

**驱动类只加载一次**：该组的驱动 jar 快照直接放在 JVM 系统类路径上（`-cp bridge.jar;driver.jar…`），由应用类加载器加载；桥接在 `hello` 时用 `ServiceLoader`（未指定 `driverClass`）或 `Class.forName`（已指定）实例化**一个** `java.sql.Driver`，存进静态字段，所有会话都调它的 `connect(url, props)`。JVM 生命周期内不再有类加载，没有 `URLClassLoader`，也没有 `addDriver` / `removeDriver` 帧——驱动 jar 的卸载就是 JVM 退出，Windows 上的文件句柄随进程释放。JVM 空闲退出后再用会重新加载一次（0.5–2 s 冷启），这是进程边界决定的。

不经 `DriverManager`：桥接知道该用哪个驱动，直接 `driver.connect()`；`DriverManager` 是进程级注册表，驱动静态初始化时会自动登记进去，桥接不读它（`setLogWriter(null)` 防驱动往里写日志）。

**为什么不用"所有驱动共用一个 JVM + 子优先类加载器"**（DBeaver / DataGrip 的做法；数字为探针项 B8 待实测的粗估）：

| | 每个驱动组一个 JVM（本方案） | 全部共用一个 JVM |
|---|---|---|
| 装了 5 个驱动，只用 1 个 | 1 个 JVM ≈ 60–120 MB | 1 个 JVM ≈ 60–120 MB |
| 3 个驱动同时在用 | 3 个 JVM ≈ 200–350 MB | 1 个 JVM ≈ 100–160 MB |
| 启动 | 每组首次连接各付 0.5–2 s，之后复用到空闲退出 | 第一次付一次；加驱动 100–500 ms |
| 类加载 | 系统类路径，与任何 Java 程序一样 | 子优先 `URLClassLoader`：JNI 原生库、同名资源文件、向 JDK 静态注册的工厂仍可能串 |
| `-D` 系统属性（时区、`java.security.auth.login.config`、`trustStore`、报错语言） | 每组独立，可放心配 | 进程全局，不能按驱动区分 |
| 崩溃 / OOM / 取消失效杀进程 | 只影响该组 | 所有驱动 `disconnect` |

多付的只在"三个以上不同驱动同时在使用"这一少见场景（≈ 100–200 MB），换来的是最朴素的类加载、可按驱动配的 JVM 属性和最小的故障半径。

---

## 5. 桥接协议（JSON lines，复用 SDK sidecar）

### 5.1 帧

请求 `{ id, kind, … }`，应答 `{ id, ok: true, … }` / `{ id, ok: false, error }`。
`error = { message, className, sqlState?, vendorCode?, position?, chain?: [...] }`——桥接只传事实，分类在 TS 侧。

| kind | 请求字段 | 应答 | 对应 facet |
|---|---|---|---|
| `hello` | `driverClass?` | `bridgeVersion, javaVersion, driverClass, driverVersion, majorVersion` | 启动校验；**实例化驱动（唯一一次类加载，§4.4）** |
| `open` | `sessionId, url, user, password, properties, readOnly, connectTimeoutMs` | `sessionId, productName, productVersion, driverName, driverVersion, autoCommit, isolation` | `connect` / `probe` |
| `close` | `sessionId` | — | `close` |
| `ping` | `sessionId, timeoutMs` | `valid` | `ping`（`Connection.isValid`） |
| `execute` | `sessionId, sql, params[], paramModes[], timeoutMs, maxRows, fetchSize, continuable, maxCellBytes, maxBytes` | `stmtId, result, hasMore, cursorId?, outParams?, warnings[]` | `execute` |
| `fetch` | `sessionId, cursorId, maxRows, fetchSize, maxCellBytes, maxBytes` | `rows, hasMore, warnings[]` | `continuation.fetch` |
| `next` | `sessionId, stmtId` | `result \| null` | `continuation.next` |
| `cursorClose` | `sessionId, cursorId` | — | `continuation.close` |
| `cancel` | `sessionId` | `cancelled: true, found` | `cancel` |
| `transaction` | `sessionId, action: begin\|commit\|rollback\|savepoint\|rollbackTo\|release, isolation?, readOnly?, name?` | `status` | `transaction.*` |
| `status` | `sessionId` | `autoCommit, isolation, readOnly, aborted, lastOutcome` | `transaction.status` |
| `query` | `sessionId, sql, params[], maxRows` | `columns, rows` | 目录 / 计划 / 会话 SQL：**TS 侧生成 SQL，桥接只执行** |
| `metadata` | `sessionId, op: namespaces\|objects\|describe\|indexes\|routines, …args` | 结构化结果 | `generic` 预设的 `catalog.*`（`DatabaseMetaData`） |
| `shutdown` | SDK 内置 | — | — |

参数与值的线上形状沿用 `packages/driver-sqlite/src/protocol.ts` 的 `EncodedParam` / `RawCell`，再加三种：`{ $decimal: '…', scale }`、`{ $temporal: 'date' | 'time' | 'timestamp' | 'timestamptz' | 'interval', value }`、`{ $json: '…' }`。

### 5.2 线程模型与取消

- **reader 线程**：逐行读 stdin、解析、分发；所有应答在同一把锁下写 stdout。
- **类加载**：在 `hello` 时于 reader 线程上同步完成一次（`ServiceLoader` / `Class.forName` → 实例化 `Driver` 单例）；驱动 jar 本来就在系统类路径上，不需要额外的类加载器；之后所有会话只调 `driver.connect()`。
- **读帧线程只做解析与派发**：`open` 在独立的连接执行器上运行，`execute / fetch / transaction / query / metadata / close` 在每会话单线程执行器上串行（JDBC `Connection` 不支持并发使用）。一个慢 `connect()` 不会阻塞同 JVM 的其他会话。
- **按操作 ID 取消**：每个 sidecar 请求的帧 `id` 就是操作 ID；`cancel` 在独立执行器上只命中该 ID 对应的连接尝试或 `Statement.cancel()`，不会误伤后续操作。超时/中断时若 `connect()` 迟到成功，桥接立即关闭连接且不发布会话。
- `setQueryTimeout(timeoutMs)` 作为兜底；超时类名（`SQLTimeoutException` / `MySQLTimeoutException` / ORA-01013）→ `timeout`。
- 任何未捕获 `Throwable`（含老驱动的 `AbstractMethodError`）都变成 `ok: false`；栈只进 stderr。

### 5.3 语句 / 游标生命周期

```
execute → stmt = params ? prepareStatement(sql) : createStatement()
          stmt.setFetchSize(fetchSize) ; stmt.setQueryTimeout(timeoutMs)
          has = stmt.execute()
          loop: rs = stmt.getResultSet() ; count = stmt.getUpdateCount()
                rs != null     → 最多读 maxRows 行；前瞻到的下一行保存在游标 pending 中
                                每页按最终 UTF-8 JSON 帧大小精确计量（列、warning、outParams、framing 全计入）
                                continuable 且还有行 → 保留 rs + pending（cursorId）
                                否则 → close()（MySQL 流式语句先 cancel()，探针项 B1）
                rs == null, count >= 0 → status 结果
                rs == null, count == -1 → 结束，close(stmt)
                stmt.getMoreResults()
```

- `maxRows` 不依赖 `setMaxRows`（PG 是客户端截断、MySQL 语义随 `useCursorFetch` 变化）。桥接只返回至多 `maxRows` 行，多读到的一行由游标持有并在下一页先发出，不会泄漏进当前页或因预算超限被静默丢弃。
- 单帧硬上限 32 MiB；更大的逻辑结果通过游标多页传输。单行连同元数据超过硬上限时返回明确的 `frame-too-large`，不会写出超长帧杀死共享 JVM。
- 多结果集：第一个结果随 `execute` 应答；后续通过 `next` 推进；`CALL` 的 OUT 参数在所有结果耗尽后从 `CallableStatement` 读取。
- `query` 帧（目录 / 计划 / 会话用）是一次性读满 `maxRows`，不留游标。

---

## 6. JDBC → SDK v3 映射

### 6.1 执行与结果

| JDBC | SDK v3 |
|---|---|
| `Statement.execute()` 返回 `true` | `ResultSet { kind: 'rows' }` |
| `getUpdateCount() >= 0` | `ResultSet { kind: 'status', commandTag, affectedRows }`；`commandTag` 由 TS 侧按语句主关键字合成（与 MySQL 原生包一致），PG 预设复用原生包的标签逻辑 |
| `getMoreResults()` | `continuation.next()`（`result.continue` limits `{ mode: 'cursor', nextResultSet: true }`） |
| `CallableStatement.registerOutParameter / getObject(i)` | `outParams`（`query.execute` limits `paramModes`） |
| `ResultSet.getWarnings()` / `Statement.getWarnings()` | `warnings[]`：`SQLWarning` 链逐条 → `Diagnostic { level: 'warning', sqlState, code: vendorCode, message }` |
| `Connection.getMetaData().getDatabaseProductName / Version()` | `probe().serverVersion`；`facts.transport = 'sidecar'`、`facts.jvm`、`facts.driverClass`、`facts.driverVersion`（`facts` 是开放字典） |

### 6.2 流式取数（预设策略表，决定 `setFetchSize` 与事务包装）

| 预设 | 策略 | 原因 |
|---|---|---|
| `mysql` | 连接属性默认 `useCursorFetch=true` + `useServerPrepStmts=true`（用户可关）；`setFetchSize(fetchSize)` | Connector/J 默认把整个结果集读进 JVM 内存；`fetchSize=Integer.MIN_VALUE` 的行级流要求读完全部行才能复用连接，不如游标取数稳 |
| `postgresql` | `setFetchSize(fetchSize)` + **读事务包装**：`continuable` 请求且 `autoCommit = true` 时，桥接先 `setAutoCommit(false)`，游标关闭后 `commit(); setAutoCommit(true)`（对 SELECT 无语义影响） | pgjdbc 只在事务内按 fetchSize 分批取 |
| `oracle` | `setFetchSize(fetchSize)` | ojdbc 原生按批次取，默认 10 太小 |
| `generic` | `setFetchSize(fetchSize)`；驱动若忽略则整批缓冲，最多取 `maxRows` 行并把前瞻行保存在游标 | 未知驱动；`maxFrameBytes` 与按真实帧计量的 `maxBytes` 兜底 |

### 6.3 列元数据与类型

列：`ResultSetMetaData` → `ColumnMetadata`。

| `ColumnMetadata` | 来源 |
|---|---|
| `name` / `label` | `getColumnName()` / `getColumnLabel()`（相同则省略 `label`） |
| `nativeType` | `getColumnTypeName()` |
| `logicalType` | §6.3.2 类型表 |
| `nullable` | `isNullable() != columnNoNulls` |
| `editable` | `source.table` 非空且非 `generated` / `identity` |
| `generated` / `identity` | `isAutoIncrement()` |
| `precision` / `scale` / `length` | `getPrecision()` / `getScale()` / `getColumnDisplaySize()` |
| `unsigned` | 类型名含 `UNSIGNED`（预设判定） |
| `source` | `{ namespace: getSchemaName(), table: getTableName(), column: getColumnName() }` |

值：**按 JDBC 类型码走 typed getter，不用裸 `getObject`**。

| `java.sql.Types` | getter | 线上形状 → `CellValue` |
|---|---|---|
| CHAR / VARCHAR / LONGVARCHAR / N*CHAR / SQLXML | `getString`；长文本 `getCharacterStream` 按 `maxCellBytes` 截 | string / `{ $text, truncated }` → `text` |
| 类型名含 JSON（MySQL JSON、PG json/jsonb、Oracle JSON） | `getString` | `{ $json }` → `json.raw` |
| BIT(1) / BOOLEAN | `getBoolean` + `wasNull` | `bool` |
| TINYINT / SMALLINT / INTEGER | `getLong` | `number` |
| BIGINT | `getLong` | 安全范围内 `number`，否则 `{ $int64 }` → `int64` |
| NUMERIC / DECIMAL | `getBigDecimal` | scale 0 且在 int64 内 → `int64`；否则 `{ $decimal, scale }` → `decimal` |
| REAL / FLOAT / DOUBLE | `getDouble` + `wasNull` | `number` / `{ $float }` → `float-special` |
| BINARY / VARBINARY / BLOB | `getBinaryStream` 按 `maxCellBytes + 1` 读 | `{ $bytes, truncated }` → `bytes`；超上限的 LOB → `opaque { reason: 'lob-truncated' }` |
| DATE / TIME / TIMESTAMP / 带 TZ 的两种 | `getString`（避开 JVM 时区换算）→ 预设归一化 | `{ $temporal }` → `temporal` |
| Oracle INTERVAL / ROWID / XMLTYPE / 对象 / 集合、PG 数组 | `getString` | `opaque { typeName, display }`（复用原生包的 `intervalText` 等归一化） |

预设级修正（预留设计已探针）：MySQL `YEAR` 走 `getString`（`getDate` 会给 1 月 1 日）、`TIME` 超 24 h `getTime` 抛错 → `getString`；ojdbc 19c `getObject` 返回 `oracle.sql.*` → 一律 typed getter；PG `timestamptz` 走 `getString` 带偏移，复用原生包的时间归一化。

### 6.4 错误分类（TS 侧 `classifyError`）

顺序：
1. `className === 'cancelled'` → `cancelled`
2. 超时类名 → `timeout`
3. `SQLState` → SDK `classifyBySqlState`（`08*` → `disconnect`，`23*` → `constraint`，`57014` → `cancelled`，`25P02` → `data` …）
4. 厂商码 → 预设表：复用 `driver-oracle` 的 `kindForOracleNumber`、`driver-mysql` 新导出的 `kindForMysqlError(errno, sqlState)`
5. 都没有 → `unknown`；桥接自身错误用 `DC_JDBC_*` 码，kind 为 `protocol` / `disconnect`

`details`：`constraint / table / position` 按预设从消息或 `SQLDataException` 提取（复用 `errorDetails`、`oracleErrorDetails`）。MySQL 超时异常的 `SQLState` 为 `null`，只能靠类名——这就是"SQLState + 厂商码 + 异常类名三重分类"的原因。

### 6.5 事务真值

- `begin`：`setAutoCommit(false)`；有 `isolation` 先 `setTransactionIsolation`（映射表）；`readOnly` 按预设——PG `SET TRANSACTION READ ONLY` 必须是事务内首句、Oracle `SET TRANSACTION READ ONLY` 同理，由桥接在 `begin` 内紧跟着发出。
- `status()`：`autoCommit = false` → `open { aborted, isolation: getTransactionIsolation(), readOnly }`；`autoCommit = true` → `none`，若本事务刚结束则 `ended { disposition }`。
- `aborted`：**PG 由桥接层跟踪**——任一语句错误以 `SQLState 25P02` 出现即置位（这是服务器的确定信号，pgjdbc 内部也这么判断）；MySQL / Oracle 恒为 `false`。
- `commit` 结果：`aborted` → `commandTag: 'ROLLBACK'`、`disposition: 'rolled-back'`；否则 `commit()` 成功 → `'COMMIT'`。探针项 B2 验证 pgjdbc 在 aborted 事务上 `commit()` 的实际表现。
- DDL 隐式提交（MySQL / Oracle）：TS 侧按原生包已导出的 `causesImplicitCommit(sql)` / `IMPLICIT_COMMIT_KEYWORDS` 本地跟踪，与原生包行为一致。
- savepoint：`setSavepoint / rollback(sv) / releaseSavepoint`；`SQLState 3B*` → `data`。
- 无法证明结果时按契约报 `unknown` 并写明原因，绝不假报提交。

### 6.6 占位符与方言

- 用户看到的方言不变：PG 仍是 `$1`，Oracle 仍是 `:name`，MySQL / generic 是 `?`。
- 发往 JDBC 之前：PG 预设把 `$n` 改写为 `?`（pgjdbc 只认 `?`）；用 SDK `tokenizeSql` 跳过字符串、注释与 `$$` 引用；参数由 Host 按 `$n` 顺序给出，无需重排。Oracle 的 `:name` ojdbc 原生支持；其余不改写。
- `DialectRuntime`（quoteIdentifier / literal / placeholder / paginateRead）与 `EditFacet`（SDK `buildSimpleEdit` + 预设 hooks）直接复用原生包的导出；`generic` 预设用 ANSI 版（`"` 引用、`?`、标准字符串、`LIMIT … OFFSET` 封顶）。

### 6.7 目录 / 编辑 / 计划 / 会话：按预设分层

| 能力 | `generic`（`DatabaseMetaData`） | `mysql` / `postgresql` / `oracle` 预设（复用原生包 facet 工厂） |
|---|---|---|
| `catalog.browse` | `getSchemas` / `getCatalogs`（预设指定层级）、`getTables`、`getColumns`、`getPrimaryKeys`、`getImportedKeys`、`getIndexInfo` | 原生包目录 SQL（注释、默认值、精度、检查约束、分区、同义词链） |
| `catalog.search` / `catalog.routines` | 客户端子串过滤；`getProcedures` 列表 | 原生包 |
| `catalog.ddl` / `routineSource` | **不声明** | 原生包（`SHOW CREATE`、`pg_get_*`、`DBMS_METADATA`） |
| `data.edit` | SDK `buildSimpleEdit`；行身份来自 `getPrimaryKeys` + SDK `deriveRowIdentity` | 原生包 `buildEdit / buildBatchEdit`、`oracleEditFacet` |
| `planner.*` | 不声明 | PG `createPlannerFacet(run)`、Oracle `createPlannerFacet({ query })`、MySQL（抽取后） |
| `session.*` | 不声明 | PG `createSessionAdminFacet(run, pid)`、Oracle `createSessionsFacet(ctx)`、MySQL（抽取后） |

适配器只需一个 `query(sql, params, signal, maxRows) → rows[]`：这正是 PG 的 `QueryRunner`、Oracle 的 `OracleQueryContext.query` 和 MySQL 待抽取 ctx 的共同形状；桥接的 `query` 帧正好提供。行值由 JDBC 给出 JS 形状（`Integer → number`、`String → string`、`Boolean → boolean`），与 pg / oracledb 的返回形状对齐；差异点（PG `bool` 的 `'t'`、Oracle 数字为字符串）在原生包的 `text() / bool() / rowValue()` 归一化里已被容忍——以合约套件为准。`selfSid / currentPid` 由会话 `open` 后各发一条查询取得。

---

## 7. 预设（数据）

```ts
// packages/driver-jdbc/src/presets/mysql.ts（形状即 JSON；内置预设用 TS 以便引用原生包导出）
export const mysqlPreset: JdbcPreset = {
  id: 'mysql',
  label: { 'zh-CN': 'MySQL（JDBC）', en: 'MySQL (JDBC)' },
  badge: { code: 'MY', color: '#00758F', ring: true },
  driverClasses: ['com.mysql.cj.jdbc.Driver', 'com.mysql.jdbc.Driver'],
  urlTemplate: 'jdbc:mysql://{host}:{port}/{database}',
  defaults: { port: 3306 },
  properties: {
    allowlist: ['useSSL', 'requireSSL', 'verifyServerCertificate', 'serverTimezone', 'connectionTimeZone',
                'characterEncoding', 'useCursorFetch', 'useServerPrepStmts', 'connectTimeout', 'socketTimeout', 'allowPublicKeyRetrieval', 'tlsVersions'],
    defaults: { useCursorFetch: 'true', useServerPrepStmts: 'true', useUnicode: 'true', characterEncoding: 'UTF-8', connectTimeout: '15000' },
  },
  streaming: 'mysql-cursor',
  placeholders: '?',
  reuse: {
    fields: '@driver-mysql', secretSlots: '@driver-mysql', namespaces: '@driver-mysql',
    authoring: 'mysqlAuthoring', dialect: 'driver-mysql/dialect', edit: 'driver-mysql/dialect', errors: 'kindForMysqlError',
    catalog: 'driver-mysql', planner: 'driver-mysql', sessions: 'driver-mysql',
  },
  transaction: { implicitCommit: 'causesImplicitCommit', readOnlyBegin: false, savepoints: true,
                 isolations: ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'] },
  features: { 'catalog.ddl': true, 'planner.estimated': true, 'planner.analyze': true,
              'session.list': true, 'session.kill': ['cancel', 'terminate'], 'data.edit': { batchInsert: true } },
}
```

- `manifestFor(config, preset)` 产出 `DriverManifest { apiVersion: 3, id: config.id, version: jar 版本或 digest 前 8 位, label, products: [ProductManifest] }`，经 `validateManifest`。必有的 `query.execute / query.cancel { mode: 'protocol' } / result.continue { mode: 'cursor', nextResultSet: true } / transaction.managed / catalog.browse / catalog.search / catalog.routines / data.edit` 由 `generic` 特性表给出，预设只做增量。
- `generic` 的 `SqlAuthoringProfile`：ANSI（`"` 标识符、`'` 字符串、`--` 与 `/* */`、`?` 占位、无锁读模式、关键字表为空、分类覆盖常见 DML / DDL / 事务关键字）。
- 新增产品 = 新增一个预设文件；v2 可开放用户自带 JSON 预设（只允许 `generic` 深度：URL 模板 + 字段 + 属性白名单）。
- **自定义数据库 = 预设 + 用户填的元数据**：`familyId / familyLabel` 来自「新建自定义数据库」表单，`preset` 就是用户选的兼容模式；URL 模板、默认端口、属性覆盖用户可改。所以 `driver-jdbc` 内置只需要四个预设文件（`generic / mysql / postgresql / oracle`），就能覆盖内置类型的 JDBC 化和绝大多数国产 / 兼容产品的接入。

### 7.1 Host / Client 改动清单

| 位置 | 改动 |
|---|---|
| `shared/types.ts` | `DriverPackSource` 联合加 `jdbc`；`JdbcDriverConfig`、`JdbcDriversState`、`JavaRuntimeView`；`InspectJdbcDriverRequest / JdbcDriverCandidateView / LoadJdbcDriverRequest / SaveJdbcDriverRequest` |
| `host/storage/repositories.ts` | `controlState.drivers`（缺省 `{ jdbc: [] }`，读出补齐，不做迁移） |
| `host/catalog.ts` | `registerExternal` 接受 `kind: 'jdbc'` |
| `host/application/jdbc-drivers.ts`（新） | `JdbcRegistry`：inspect / ticket / load / save / unload / `replay()`；调用 `driver-jdbc` 的 `inspectJars`、`javaRuntime`、`createJdbcContribution`；JVM 分组键由 `driver-jdbc` 的 `JvmManager` 推导，「驱动」弹框可展示每个 JVM 的状态 |
| `host/index.ts` | 挂载 `JdbcRegistry`，启动时 `replay()` |
| `host/remote/routes.ts` + 生成控制器 | `inspectJdbcDriver / loadJdbcDriver / unloadJdbcDriver / javaRuntime / setJavaHome` |
| `client/workbench/settings/JdbcSettings.tsx` + `jdbc-settings.ts`（「驱动」弹框，**已接 Host RPC**） | Java 运行时行 + 配置弹框、JDBC 表、「添加 JDBC 驱动」与「新建自定义数据库」表单、卸载确认；`useJdbcSettings()` 走 Host 的 JDBC 设置 RPC，已删除内存预览与 fixture |
| `client/workbench/driver-registry.ts` | 新 RPC 封装 |
| `client/workbench/ManifestForm.tsx` | 产品列表按 `familyId` 分组：原生在前，JDBC 变体标注驱动版本 |
| i18n | 中英文案；`check:docs` 不受影响（本文档为历史设计记录） |

---

## 8. 现有驱动包：能走 JDBC 吗、要不要改

### 8.1 逐包结论

| 包 | 作为 JDBC 预设复用什么（均已导出） | 需要的改动 |
|---|---|---|
| `driver-mysql` | `mysqlAuthoring`；`dialect.ts`（quoteIdentifier / literal / createDialectRuntime / buildEdit）；`sql.ts` 的 `causesImplicitCommit`；`errors.ts` 的 `errorDetails`；目录 / DDL / explain / 会话 SQL 目前是 `MysqlSession` 的私有方法 | **建议**：① 把目录 / 计划 / 会话 SQL 抽成 `createCatalogFacet(ctx) / createPlannerFacet(ctx) / createSessionAdminFacet(ctx)`，与 PG / Oracle 同形，`MysqlSession` 改为调用（行为等价，现有合约与真库测试护航）；② `classifyMysqlError` 内部的码表提成纯函数 `kindForMysqlError(errno, sqlState)` 导出。v1 不做也行：JDBC 版 MySQL 先用 `DatabaseMetaData` 通用目录，计划 / 会话不声明。 |
| `driver-postgres` | `createCatalogFacet(run, dialect, options)`、`createPlannerFacet(run)`、`createSessionAdminFacet(run, pid)`（已存在）；authoring / dialect / errors | **无结构改动。** `catalog.ts → codec.ts → import { types } from 'pg'` 会把 `pg` 带进 JDBC 包（纯 JS、不建连接，可接受）；想干净可把 `pgTypes` 注册挪到 `runtime.ts`（小改，可选）。 |
| `driver-oracle` | `createCatalogFacet(ctx)`、`createSessionsFacet(ctx)`、`createPlannerFacet({ query })`（已存在，不依赖 oracledb 运行时）；`kindForOracleNumber`、`oracleErrorDetails`、`IMPLICIT_COMMIT_KEYWORDS`、dialect / `oracleEditFacet` | **无改动。** |
| `driver-sqlite` | — | **无改动。** Xerial `sqlite-jdbc` 可做预设，但 node:sqlite 已足够，v1 不做。 |

### 8.2 改动边界

- 四个原生包的 `session.ts / runtime.ts / 传输层 / 协议处理` 一行不动；现有合约测试、真库矩阵、浏览器 E2E 不变。
- MySQL 的抽取是**纯搬运**：SQL 文本与行折叠逻辑原样移到工厂函数，`MysqlSession` 保留事务、续取、取消等会话逻辑。先抽取再接 JDBC，单独提交、单独跑真库。

### 8.3 不建议做的事

- **不把四包重构成"产品知识 + 可切换传输"让同一 `driverId` 在 mysql2 与 JDBC 之间切换**：session / codec / cursor / cancel 全要两套实现，`limits` 声明、行为矩阵、测试矩阵翻倍，而 JDBC 路径的能力只会更弱或持平。并存两个 `driverId` 更简单、更诚实。
- **不在 v1 做用户自带 Java 预设 / 自动扫描 Maven 仓库 / 内置 JRE**：先把主路径做稳。

---

## 9. 安全

| 面 | 做法 |
|---|---|
| jar = 任意代码 | 与 node-pack 同级：识别时流式计算摘要并立即复制到 ticket 私有 staging，后续 test/save 只读 staging；ticket 绑定摘要与服务器签发的 driver candidate，60 s 过期且同 owner。保存时逐文件复算摘要、写临时文件、复算后再原子替换内容寻址快照；重启只验证快照，绝不回退用户原路径。ZIP 解析校验偏移、重复项与解压上限 |
| JDBC URL 注入（MySQL `autoDeserialize` / `allowLoadLocalInfile`、PG `socketFactory` / `sslfactory`、H2 `INIT=RUNSCRIPT`） | URL 由桥接按用户确认过的**模板**渲染；属性只接受预设白名单（`generic` 预设允许任意属性，但确认页逐项展示）；`db_*` 工具（`db_read / db_execute / db_explain / db_inspect`）只能对既有连接执行 SQL，接触不到模板与属性 |
| 密码 | 经 stdin 到 JVM，不进日志、不进错误消息；`DriverManager.setLogWriter(null)`；桥接从不打印 URL |
| 子进程 | `windowsHide: true`（SDK 已有）、`stdio: pipe`、不经 shell；`jvmOptions` 属于信任确认的一部分（`-javaagent` 之类可注入代码） |
| 不做的事 | Java SecurityManager 已废弃（JEP 411），不指望 JVM 内沙箱；隔离靠进程边界 + 信任确认 |

---

## 10. 测试与验收

- **合约套件 v3**（`@dsh-data-center/driver-sdk/contract`）对 `jdbc:mysql / jdbc:postgresql / jdbc:oracle` 跑 Docker 三库，与原生包同一把尺子；真库矩阵新增三列。
- **错误样本表 / 词法样本表**：JDBC 包自己的样本（`SQLException` 形状），与原生包共享 SQL 样本。
- **桥接单测**：H2（内存）与 sqlite-jdbc 作为测试 fixture（devDependencies，不随包分发），覆盖 `hello / open / execute / 多结果集 / OUT / cancel / warnings / 流式截断 / 协议错误`；Java 侧只保留 `Bridge` 的协议单测。
- **Host**：`JdbcRegistry` 的 inspect / ticket / replay / 卸载单测；JVM 分组键（哪些配置共用、哪些独立；改全局 Java 设置后全部关闭）；Client 设置弹框 harness + 浏览器 E2E 一条「添加 JDBC 驱动」流程。
- **验收清单**：重启后自动出现且不启动 JVM；缺 Java 时产品可见并给出明确提示；**每个驱动组一个 JVM（在用的 `java` 进程数 = 在用的驱动组数），同驱动的两个配置共用一个，驱动类只加载一次（`-verbose:class` 日志里驱动类只出现一次）**；取消在 MySQL / PG / Oracle 上真打断；`SELECT` 100 万行按 `fetchSize` 续取、JVM 堆稳定；`CALL` 多结果集与 OUT 参数；PG aborted 事务的 `status()` 与 `commit()` 结果；卸载后会话被驱逐、JVM 退出、快照删除。

---

## 11. 分期与工作量（粗估）

| 期 | 内容 | 规模 |
|---|---|---|
| M1 骨架 | `Bridge.java` + jar 构建 + 协议 + `generic` 预设 + `JvmManager`（分组键、多实例）+ `java-detect` + `jar-inspect` + Host `JdbcRegistry` / RPC / 持久化 + 「驱动」弹框表单 | ≈ 1.5 周（Java 800–1200 行、TS 900 行、Client 400 行） |
| M2 现有产品预设 | `mysql / postgresql / oracle` 预设；MySQL facet 抽取与码表导出；PG `$n → ?` 改写；三库合约与真库矩阵 | ≈ 1 周 |
| M3 打磨 | 启动优化（AppCDS 可选）、可选精简 JRE 下载（jlink，每平台约 40 MB）、用户 JSON 预设、更多预设（SQL Server / DB2 / 达梦 / 金仓） | ≈ 1 周 |

每期 `npm run verify` + Docker 真库全绿后单独提交。

---

## 12. 风险与对策

| 风险 | 对策 |
|---|---|
| 用户机器没有 Java | 明确提示 + 指引；M3 可选精简 JRE；原生四包仍是默认路径 |
| 冷启动 1–2 s | 每个驱动组只付一次，之后复用到空闲退出；`idleMs` 5 min；`-XX:TieredStopAtLevel=1`；首连给"正在启动 Java 运行时"提示 |
| 驱动不遵守 JDBC 规范（部分国产驱动） | 全部 `Throwable` 兜底；`generic` 预设保守声明；`hello` 阶段就验证 `acceptsURL` 与元数据方法可用性 |
| 大结果 OOM | 预设流式策略 + 最多 `maxRows` 行并缓存前瞻行 + 按真实帧计量的 `maxBytes / maxCellBytes` + 单帧 32 MiB 硬上限；`-Xmx512m` 封顶（「驱动」弹框可调）；OOM 只让该驱动组的会话 `disconnect` |
| 取消失效（驱动 `cancel()` 阻塞） | `cancelGraceMs` 后杀该驱动组的 JVM；该组会话 `disconnect` 并可重连；其他驱动不受影响 |
| 同时在用的驱动组多，内存高于单 JVM 方案 | 按需启动 + 空闲退出；常见用法一两种数据库，与单 JVM 方案开销相同；3 组同时在用约 200–350 MB（B8 实测）；「驱动」弹框显示每个 JVM 的状态与占用 |
| 桥接 jar 与 TS 协议漂移 | `hello.bridgeVersion` 强校验；仓库提交 jar + `check:bridge` 在有 JDK 时重编译并比对源码哈希 |
| 事务真值不确定 | PG `25P02` 跟踪 + 原生包的隐式提交分类；无法证明时按契约报 `unknown` 并说明原因 |

---

## 附录 A：JVM 参数

| 参数 | 目的 |
|---|---|
| `-Xmx512m` | 每个 JVM（每个驱动组）的堆上限（「驱动」弹框「Java 运行时」的「最大堆内存」可调）；桥接只缓存每会话一批行，结果受 `fetchSize / maxBytes` 约束 |
| `-XX:+UseSerialGC` | 小堆下最低开销的 GC |
| `-XX:TieredStopAtLevel=1` | 只用 C1：启动快；桥接是 IO 密集，不需要峰值性能 |
| `-Xss512k` | 每会话一个线程，降低线程栈开销 |
| `-XX:-UsePerfData` | 不写 `hsperfdata` 文件 |
| `-Dfile.encoding=UTF-8 -Dsun.stdout.encoding=UTF-8 -Dsun.stderr.encoding=UTF-8` | Windows 上中文标识符 / 消息不乱码（Java 17 及以下必需） |
| `-Djava.awt.headless=true` | 某些驱动初始化 AWT |
| `-cp bridge.jar;<driver.jar…>` | 系统类路径 = 桥接 + 该驱动组的驱动 jar 快照；驱动类由此只加载一次，没有额外的类加载器 |

## 附录 B：待探针验证的行为清单（实现前用 Docker 三库 + 真驱动跑一遍）

| # | 问题 | 影响的设计点 |
|---|---|---|
| B1 | Connector/J 8.4：`useCursorFetch=true` 下放弃未读完游标（`close()` 与 `cancel()+close()`）后连接是否立即可用 | §5.3 |
| B2 | pgjdbc 42：`commit()` 在 aborted 事务上是否抛异常 / 返回什么；`25P02` 是否总出现在首条失败语句 | §6.5 |
| B3 | ojdbc 23：`Statement.cancel()` 对长查询的异常类名与 ORA 码；`SLEEP` 取消是否正常返回 | §5.2 |
| B4 | pgjdbc 在 `autoCommit=false` 下 `getFetchSize` 是否真的分批（观察服务端游标） | §6.2 |
| B5 | 三驱动的 `getWarnings()` 在 `CALL` / PL/SQL 编译后的返回时机 | §6.1 |
| B6 | `getTableName / getSchemaName` 在三驱动上的填充情况（决定 `editable` 与 `source`） | §6.3 |
| B7 | 达梦 / 金仓 JDBC 对 `DatabaseMetaData` 与 `getMoreResults` 的支持程度（为 M3 预设铺路） | §6.7 |
| B8 | 实测最小 JVM（附录 A 参数）分别加载 Connector/J / pgjdbc / ojdbc 后的 RSS、启动到 `hello` 的耗时，以及三者同时运行的总占用 | §4.4 资源表 |
