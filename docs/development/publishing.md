# 发布与上架

本页说明怎么把 dsh-data-center 发到 npm、生成并托管 DSH Discover 页读取的插件索引，以及向社区精选列表提交：前置条件、发布顺序、索引生成与校验、GitHub Pages、awesome-dsh-plugin 的条目。日常构建与检查见 [构建与检查门](./build-and-checks.md)，发版前的验证见 [发布验证流程](../verification/release-verification.md)；本页只写分发。

## 目录

- [前置条件](#前置条件)
- [发布顺序](#发布顺序)
- [生成插件索引](#生成插件索引)
- [托管到 GitHub Pages](#托管到-github-pages)
- [提交到 awesome-dsh-plugin](#提交到-awesome-dsh-plugin)
- [常见问题](#常见问题)

## 前置条件

| 项 | 要求 | 怎么确认 |
|---|---|---|
| npm 账号 | 已 `npm login`；作用域 `@dsh-data-center` 需要在 npm 上建同名 org（免费）并把自己加为 owner | `npm whoami`、`npm org ls dsh-data-center` |
| 版本 | 根 `package.json`、`packages/data-center`、`packages/bundle-all` 三者 `version` 一致（`check:docs` 核对根与核心）；六个驱动包各有版本，全家桶 `dependencies` 钉的必须等于它们（`check:manifest` 核对） | `npm run check && npm run check:docs` |
| 产物 | `npm run stage` 产出八个目录；staged `package.json` 已剥离 `@dsh-data-center/driver-sdk` 与 `@dsh-data-center/database-kit` 工作区依赖，`LICENSE`、`README.md`、`docs/DETAIL.md` 齐全 | 在任一 `stage/` 目录 `npm pack --dry-run` 看文件清单 |
| 发版验证 | `npm run verify:release` 通过并留下冻结记录 | [发布验证流程](../verification/release-verification.md) |

## 发布顺序

全家桶 `dsh-data-center-all` 的 `dependencies` 精确钉住核心与六个驱动，所以顺序固定：核心 → 驱动 → 全家桶。`npm run publish` 一条命令完成：先 `stage`，再从 `stage/` 逐包 `npm publish`（不从 `packages/` 出，后者的 manifest 还带着 SDK 与 database-kit 工作区依赖），顺序由脚本固定，`npm publish` 继承你的终端所以浏览器 2FA 正常弹出：

```bash
npm run build            # 产物有变时；stage 只镜像已构建的 lib/
npm run publish          # = stage → 逐包 npm publish；每个包弹一次浏览器 2FA
npm run publish --dry-run   # 不需要登录：只跑 stage + npm publish --dry-run
```

脚本 [publish.mjs](../../scripts/publish.mjs) 对每个包先 `npm view <name>@<version>`，注册表上已有该版本就跳过，所以中途失败（含 2FA 超时）后重跑同一条命令即从断点继续。

- 八个包的 `engines.dsh` 都是 `>=0.4.0-rc.1`，DSH 安装时据此拒绝旧版本（`incompatible-version`）。
- 六个驱动的作用域包 `@dsh-data-center/*` 在 `package.json` 里声明了 `publishConfig.access: public`：npm 的作用域包默认按 restricted 发布，免费账号会被拒。
- 刚发布的版本可能被 pnpm 的 `minimumReleaseAge` 冷却期拦住：让用户钉版本安装（`dsh plugin --profile <name> add dsh-data-center-all@0.4.1`），过一段时间再放开。
- 已发布的版本不可覆盖：改了内容就升版本号（在对应包目录 `npm version`），全家桶与核心同版本。
- `@dsh-data-center/database-kit` 是私有工作区包，不发布到 npm、也不进插件索引；构建时它被编进引用它的驱动 bundle，staged `package.json` 里不保留这条依赖。
- `@dsh-data-center/driver-sdk` 不在全家桶里，也不进索引（它不是 bundle）。要让第三方驱动作者直接 `npm install`，可以从 `packages/driver-sdk` 单独 `npm publish`（`files` 为 `lib`、`docs`、`examples`，需先 `npm run build`）；届时同步修改 [DriverPack 接入指南](../../packages/driver-sdk/docs/DRIVER-PACK-GUIDE.md) 里「SDK 没有发布到 npm」的说明。

## 生成插件索引

DSH 的 Discover 页读 plugin-market format 1 的 JSON 索引，每个版本 `source: { type: npm }` 即从 npm 装 `name@version`。`npm run market:index` 从工作区生成 `market/index.json`（已随首次发布提交进仓库）：

| 来源 | 取什么 |
|---|---|
| 各包 `package.json` | `name`、`homepage`、`repository`（含 `directory`）、`keywords`、`engines.dsh` |
| 各包 `locale/{en,zh}.json` 的 `meta.title` / `meta.description` | 卡片的标题与描述，与 Plugins 页同一来源 |
| 各包 `icon.svg` | 拷到 `market/icons/<包名>.svg`，索引里写相对路径，Discover 页按索引 URL 解析 |
| `npm view <name> time --json` | 每个已发布的**正式版本**（不带预发布后缀）的 `publishTimestamp`；没发布的版本与 `0.0.0-stage` 这类占位不进索引 |
| 包目录名 | 标签：全家桶得到 `all-in-one` 与全部驱动标签，核心得到 `core`，每个驱动一个由目录名派生的标签（`driver-mysql` → `mysql`）；分类统一为 `database` |

写完后脚本用桌面版自带的 `@deepseek-ai/dsh-plugin-market-index` 校验：通过 `DSH_INSTALL_DIR` 定位安装；普通 Node 读不到 `app.asar` 时按 [gen-standard-preset.mjs](../../scripts/gen-standard-preset.mjs) 的办法用 `DSH_NODE_EXECUTABLE` 重跑自己；无效索引退出 1，找不到安装则打印 skipped。`--offline` 不访问 npm，把本地版本当作「现在发布」写进索引，用于首次发布前预览。

每次发版后重跑一次，把 `market/index.json` 与 `market/icons/` 一起提交——索引里的版本必须都是 npm 上真实存在的，`--offline` 预览不要提交。

## 托管到 GitHub Pages

索引必须是 `https:` 直链的静态文件，不能有跳转。仓库根目录带 `.nojekyll`，Pages 从 `main` 分支根目录发布（仓库 Settings → Pages → Deploy from a branch → `main` / `/`），索引地址固定为：

```text
https://easun-zhu.github.io/dsh-data-center/market/index.json
```

用户侧：**Plugins** 页打开实验插件 **Custom plugin indexes**（默认关闭），**Discover → Add index source** 填上面的 URL；卡片上的 Install 走普通安装流程，含 `engines.dsh` 与注册表检查。索引本身不是包，命令行安装仍然是 `dsh plugin --profile <name> add dsh-data-center-all`。

## 提交到 awesome-dsh-plugin

社区精选列表 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的收录方式是在 `data/plugins/` 下新增一个 YAML（文件名 `<owner>__<repo>.yml`），站点、dsh-market 与它自己的 format-1 索引都从这份列表自动生成，通常一天内生效。审核标准：`dsh plugin add` 能装、功能与一行描述相符、分类正确、仍在维护——描述里的数字会被逐个核对。

```yaml
url: https://github.com/easun-zhu/dsh-data-center
name: easun-zhu/dsh-data-center
category: tools
description:
  en: 'Database workbench for DeepSeek Harness: <one verifiable line>'
  zh: DeepSeek Harness 的数据库工作台：<一行可核对的说明>
```

- 同时给仓库加 GitHub topic `dsh-plugin`，社区按它检索。
- 我们的 `engines.dsh` 下界是预发布版 `0.4.0-rc.1`：审核者用更旧的 DSH 安装会被拒（`incompatible-version`），PR 里说明一句，或等 0.4.0 正式版再提。

## 常见问题

- `npm publish` 报 `ENEEDAUTH` 或 `E403`：没登录，或 `@dsh-data-center` 作用域不属于你——先在 npm 建 org 并把自己加为 owner。
- 索引在 Discover 页报 `invalid-index`：错误里带 JSON 路径；本地 `npm run market:index` 用同一套校验器复现。
- 索引源超时：DSH 给索引源 15 秒，GitHub Pages 在部分网络下会超过；可改用 `https://cdn.jsdelivr.net/gh/easun-zhu/dsh-data-center@main/market/index.json` 这类 CDN 直链（无跳转，相对图标路径按它解析）。

## 相关页面

- [构建与检查门](./build-and-checks.md) — `stage`、检查脚本与 `market:index` 的细节
- [安装与启用](../user/install.md) — 用户侧的两种装法
- [DSH 版本兼容](./compatibility.md) — `engines.dsh` 下界的来历
- [发布验证流程](../verification/release-verification.md) — 发版前的验证
