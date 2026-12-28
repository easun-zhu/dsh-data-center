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

内置四个产品的字段如下；其他 DriverPack 的字段以它自己的 manifest 为准。

| 产品 | 字段 | 默认值 | 说明 |
|---|---|---|---|
| MySQL / OB-MySQL | `host` · `port` · `user` · `database` · `tls` | `port` 3306，`tls` `verify-full` | `database` 可空；`tls` 五档，含 `verify-ca` |
| PostgreSQL ≥ 12 | `host` · `port` · `user` · `database` · `ssl` | `port` 5432，`ssl` `verify-full` | `database` 可空，留空按用户名；`ssl` 为 `disabled / prefer / require / verify-full` |
| SQLite | `path` · `busyTimeoutMs` | — | `path` 填 `:memory:` 或文件路径 |
| Oracle ≥ 12c / OB-Oracle | `host` · `port` · `user` · `service` · `tls` | `port` 1521，`tls` `require` | `service` 必填；OB-Oracle 的 `user` 可填 `user@tenant#cluster` |

TLS / SSL 各档语义统一按 libpq：

| 档位 | 含义 |
|---|---|
| `disabled` | 明文发送凭据，仅限明确可信的本机测试 |
| `prefer` | 尝试加密，服务器不支持则回退明文，不校验证书 |
| `require` | 只加密，不校验证书 |
| `verify-ca` | 校验证书链，不校验主机名 |
| `verify-full` | 校验证书链与主机名 |

`sslCa` 留空时使用系统信任库。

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
| Oracle / OB-Oracle | 无会话级只读，只在策略层限制 |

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
- **内置产品的附加方式**：MySQL / PostgreSQL / Oracle 的 JDBC 配置会多出一种连接方式，复用各自原生包的知识（词法 profile、方言、目录 / 计划 / 会话 facet、错误表），所以对象浏览、执行计划与会话管理照常可用。
- **自定义数据库**：达梦、TiDB、Kingbase 等选一个兼容模式（MySQL / PostgreSQL / Oracle）。通用模式下对象浏览走 `DatabaseMetaData`，执行计划与服务器会话管理不可用。
- **运行中的 JVM**：每个驱动组一个 JVM——数据库类型 / 驱动类 / jar 字节 / Java 目录 / JVM 选项全部相同才共用；弹框里列出运行中的 JVM，「卸载」会关闭对应 JVM。

取消走 `Statement.cancel()`：PostgreSQL 与 Oracle 上会话可继续使用；Connector/J 开启服务器端游标（预设默认 `useCursorFetch=true`）时驱动会关闭连接，本次会话如实报 `disconnect`，重连即可。

## 连接列表的键盘与右键菜单

连接列表支持 ↑ / ↓ 移动、Home / End 跳到首尾、菜单键打开右键菜单。右键菜单项：连接 / 断开 / 刷新 / 打开对象浏览 / 新建 SQL 标签 / 编辑 / 删除。列表上方的「搜索连接与对象」框输入 ≥ 2 个字符时搜当前连接的对象，命中直达。

## 相关页面

- [README.md](README.md)：工作台总览与界面布局
- [install.md](install.md)：把插件与驱动装进 profile
- [sql-editor.md](sql-editor.md)：SQL 标签如何绑定连接与命名空间
- [settings.md](settings.md)：五个设置弹框与部署限制
- [../drivers/support-matrix.md](../drivers/support-matrix.md)：各数据库的能力矩阵
- [../drivers/jdbc-bridge.md](../drivers/jdbc-bridge.md)：JDBC 桥的内部结构与信任模型
