# @dsh-data-center/driver-oceanbase 实现说明

> 独立的内嵌 OceanBase DriverPack。驱动 id `oceanbase`，版本 `1.0.2`，当前原生产品 `oceanbase-mysql`，经 `mysql2` 直接连接 OBServer 或 ODP / OBProxy。OceanBase Oracle 租户不伪装成 Oracle Thin：它由 `driver-jdbc` 的 `oceanbase-oracle` 预设通过 OceanBase Connector/J 连接，二者共用同一套连接路由知识。接口见 [DriverPack 接入指南](../driver-sdk/docs/DRIVER-PACK-GUIDE.md)。

## 边界

OceanBase 的兼容模式决定 SQL 方言、类型和字典；“直连 OBServer / 经 ODP”只决定接入路径，不是数据库产品或 SQL 方言。因此实现拆成三层：

- `database-kit/oceanbase`：接入方式、登录标识拼装、默认端口、校验。内嵌与 JDBC 都调用这一处。
- `database-kit/mysql`：MySQL 兼容内核，含会话、OFFSET 分页、目录、计划、错误分类、方言和编辑构造。
- `driver-oceanbase`：OceanBase 产品清单、配置解析、服务器模式校验和运行时装配。

内嵌 Oracle 目前不成立：Oracle 模式需要 OceanBase 自己的协议扩展与类型编解码，`node-oracledb` 走 Oracle Net，`mysql2` 也无法完整处理 OceanBase Oracle 的扩展类型。仓库不为“看起来能连”保留一条不可靠路径；Oracle 模式由 Connector/J 提供完整支持。未来若提供基于官方 OceanBase Connector/C 的原生传输，只需实现同一个 `MysqlSession` 传输接口，不必改连接表单、路由或知识层。

## 接入方式与登录标识

| `access` | 适用路径 | 登录标识 | 默认端口 |
|---|---|---|---|
| `observer` | 直连 OBServer | `user@tenant` | 2881 |
| `odp-cluster` | ODP 按租户和集群路由 | `user@tenant#cluster` | 2883 |
| `odp-service` | ODP 按 SERVICE 路由 | `user@SERVICE:service` | 2883 |
| `raw-observer` | 直连，云上简写或其他专有格式 | 用户原样填写 | 2881 |
| `raw-odp` | 经 ODP，使用完整登录名 | 用户原样填写 | 2883 |

接入方式明确决定登录格式，不从端口猜测。端口留空时才使用上表默认值，部署在非标准端口时必须显式填写。选择某个接入方式后，不相关的旧字段会被忽略，不会悄悄拼进用户名。

- 结构化用户、租户、集群和 SERVICE 不允许包含 `@ # :` 或空白，避免把两个字段拼出第三种身份。
- 完整登录名模式保留 `cluster:tenant:user` 等格式，不去反向解析。
- 直连只填租户；把集群名带给直连 OBServer 会被拒绝。
- SERVICE 与租户 / 集群互斥，由 `odp-service` 模式强制。

实现和单测在 [access.ts](../database-kit/src/oceanbase/access.ts)。

## 清单与连接

`manifest.ts` 只注册 `oceanbase-mysql` 一个产品。字段由公共连接规则与 TLS 字段组成：

- 主机、可空端口、接入方式、用户、租户、集群、SERVICE、可空数据库。表单按接入方式显示需要的路由字段：直连 OBServer 只显示租户；ODP 集群显示租户和集群；ODP SERVICE 只显示 SERVICE；完整登录名模式隐藏这三个字段。
- TLS 使用 MySQL 的 `disabled / prefer / require / verify-ca / verify-full`，新建连接默认 `disabled`（明文，生产或不可信网络建议显式选择 `verify-full`），支持 CA、客户端证书和私钥。
- `database` 是可空默认命名空间；SQL 标签运行前仍须有数据库。连接新 namespace 时直接以该数据库建立物理会话。

`config.ts` 先解析 OceanBase 身份，再得到标准 mysql2 配置。`runtime.ts` 复用共享连接逻辑：取消安全的拨号、TLS 身份校验、`prefer` 明文回退、连接超时和次级管理连接。`MysqlSession.initialize()` 在用户 SQL 前读取 `@@ob_compatibility_mode`；选择 MySQL 产品却连到 ORACLE 租户时以 `DC_SERVER_MODE_MISMATCH` 拒绝连接。

## 能力与会话

产品声明并实现 MySQL 兼容模式下的 13 项能力：

- 参数执行与 OUT / INOUT `CALL`、协议取消、OFFSET 分页及多结果集。
- 托管事务、四种隔离级别、只读 begin 和保存点。
- 目录浏览、DDL、例程、搜索、估计计划、实跑计划、会话列表与 KILL。
- 参数化 INSERT / UPDATE / DELETE 和多行 INSERT。

- **有界读取**：无参数和带参数的分页候选都包成 `LIMIT maxRows+1 OFFSET offset`；包装被拒时不会退回无界全表查询。每页重跑原语句，因此结果不在 Node 堆内累计；没有 `ORDER BY` 时不保证页间顺序。
- **服务端超时**：`timeouts.statementMs` 转成 `SET SESSION ob_query_timeout`，OceanBase 变量单位是微秒。权限或版本不支持时保留 Host 计时并如实报告 `facts.statementTimeout = 'host'`。
- **计划和目录**：共享 MySQL 内核能解析 OceanBase 的传统 EXPLAIN、扁平 JSON 算符数组和虚线 ANALYZE 表。`planner.analyze` 不按版本字符串猜测，`probe()` 实跑决定支持、权限不足或不支持。
- **错误**：MySQL 错误码之外还识别 OceanBase 负数错误码及其 16 位补码传输形式，覆盖取消、超时、死锁和断连。
- **只读和取消**：只读会话会设置并回读服务器状态；取消先核对活动 SQL，再经第二条连接 `KILL QUERY`，不会误杀已经开始的下一句。

## OBServer 与 ODP

OBServer 和 ODP 共用同一传输实现；差别只在登录标识、默认端口和部署提供的系统视图权限。

- 直连 OBServer：`access=observer`，仅填租户。
- ODP 集群路由：`access=odp-cluster`，填写租户与集群；默认 2883。
- ODP 主备服务：`access=odp-service`，只填 SERVICE。
- ODP 是否暴露会话视图、是否允许 KILL 取决于代理部署和权限；能力探针会按当前连接降级，host 侧不会仅凭“经 ODP”就宣称所有管理能力可用。

## 实机验证

本机 Docker 环境已验证：

- OceanBase CE 4.4.2.1，直连 OBServer `127.0.0.1:2881`。
- ODP 4.3.5.0-3，路由到同一集群，`root@test#obcluster` 经宿主映射端口完成真实连接；ODP 容器内监听 2883，省略端口的 2883 推导由连接解析测试覆盖。
- `test/integration/oceanbase-native.integration.test.ts` 覆盖兼容模式校验、探针、绑定值、DDL/DML、分页、目录、计划、事务与保存点；设置 `DC_OB_URL` 和 `DC_OB_ODP_URL` 运行。
- `test/integration/driver-matrix.integration.test.ts` 的原生 OceanBase 目标也走本包。
- 单元测试在 `test/drivers/oceanbase.test.ts`，共享身份规则同时由 JDBC 测试覆盖。

ODP SERVICE 路由与 OceanBase 企业版 Oracle 租户没有本地实机：前者受 ODP 服务名配置限制，后者需要商业版 Oracle 租户。Oracle 的 SQL 知识、位置绑定和编辑语义由 JDBC 测试覆盖，不会通过社区版 MySQL 租户冒充验证。
