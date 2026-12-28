# 发布验证流程

本页说明发布前要跑的完整验证：`npm run verify:release` 要求什么环境、按什么顺序跑什么、为什么跑两遍、怎样算通过，以及怎样把一次验证记成冻结记录。日常开发只需 `npm run verify`，见 [构建与检查门](../development/build-and-checks.md)。

## 前置

`npm run verify:release` 的第一步是 `npm run check:release-env`（[`scripts/check-release-env.mjs`](../../scripts/check-release-env.mjs)）。真库矩阵在发布门里是必需项，不是可选项，也不允许静默 skip。

| 变量 | 必需 | 说明 |
|---|---|---|
| `DC_MYSQL_URL` | 是 | MySQL |
| `DC_PG14_URL` | 是 | PostgreSQL 14 |
| `DC_PG17_URL` | 是 | PostgreSQL 17 |
| `DC_ORACLE_URL` | 是 | Oracle |
| `DC_OB_URL` | 否 | OceanBase MySQL：未设只打印 `check-release-env: optional DC_OB_URL not set (its preview/commercial matrix stays skipped)` |
| `DC_OB_ODP_URL` / `DC_OB_CLUSTER` | 否 | OceanBase MySQL 经 ODP 的真实路由回归；`DC_OB_CLUSTER` 未设时默认 `obcluster` |

必需变量去空白后为空即失败（退出 1），错误信息列出全部缺失项：

```text
verify:release requires real database URLs: missing DC_PG14_URL, DC_PG17_URL
Start the local Docker databases and set the DC_*_URL variables before running this gate.
```

全部就绪时输出 `check-release-env: OK`。URL 形式与各变量对应的测试文件见 [测试 · 真库矩阵](../development/testing.md)。浏览器 E2E 还需要本机有 Chrome / Edge（或 `DC_E2E_BROWSER`），没有时该文件显式 skip 而不是失败。

## 流程

`verify:release` = `npm run check:release-env && node scripts/verify-release.mjs`。[`verify-release.mjs`](../../scripts/verify-release.mjs) 跑两轮，每轮按顺序执行三条 npm 脚本，任一非零退出立即中止：

| 顺序 | 命令 | 内容 |
|---|---|---|
| 1 | `npm run verify` | `build`（SDK → 生成物核对 → DriverPacks → 核心）→ `typecheck`（全工作区 strict）→ `test`（全部单元 / 运行时 / 合约测试，以及因环境变量已设而真正执行的真库矩阵与 JDBC 桥）→ `check`（架构规则 R1–R20、manifest / 预算、JDBC 桥 jar 与源码一致） |
| 2 | `npm run check:docs` | 文档门，见下文「版本与文档一致性」 |
| 3 | `npm run test:e2e:browser` | 先 `build`，再在无头 Chrome / Edge 里跑 `test/e2e/browser-e2e.ts`（90 s 超时） |

为什么跑两遍：第一遍证明功能正确；第二遍在同一台机器上再跑一遍全量，能把定时器 / 监听器 / 会话泄漏、端口占用、残留临时文件和时序抖动暴露成失败，这些问题在一遍里往往表现为碰巧通过。发布验证不接受重试：两轮里任何一步失败都算本次验证失败，修好后再从 `check:release-env` 重新开始。

通过的唯一标准是脚本最后一行：

```text
verify-release: two consecutive full passes completed
```

## 版本与文档一致性

`npm run check:docs`（[`scripts/check-docs.mjs`](../../scripts/check-docs.mjs)）是每轮的第二步，它检查的是当前契约文档而不是带日期的设计稿：

- 根 `package.json` 与 `packages/data-center/package.json` 的 `version` 必须相等。
- `version` 不得带 `-vN` 开发后缀（正则 `/-v\d+$/i`）。
- 当前文档必须存在：根 README、`DETAIL.md`、各包 README / 指南，以及 `docs/` 下除 `docs/design/` 与 `docs/verification/records/` 之外的每个页面。
- 当前文档里不得有过期声明：带 `-v2` 开发后缀的旧版本号、Driver API 的 v2 表述、`apiVersion` 为 2 的表述、旧的布尔 `TransactionStatus`、`history` 域仍是记录版本 1 的旧说法。
- 相对链接必须可解析（相对所在文件，去掉 `#` 与 `?` 后存在）。
- [DETAIL.md](../../packages/data-center/docs/DETAIL.md) 必须同时含 `verify:release` 与 `twice`：两遍门写在契约里。
- [支持矩阵](../drivers/support-matrix.md) 的 `dsh_data_center_history` 行必须写版本 2、`schemaVersion: 2` 与 `backup-and-skip`。

## 记录一次发布验证

每次 `verify:release` 通过后，在 `docs/verification/records/` 下追加一份带日期的冻结记录（文件名用日期，内容不再改动），索引见 [验证记录](./README.md)。模板：

```markdown
# 发布验证 <YYYY-MM-DD>

- 版本：dsh-data-center <version>（根与核心 package.json 一致）
- 环境：<OS> · Node <version> · JDK <version 或 无> · DSH <runtimeVersion>
- 数据库：MySQL <version> · PostgreSQL 14 / 17 <version> · Oracle <version> · OceanBase <版本 或 未设>
- 命令：npm run verify:release
- 结果：两轮全通过 / 第 N 轮 <命令> 失败（<错误摘要>）
- 耗时：<round 1> + <round 2>
- 发现：修复的问题、新增的 skip、预算或模板变化；没有则写「无」
```

记录是历史快照，不随代码演进改写；下次发布追加新文件。

## 相关页面

- [验证记录索引](./README.md)
- [构建与检查门](../development/build-and-checks.md)
- [测试](../development/testing.md)
- [开发概览](../development/README.md)
- [DSH 版本兼容](../development/compatibility.md)
