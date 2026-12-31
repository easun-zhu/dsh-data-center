# dsh-data-center 文档

本页是 dsh-data-center（DeepSeek Harness 的多数据库工作台 + 带审批门的 AI DBA 工具）的文档索引：说明这套文档怎么分类、每页回答什么问题、写文档时遵守的约定。功能的完整走读与截图在仓库 [README](../README.md)，随包发布的英文说明在 [DETAIL.md](../packages/data-center/docs/DETAIL.md)，本页都不重复。

## 怎么用这套文档

文档分两类。读一页之前先看它属于哪一类，这决定了它能否当作现状来引用。

| 类别 | 范围 | 含义 | 维护 |
|---|---|---|---|
| 当前契约 | 本页、`user/`、`drivers/`、`architecture/`、`development/`、`verification/release-verification.md` | 必须描述已发布的代码；页面不写日期 | 由 `npm run check:docs` 守护：缺页、过期说法、断链都会让检查失败 |
| 历史记录 | `design/`、`verification/records/` | 冻结的设计 / 方案 / 验证记录，带日期横幅 | 不再更新，只作为来龙去脉的参考 |

语言策略：`docs/` 下的深入文档以简体中文为权威；仓库默认首页 [README.md](../README.md) 为英文，[README.zh.md](../README.zh.md) 是中文镜像；`packages/data-center/docs/DETAIL.md` 随包发布、为英文，供 DSH 插件详情页展示。

## 按需索引

| 我想… | 看这里 |
|---|---|
| 安装、启用、更新或卸载插件 | [安装与启用](user/install.md) |
| 五分钟把插件跑一遍，或弄清界面布局与快捷键 | [用户指南](user/README.md) |
| 新建 / 编辑连接，凭据、环境标签、只读，或从 JDBC 用户的视角接入 | [连接管理](user/connections.md) |
| 写和执行 SQL、格式化、SQL 脚本树、取消与超时 | [SQL 编辑器](user/sql-editor.md) |
| 看结果、操作网格、复制、导出成文件 | [结果网格与导出](user/results-and-export.md) |
| 手动事务、保存点、看实际执行计划 | [事务与执行计划](user/transactions-and-plans.md) |
| 浏览库表、看 DDL、编辑表数据、管服务器会话 | [对象浏览与数据编辑](user/object-browser-and-editing.md) |
| 查执行历史、管理后台任务与产物 | [历史与任务](user/history-and-tasks.md) |
| 让 AI 查库 / 改数据，理解审批卡与 AI 策略 | [AI DBA 工具与审批门](user/ai-dba.md) |
| 改设置：五个弹框、运行限制、导出默认 | [设置与配置](user/settings.md) |
| 装不上、连不上、工具不出现 | [故障排查](user/troubleshooting.md) |
| 知道支持哪些数据库、每个驱动包带什么 | [支持的数据库与驱动包](drivers/README.md) |
| 查产品 × 能力、Config、RPC、AI 工具的精确契约 | [支持矩阵](drivers/support-matrix.md) |
| 理解 JDBC 桥：jar 怎么跑、JVM 怎么分组、Java 怎么找 | [JDBC 桥内部](drivers/jdbc-bridge.md) |
| 写一个新数据库的驱动包 | [DriverPack 接入指南](../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md) · [最小示例](../packages/driver-sdk/examples/minimal-driver.ts) |
| 理解 Host / Client / 驱动包怎么分层 | [架构概览](architecture/README.md) |
| 理解租约、会话、generation 失效、zombie 句柄 | [受管运行时与会话](architecture/runtime-and-sessions.md) |
| 理解四个存储域、`schemaVersion`、outbox | [存储域](architecture/storage-domains.md) |
| 理解 RPC 怎么生成、审计、事件流、`traceId` | [RPC、审计与事件流](architecture/rpc-and-events.md) |
| 理解 Client 分块、槽位、体积预算 | [Client 分块与槽位](architecture/client-modules.md) |
| 理解 `database-dba` 预设怎么注册、`db_*` 工具怎么挂 | [Agent 工具与预设](architecture/agent-tools-and-preset.md) |
| 理解凭据、审批门、jar 信任链、owner-only Remote 这些安全边界 | [安全与信任边界](architecture/security-and-trust.md) |
| 在本机开发：构建、检查、测试、版本兼容 | [开发概览](development/README.md) · [构建与检查门](development/build-and-checks.md) · [测试](development/testing.md) · [DSH 版本兼容](development/compatibility.md) |
| 发版前怎么验证 | [发布验证流程](verification/release-verification.md) |
| 发到 npm、生成 Discover 页的插件索引、提交到社区市场 | [发布与上架](development/publishing.md) |
| 看功能走读与截图，或 DSH 插件详情页的英文说明 | [仓库 README](../README.md) · [DETAIL.md](../packages/data-center/docs/DETAIL.md) |
| 翻旧设计稿或旧验证记录 | [验证记录索引](verification/README.md) · [设计记录索引](design/README.md) |

## 页面一览

```text
docs/README.md                               文档索引：按需索引、页面一览、版本锚点、文档约定
docs/user/README.md                          用户指南总览：快速上手、界面布局、指南目录
docs/user/install.md                         安装与启用：前置、构建、装进 profile、首次启动、更新 / 卸载
docs/user/connections.md                     连接管理（含 JDBC 用户视角）
docs/user/sql-editor.md                      SQL 编辑器
docs/user/results-and-export.md              结果网格与导出
docs/user/transactions-and-plans.md          事务与执行计划
docs/user/object-browser-and-editing.md      对象浏览与数据编辑
docs/user/history-and-tasks.md               历史与任务
docs/user/ai-dba.md                          AI DBA 工具与审批门
docs/user/settings.md                        设置与配置
docs/user/troubleshooting.md                 故障排查
docs/drivers/README.md                       支持的数据库与驱动包
docs/drivers/support-matrix.md               支持矩阵（产品 × 能力、Config、RPC、AI 工具）
docs/drivers/jdbc-bridge.md                  JDBC 桥内部
docs/architecture/README.md                  架构概览
docs/architecture/runtime-and-sessions.md    受管运行时与会话
docs/architecture/storage-domains.md         存储域
docs/architecture/rpc-and-events.md          RPC、审计与事件流
docs/architecture/client-modules.md          Client 分块与槽位
docs/architecture/agent-tools-and-preset.md  Agent 工具与预设
docs/architecture/security-and-trust.md       安全与信任边界
docs/development/README.md                   开发概览
docs/development/build-and-checks.md         构建与检查门
docs/development/testing.md                  测试
docs/development/compatibility.md            DSH 版本兼容
docs/development/publishing.md               发布与上架：npm 发布顺序、插件索引、GitHub Pages、awesome-dsh-plugin
docs/verification/README.md                  验证记录索引（历史）
docs/verification/release-verification.md    发布验证流程
docs/verification/records/                   冻结的验证记录（历史）
docs/design/README.md                        设计记录索引（历史）
docs/design/*.md                             冻结的设计 / 方案文档（历史）
```

## 版本锚点

| 项 | 值 | 出处 |
|---|---|---|
| 插件版本 | `0.4.3`（根 `package.json` 与 `packages/data-center/package.json` 必须一致，`check:docs` 会核对） | `package.json` |
| DSH | `engines.dsh` `>=0.4.0-rc.1`，核心与六个驱动包相同；有 `engines.dsh` 时 DSH 只检查它 | `packages/data-center/package.json`、`packages/driver-*/package.json` |
| Node | `>=24.0.0`，仅构建需要 | `package.json` |
| Java | 11+，仅 JDBC 桥 | `packages/driver-jdbc/src/java-detect.ts` |
| Driver API | `apiVersion 3` | `packages/driver-sdk/src/wire.ts` |

版本兼容的原理与下界的来历见 [DSH 版本兼容](development/compatibility.md)。

## 文档约定

- 每页只有一个 H1 作标题；第一段说明本页讲什么、不讲什么、指向哪页。
- 标题层级不跳级（H2 下用 H3）；H2 超过 4 个才加「目录」。
- 当前契约页用现在时直述代码，不写日期，不用「v3 / 新版 / 当前版本」这类相对说法；版本事实写出标识符，如 `engines.dsh` `>=0.4.0-rc.1`。
- 链接用相对路径，锚点只用标题锚（`#slug`），不用行号；能链接就不复述。
- 代码块标注语言（`bash` / `powershell` / `sql` / `ts` / `json` / `yaml` / `text`）；命令后按需给出预期输出。
- 枚举用表格（表头 + 对齐行）。
- 一段一行，LF 换行，UTF-8 无 BOM，文件末尾保留换行。
- 第二人称「你」，直述现状，不用「我们」，不用感叹号；UI 标签用「」并与 `packages/data-center/locale/zh.json` 及源码里的中文源 key 一致；术语首次出现给英文，如「驱动包 (DriverPack)」；中英文之间留空格。
- 不臆造：无法核实的细节省略，数字从 README 或配置复制。
- 每页以「相关页面」收尾（3–6 个链接）；改动后运行 `npm run check:docs`。

## 贡献文档

- 新页面放进对应目录：用户操作进 `user/`，驱动与数据库差异进 `drivers/`，实现原理进 `architecture/`，开发流程进 `development/`，发布验证进 `verification/`；文件名用小写 kebab-case 英文。
- 写完后在本页「按需索引」加一行（「我想…」指向新页），并在「页面一览」的树里加一行。
- `docs/` 下的新页会自动纳入 `scripts/check-docs.mjs`（它扫描 `docs/**/*.md`，只排除 `design/` 与 `verification/records/`），缺页、过期说法与断链都会被 `npm run check:docs` 拦住；本页没列出新页同样会报错。
- 带日期的设计稿或验证记录属于历史记录：放 `design/` 或 `verification/records/`，加日期横幅，不进「按需索引」。
- 只改当前契约页时不要顺手改历史记录；历史记录只增不改。

## 相关页面

- [仓库 README](../README.md) — 功能走读与截图
- [DETAIL.md](../packages/data-center/docs/DETAIL.md) — 随包发布的英文说明
- [用户指南](user/README.md) — 从这里开始使用插件
- [开发概览](development/README.md) — 想改代码先看这页
- [验证记录索引](verification/README.md) · [设计记录索引](design/README.md) — 历史记录
