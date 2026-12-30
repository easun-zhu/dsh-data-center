# 安装与启用

本页说明怎么把 dsh-data-center 从源码构建、装进一个 DSH profile、首次启动时该看到什么，以及怎么更新、卸载与判断装不上的原因。连接怎么建在 [连接管理](connections.md)，装不上时的逐项排查在 [故障排查](troubleshooting.md)，DSH 版本兼容的原理在 [DSH 版本兼容](../development/compatibility.md)；本页只给操作步骤与结论。

## 目录

- [前置条件](#前置条件)
- [从 npm 安装](#从-npm-安装)
- [从源码构建](#从源码构建)
- [装进 profile](#装进-profile)
- [首次启动](#首次启动)
- [更新与卸载](#更新与卸载)
- [验证安装](#验证安装)
- [常见安装问题](#常见安装问题)

## 前置条件

| 项 | 要求 | 何时需要 | 怎么确认 |
|---|---|---|---|
| DeepSeek Harness（DSH） | `>=0.4.0-rc.1` | 始终 | `dsh --version`，或通过 Inspect 查询 Host `Runtime.getVersion` |
| Node | `>=24.0.0` | 仅构建 | `node --version` |
| npm | 随 Node | 仅构建（npm workspaces） | `npm --version` |
| Java | 11+ | 仅 JDBC 驱动（`driver-jdbc`） | 「驱动」弹框的「测试」，或 `java -version` |

### DSH 版本

核心 `packages/data-center/package.json` 与六个驱动包（`driver-mysql` / `driver-oceanbase` / `driver-postgres` / `driver-sqlite` / `driver-oracle` / `driver-jdbc`）的 `engines.dsh` 都是 `>=0.4.0-rc.1`。只要 `engines.dsh` 存在，DSH 只检查它，`peerDependencies` 里的 `@deepseek-ai/dsh-*` 范围被忽略。比较器带预发布后缀时预发布版本本身也能匹配：`>=0.4.0-rc.1` 接受 `0.4.0-rc.1` / `0.4.0-rc.2` / `0.4.0` / `0.4.1` / `0.5.0`，拒绝 `0.4.0-alpha.3` / `0.3.0-rc.4` / `0.3.0`。不满足时 DSH 拒绝加载，返回 `incompatible-version` 代码并带 `runtimeVersion`。

下界不能更低：`database-dba` 预设模板（`packages/data-center/src/host/preset/standard-template.ts`）含 `progress-updates` → `@deepseek-ai/dsh-progress-updates` 一行，该包在 DSH `0.4.0-alpha.1` 才首次发布；0.3.x 上这一行永远起不来，预设（AI 面板与 `db_*` 工具）不可用。运行时验证只做过 `0.4.0-rc.1`（核心 + 六个驱动在 desktop profile 里 `active`）。细节见 [DSH 版本兼容](../development/compatibility.md)。

### Java（仅 JDBC）

JDBC 桥需要一个 Java 11+ 运行时，`driver-jdbc` 按这个顺序找：「驱动」弹框里你指定的目录 → `JAVA_HOME` → `PATH` 上的 `java` → 平台常见安装目录。候选目录要有 `bin/java[.exe]`，且 `java -version` 报告 11 或更高才算数，第一个胜出者被采用；结果不缓存，每次注册表询问时重新校验。桌面版里 Java 目录、驱动 jar、驱动包目录都走系统对话框选择，不必手输路径。

## 从 npm 安装

八个包已发布到 npm：核心 `dsh-data-center@0.4.2`、六个驱动 `@dsh-data-center/driver-{mysql@2.0.1,oceanbase@1.0.1,postgres@1.1.0,sqlite@1.0.0,oracle@2.0.1,jdbc@1.1.2}`、全家桶 `dsh-data-center-all@0.4.2`。两种装法二选一：

```bash
dsh plugin --profile desktop add dsh-data-center-all          # 一次装齐：核心 + 全部驱动
# 或按需挑选：
dsh plugin --profile desktop add dsh-data-center
dsh plugin --profile desktop add @dsh-data-center/driver-mysql
```

- 全家桶的 `dependencies` 精确钉住其余七个包，一条命令装完。
- 刚发布的版本可能被 pnpm 的 `minimumReleaseAge` 冷却期拦住：钉版本安装（`add dsh-data-center-all@0.4.2`），过一段时间再放开。
- 首次从 npm 装全家桶（或单独装 Oracle 驱动）时，pnpm 会拦下 `oracledb` 的构建脚本（`ERR_PNPM_IGNORED_BUILDS`，退出 1，bundle 还没选中）：在 Plugins 页 / Discover 安装时点「允许这些脚本并重试」；用命令行时给该 profile 的 `pnpm-workspace.yaml` 加 `allowBuilds: { oracledb: true }`，再 `dsh plugin … remove` 后重新 `add`。该脚本只准备可选的 Thick 模式原生库，工作台用 Thin 模式。
- 在 DSH 里用 Discover 页：Plugins → 实验插件打开 **Custom plugin indexes** → **Discover → Add index source**，填 `https://easun-zhu.github.io/dsh-data-center/market/index.json`，在卡片上点 Install。

## 从源码构建

仓库不包含编译产物（`lib/` 与 `stage/` 都在 `.gitignore`），从源码构建：

```bash
git clone https://github.com/easun-zhu/dsh-data-center.git
cd dsh-data-center
npm install
npm run stage
```

`npm run stage` 等于 `npm run build` 加 `scripts/stage.mjs`：先把 SDK、六个驱动、核心 Host / Client / tools 全部构建出来，再把每个包 `files` 条目镜像到 `stage/` 下。它只重写内容有变化的文件（运行中的 DSH 可能在 Windows 上占着没变的 sidecar JAR），构建不再产出的文件会被删掉：

```text
stage: stage/dsh-data-center (5 file entries, … updated)
stage: stage/dsh-data-center-driver-jdbc (5 file entries, … updated)
stage: stage/dsh-data-center-driver-mysql (4 file entries, … updated)
stage: stage/dsh-data-center-driver-oceanbase (4 file entries, … updated)
stage: stage/dsh-data-center-driver-oracle (4 file entries, … updated)
stage: stage/dsh-data-center-driver-postgres (4 file entries, … updated)
stage: stage/dsh-data-center-driver-sqlite (4 file entries, … updated)
stage: stage/dsh-data-center-all (4 file entries, … updated)
stage: stage/dsh-data-center-all linked 7 dependencies to the staged packages
```

| 目录 | 内容 |
|---|---|
| `stage/dsh-data-center` | 核心包（Host + Client + DBA 预设工具）：`lib/`、`cordis.patch.yml`、`locale/`、`icon.svg`、`docs/DETAIL.md`、`package.json` |
| `stage/dsh-data-center-driver-mysql` | MySQL（`mysql2`）：`lib/`、`cordis.patch.yml`、`locale/`、`icon.svg`、`package.json` |
| `stage/dsh-data-center-driver-oceanbase` | OceanBase MySQL 模式（OBServer / ODP）：文件结构同上 |
| `stage/dsh-data-center-driver-postgres` | PostgreSQL（`pg` + `pg-cursor`），文件同上 |
| `stage/dsh-data-center-driver-sqlite` | SQLite（Node 内置 `node:sqlite`），文件同上 |
| `stage/dsh-data-center-driver-oracle` | Oracle Thin（`oracledb`），文件同上 |
| `stage/dsh-data-center-driver-jdbc` | JDBC 桥（零依赖 Java）：`lib/`、`cordis.patch.yml`、`bridge/`（含提交的 `dc-jdbc-bridge.jar`）、`locale/`、`icon.svg`、`package.json` |
| `stage/dsh-data-center-all` | 全家桶：没有自己的代码，只有 `cordis.patch.yml`（插入核心行与六个驱动行）、`locale/`、`icon.svg`、`docs/DETAIL.md`、`package.json`；`node_modules/` 下是指向兄弟 stage 目录的 junction，重现 pnpm 安装后的依赖形状 |

每个 staged `package.json` 都去掉了只用于构建的 `@dsh-data-center/driver-sdk` 与 `@dsh-data-center/database-kit` 依赖：它们已编进每个 Host bundle，工作区里的链接只在构建时存在。核心不打包任何数据库库，每个驱动包 (DriverPack) 只打包自己的；只装你用的驱动即可，或直接装全家桶。

## 装进 profile

profile 是 DSH 的启动单元：`$DSH_HOME/profiles/<name>` 下的一叠 bundle patch 层加你自己的覆盖；bundle 是 `package.json` 里声明了 `dsh.bundle.patch` 的包，每个 `stage/*` 目录都是一个 bundle。两种装法二选一，装进你在用的 profile（`desktop` / `web` 换成你的 profile 名）。

**一次装齐**（核心 + 全部六个驱动）：

```bash
dsh plugin --profile desktop add /absolute/path/to/dsh-data-center/stage/dsh-data-center-all
```

**按需挑选**（核心 + 需要的驱动）：

```bash
dsh plugin --profile desktop add /absolute/path/to/dsh-data-center/stage/dsh-data-center
dsh plugin --profile desktop add /absolute/path/to/dsh-data-center/stage/dsh-data-center-driver-mysql
dsh plugin --profile desktop add /absolute/path/to/dsh-data-center/stage/dsh-data-center-driver-jdbc   # 需要 JDBC 时
# …其余驱动按需
```

`dsh plugin` 把剩余参数原样转发给 profile 目录里的 pnpm（`add <pkg>` / `remove <pkg>` / `why <pkg>`）。本地目录安装是链接：profile `package.json` 的 `dependencies` 里出现 `link:<绝对路径>`（Windows 上是 junction）。因此之后再跑 `npm run stage`，产物原地更新，不必重新 `add`——Host 侧改动要重启 DSH，纯 Client 改动刷新页面即可。

全家桶 `dsh-data-center-all` 自己没有代码：它的 `cordis.patch.yml` 插入核心行与六个驱动行，`package.json` 把这七个包都声明在 `dependencies` 里并精确钉版本。DSH 的规则是 bundle 插入的行按「该 bundle 自己的 import 方式」解析，所以这七行都从全家桶的目录加载：从 npm 安装时七个包由 pnpm 作为兄弟包装进来，stage 目录则用 `node_modules/` 下的 junction 指向兄弟 stage 目录。两种装法不要同时用：DSH 对同一个行 id 只挂载一个实例、以最后装的层为准，并存不会跑出两个核心，但同一组行会在两个 bundle 下各列一遍，更新也要做两次。

装完后 profile `package.json` 的 `dsh.profile.bundles` 多出 `dsh-data-center-all`（按需挑选时是 `dsh-data-center` 与每个驱动的包名）；核心 bundle 自带的 `cordis.patch.yml` 只往 profile 插入一行：

```yaml
- insert:
    - id: database
      name: dsh-data-center
```

你自己的 profile `cordis.patch.yml`（用户 patch 层）不需要加任何行。`database-dba` 预设不写成静态行——DSH 从安装目录解析预设子插件，profile 里的包够不着，而且预设列表要跟着「AI 策略」弹框的开关走——由 Host 读策略后向 `agentPresets` 注册，`db_*` 工具在该预设的 agent 创建时挂载。

## 首次启动

重启 DSH，左侧侧栏出现「数据库」。打开后：

- 一个驱动都不装，核心也能启动：连接列表照常可读，「驱动」与「诊断」弹框显示「没有已安装的驱动」；列表里驱动缺失的连接标「需安装驱动」。
- 装了驱动后点「新建」，产品下拉列出已安装驱动，表单字段由驱动的 manifest 渲染，见 [连接管理](connections.md)。
- 要用 JDBC：在「驱动」弹框里指定 Java 目录与本地 JDBC jar，识别 → 测试加载 → 保存，见 [连接管理](connections.md) 与 [JDBC 桥内部](../drivers/jdbc-bridge.md)。

## 更新与卸载

更新（npm 安装）：在 Plugins 页点 Update，或 `dsh plugin --profile desktop add dsh-data-center-all@<新版本>`，重启 DSH。从源码安装的：`git pull` 后重新构建，`stage/` 是链接目标，不需要再 `dsh plugin add`；Host 侧有改动就重启 DSH：

```bash
git pull
npm install          # 依赖有变动时
npm run stage
```

卸载要对每个 bundle 调一次 `remove`（`dsh plugin` 转发给 pnpm remove），然后重启 DSH：

```bash
dsh plugin --profile desktop remove dsh-data-center-all
# 按需挑选的装法则逐个卸：
dsh plugin --profile desktop remove dsh-data-center
dsh plugin --profile desktop remove @dsh-data-center/driver-mysql
# …其余驱动同理
```

卸载只从 profile 移除包与 bundle 登记，不删除 DSH 存储域里的连接记录、历史与任务产物。

## 验证安装

- DSH 插件管理器（Plugins）里全家桶 `dsh-data-center-all` 显示为已启用 / active，名下七行（`database` 与六个 `dc-driver-*`）；按需挑选时则是 `dsh-data-center` 与装过的 `@dsh-data-center/driver-*`。
- `dsh --profile <name> --dump-config` 打印合成后的 profile，能看到 `id: database` / `name: dsh-data-center` 这一行。
- 工作台页头打开「诊断」弹框：运行状态、生效 Config 与来源、驱动目录与版本。
- 插件管理器若报 `incompatible-version`（带 `runtimeVersion`），说明运行中的 DSH 低于 `engines.dsh` 的下界，见 [DSH 版本兼容](../development/compatibility.md)。

## 常见安装问题

- 侧栏没有「数据库」：确认包在 profile 的 `dsh.profile.bundles` 里、`database` 行没被禁用，Host 侧改动后重启 DSH；逐项排查见 [故障排查](troubleshooting.md)。
- 插件管理器报 `incompatible-version`：运行中的 DSH 低于 `>=0.4.0-rc.1`，升级 DSH；见 [DSH 版本兼容](../development/compatibility.md)。
- 连接列表显示「需安装驱动」：该连接的驱动包没装进当前 profile，按上文 `dsh plugin … add` 补装对应驱动。
- 全家桶和单装同时装了：不会出两个核心（同一行 id 只挂一个实例，以最后装的层为准），但同一组行在两个 bundle 下各列一遍；卸掉其中一种再重启 DSH。
- `dsh plugin … add` 报 `ERR_PNPM_IGNORED_BUILDS: oracledb`：pnpm 在等构建脚本审批。按上文「从 npm 安装」的说明批准（Plugins 页点「允许这些脚本并重试」，或写 `allowBuilds` 后 remove + add）。
- `npm run stage` 失败：Node 低于 24，或 `generate-api.mjs --check` 报 RPC 生成物过期（先 `npm run generate`）；见 [构建与检查门](../development/build-and-checks.md)。
- JDBC：「驱动」弹框找不到 Java（顺序见上文）或 jar 测试加载失败；见 [JDBC 桥内部](../drivers/jdbc-bridge.md) 与 [故障排查](troubleshooting.md)。

## 相关页面

- [用户指南](README.md) — 装好后从这里开始
- [连接管理](connections.md) — 第一个连接
- [故障排查](troubleshooting.md) — 装不上时逐项排查
- [DSH 版本兼容](../development/compatibility.md) — `engines.dsh` 的来历
- [构建与检查门](../development/build-and-checks.md) — 构建失败时看
- [支持的数据库与驱动包](../drivers/README.md) — 决定装哪些驱动
