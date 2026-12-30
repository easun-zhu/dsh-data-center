# 连接管理

本页说明 dsh-data-center 里连接的完整生命周期：由 DriverPack 的 `ProductManifest` 渲染出的新建 / 编辑表单、密码等秘密如何只落 DSH 凭据记录、只读与环境标签的含义、「连接」/「断开」保留的会话、连接文件的导入 / 导出、目标失效后的重绑，以及在「驱动」弹框里通过本地 JDBC jar 接入数据库的用户视角。驱动的安装见 [install.md](install.md)，各产品的能力见 [../drivers/support-matrix.md](../drivers/support-matrix.md)，JDBC 桥的内部结构见 [../drivers/jdbc-bridge.md](../drivers/jdbc-bridge.md)。

## 目录

- [新建与编辑连接](#新建与编辑连接)
- [凭据与秘密槽](#凭据与秘密槽)
- [只读连接如何强制](#只读连接如何强制)
- [显式连接与断开](#显式连接与断开)
- [导入与导出连接文件](#导入与导出连接文件)
- [目标失效与重绑](#目标失效与重绑)
- [通过 JDBC 接入（用户视角）](#通过-jdbc-接入用户视角)
- [连接列表的键盘与右键菜单](#连接列表的键盘与右键菜单)
- [相关页面](#相关页面)

## 新建与编辑连接

连接表单完全由驱动提供，没有任何写死的字段。产品下拉只列出**已安装** DriverPack 声明的产品；每个产品的 `ProductManifest` 用 `fields`（`FieldSpec`，含角色 / 默认值 / 选项）与 `secretSlots`（`SecretSlotSpec`）描述表单，客户端只按 `FieldSpec` 逐项渲染，Host 在保存前按同一份 manifest 校验。核心包自己不带任何数据库驱动：一个驱动都不装时核心照样启动、连接列表照常可读，只是缺驱动的连接行显示「需安装驱动」，「驱动」与「诊断」弹框里显示「没有已安装的驱动」。

内置产品的字段如下；其他 DriverPack 的字段以它自己的 manifest 为准。

| 产品 | 字段 | 默认值 | 说明 |
|---|---|---|---|
| MySQL | `host` · `port` · `user` · `database` · `tls` | `port` 3306，`tls` `prefer` | `database` 可空；`tls` 五档，含 `verify-ca` |
| OceanBase（MySQL 模式，原生） | `host` · `port` · `access` · `user` · `tenant` · `cluster` · `service` · `database` · `tls` | `access=observer`；端口随接入方式：OBServer 2881 / ODP 2883；`tls=disabled` | `access` 选择 `observer / odp-cluster / odp-service / raw-observer / raw-odp`；表单按接入方式只显示需要的路由字段（直连显示租户，ODP 集群显示租户和集群，ODP SERVICE 只显示 SERVICE，完整登录名隐藏三者），规则见下文 |
| PostgreSQL ≥ 12 | `host` · `port` · `user` · `database` · `ssl` | `port` 5432，`ssl` `disabled` | `database` 可空，留空按用户名；`ssl` 为 `disabled / prefer / require / verify-full` |
| SQLite | `path` · `busyTimeoutMs` | — | `path` 填 `:memory:` 或文件路径 |
| Oracle ≥ 12c | `host` · `port` · `user` · `service` · `tls` | `port` 1521，`tls` `disabled` | `service` 必填 |

TLS / SSL 各档语义统一按 libpq：

| 档位 | 含义 |
|---|---|
| `disabled` | 明文发送凭据（需显式选择）；生产或不可信网络请选择其他模式 |
| `prefer` | 尝试加密，服务器不支持则回退明文，不校验证书 |
| `require` | 只加密，不校验证书 |
| `verify-ca` | 校验证书链，不校验主机名 |
| `verify-full` | 校验证书链与主机名 |

`sslCa` 留空时使用系统信任库。MySQL 原生新建连接默认 `prefer`；其他支持 TLS/SSL 的内置产品新建连接默认 `disabled`。已有连接保留已保存的 TLS / SSL 值，编辑时可单独调整。

「环境」是一个自由填写的标签（如 `prod` / `uat` / `dev`），填了才显示：它以胶囊或色条出现在连接列表、工具栏与 AI 面板上，也是审批卡的第一行（`prod · [db_execute] …`）。「颜色」给这个标签配色，默认 `neutral` 即不配色。两者只是提示，不改变执行语义。「只读」开关的含义见下文。

「测试连接」只做探测：用当前草稿解析出连接定义并探测能力，返回服务器版本、`versionSupported`、特性 / 事实与耗时 `probeMs`，不会写入任何记录。

## 凭据与秘密槽

密码、令牌等秘密从不进入连接记录本身。每个产品的 `SecretSlotSpec` 声明有哪些秘密槽（如 `password`）；保存时秘密只经 `CredentialStorePort` 写入 DSH 的 record API（`readRecord` / `modifyRecord` / `deleteRecord`），连接记录只携带 `credentialKeys[slot]`——指向凭据记录的键。

键的语法遵循 DSH 的 `<scope>/<id>`：正式键是 `dsh-data-center/c<连接 id 的哈希前缀>-<槽名>`，保存过程中产生的暂存键在末尾多一段随机 nonce。

替换秘密时的顺序：

1. 持久化保存意图（durable intent）。
2. 用暂存键写入新的凭据记录。
3. 提交时原子地把连接记录的 `credentialKeys` 切到新键。
4. 提交后的 outbox 删除旧键。

中途失败或崩溃，旧连接仍引用的凭据不会被覆盖或删除；遗留的暂存键会被回收。

也可以不填值而显式引用环境变量（`env` 绑定）。记录绑定永远不会退化成猜测的环境变量名；只有在没有任何凭据服务挂载时，显式命名的环境引用才直接从启动环境读取。表单通过 `planSecrets` / `secretSlotIssues` 规划各槽的去向，没动过的环境绑定不会被丢弃。

## 只读连接如何强制

勾上「只读」后，限制落在驱动层，而不只是界面提示：

| 数据库 | 做法 |
|---|---|
| MySQL | `SET SESSION TRANSACTION READ ONLY` 并回读验证 |
| PostgreSQL | 读 `transaction_read_only` 验证 |
| SQLite | 以只读方式打开文件 |
| Oracle | 无会话级只读，只在策略层限制 |

## 显式连接与断开

点「连接」只保留一条 Host 持有的内存会话 `pinned-browse`，供短元数据读取复用：默认空闲 15 分钟（`browse.idleMs`）后释放，全局最多 4 条（`browse.maxPinned`），并计入会话配额。它不是通用连接池——SQL 运行、事务、游标续取与导出任务各自持有自己的租约，不走这条会话。

「断开」是连接级取消：取消并回滚这条连接上由操作持有的资源，但不删连接记录，也不改它的 generation。

## 导入与导出连接文件

连接列表的「导出 / 导入」就是连接文件入口。导出写到域 `dsh-data-center/connections`，每条只含名称、`driverId`、`productId`、字段选项、秘密槽名、`readOnly`、环境与颜色，**不含秘密**。

导入先给预览，确认后返回 `{ imported, skipped }`，每个跳过项带 `reason`：

| `reason` | 含义 |
|---|---|
| `driver-missing` | 驱动未安装 |
| `product-missing` | 驱动在，但不声明该产品 |
| `invalid` | 条目本身不合法，`detail` 给出原因 |
| `duplicate-name` | 已有同名连接，且没有以覆盖方式导入 |

以覆盖方式（`overwrite`）导入时，已有连接的环境绑定保留，记录绑定合并。

## 目标失效与重绑

修改连接、凭据、驱动或策略都会把旧 generation fence 掉：基于旧目标的审批、表编辑预览与结果续取随之失效。SQL 标签保留文本并提示「目标已变更（rev …），请重绑」或「重绑到当前连接」，必须由你显式重绑；不重绑就执行会被拒绝，绝不回退到某个默认连接。标签一侧的行为见 [sql-editor.md](sql-editor.md#sql-标签与显式目标)。

## 通过 JDBC 接入（用户视角）

需要 Java 11+。整个过程在页头「驱动」弹框里完成，结果是一个普通的 DriverPack：保存后它与原生包一样出现在产品下拉里。

- **Java 运行时**：弹框里有一行 Java 目录。检测顺序是：先用在弹框里指定的目录，再依次找 `JAVA_HOME`、`PATH`、常见安装目录。
- **选路径**：桌面版的 Java 目录经 `__DSH_DIRECTORY_PICKER__` 打开系统文件夹对话框，驱动 jar 经文件选择并由 `__DSH_HOST_PATHS__.pathFor` 换成 Host 侧路径，不必手输。Web 页面没有这两座桥：选择按钮不出现，手输路径是唯一方式。
- **识别 → 信任 → 测试加载 → 保存**：jar 是任意代码，所以先只读识别（读出数据库类型 / 驱动类），你确认信任后才在一个用完即弃的 JVM 里测试加载，通过后保存为普通驱动包。可信 jar 复制到数据目录的快照里运行；Host 重启时重放已保存的配置，jar 字节变了的标为「需要重新确认」。
- **内置产品的附加方式**：MySQL / PostgreSQL / Oracle / OceanBase（MySQL 模式、Oracle 模式）的 JDBC 配置复用 `database-kit` 的 SQL 兼容内核（词法、方言、目录 / 计划 / 会话 facet 与错误表），所以对象浏览、执行计划与会话管理照常可用。OceanBase 的驱动类为 `com.oceanbase.jdbc.Driver`，URL 形如 `jdbc:oceanbase://host:port/schema`。原生与 JDBC 共用同一组字段，新建与编辑表单也按接入方式显示/隐藏路由字段：选择接入方式后，`observer` 拼成 `user@tenant`，`odp-cluster` 拼成 `user@tenant#cluster`，`odp-service` 拼成 `user@SERVICE:service`，完整登录名模式原样传递 `cluster:tenant:user` 等格式。直连 OBServer 不能带集群名；ODP 集群与 SERVICE 二选一。端口留空按接入方式使用 2881 或 2883。OceanBase Oracle 模式没有原生 Thin 产品，使用本节的 JDBC 方式连接。
- **自定义数据库**：达梦、TiDB、Kingbase 等选一个兼容模式（MySQL / PostgreSQL / Oracle）。通用模式下对象浏览走 `DatabaseMetaData`，执行计划与服务器会话管理不可用。
- **运行中的 JVM**：每个驱动组一个 JVM——数据库类型 / 驱动类 / jar 字节 / Java 目录 / JVM 选项全部相同才共用；弹框里列出运行中的 JVM，「卸载」会关闭对应 JVM。

JDBC 预设新建时也默认关闭 TLS：MySQL（含 MySQL 兼容模式）默认 `sslMode=DISABLED`，PostgreSQL（含 PostgreSQL 兼容模式）默认 `sslmode=disable`，OceanBase 两种模式默认 `useSSL=false`；Oracle Thin 预设使用明文 TCP URL。需要加密时在 JDBC 驱动的「连接属性」中显式修改对应参数；Oracle Thin 需把 URL 模板改为 `tcps`。

取消走 `Statement.cancel()`：PostgreSQL 与 Oracle 上会话可继续使用；Connector/J 开启服务器端游标（预设默认 `useCursorFetch=true`）时驱动会关闭连接，本次会话如实报 `disconnect`，重连即可。

## 连接列表的键盘与右键菜单

连接以卡片展示，整张卡片都可以按住并上下拖动，移过另一张卡片的中线后即插到它的上方或下方，松手后顺序保存在本地 workspace 的 `layout.connectionsOrder` 中；重开工作台后保持该顺序。新建或新导入的连接追加在末尾，删除的连接自动忽略。过滤状态下仍可把卡片拖到可见目标的上/下方。也可以聚焦卡片后按 `Alt+↑` / `Alt+↓` 移动。

连接列表支持 ↑ / ↓ 移动焦点、Home / End 跳到首尾、菜单键打开右键菜单。点击或键盘选中连接会把它设为当前工作连接（新建标签继承它、右侧 AI 面板绑定它）；如果该连接已有 SQL 标签，中央编辑区会切到它最近使用的一个，没有则当前编辑页保持不变，也不会主动连接或改写标签目标。右键菜单项：连接 / 断开 / 刷新 / 打开对象浏览 / 新建 SQL 标签 / 编辑 / 删除。列表上方的「搜索连接与对象」框输入 ≥ 2 个字符时搜当前连接的对象，命中直达。

## 相关页面

- [README.md](README.md)：工作台总览与界面布局
- [install.md](install.md)：把插件与驱动装进 profile
- [sql-editor.md](sql-editor.md)：SQL 标签如何绑定连接与命名空间
- [settings.md](settings.md)：五个设置弹框与部署限制
- [../drivers/support-matrix.md](../drivers/support-matrix.md)：各数据库的能力矩阵
- [../drivers/jdbc-bridge.md](../drivers/jdbc-bridge.md)：JDBC 桥的内部结构与信任模型
