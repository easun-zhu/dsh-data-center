# Preflight prototype（原型隔离区）

这里**不是** `dsh-data-center` 插件产品源码，也不是 M0 已开工的工程骨架。

它用于在正式开工前验证 [总体设计 v0.4](../../docs/数据库管理插件-总体设计.md) 中六个阻塞项、后来追加的三项约束以及 [v0.3 复核](../../docs/数据库管理插件-v0.3复核.md) 的修订是否自洽、可实现、可测试。

- 不包含 DSH 清单、`cordis.patch.yml`、Client/UI、slot 注册、Host Remote、数据库驱动。
- 不被产品代码引用，不安装到 DSH profile，也不参与构建/发布。
- 只用 Node 24 自带模块与 `node:test`；所有数据库、连接池都是测试替身。
- 这些文件是**可丢弃/可演进的参考实现**。S0 验证真实 DSH 入口与驱动后，再决定哪些契约值得迁入正式工程。

## 目录

```text
prototype/preflight/
  package.json
  src/host/domain/    调用者、分类器（连接级转义语义）、策略、审批清单、结果仓、事务/脚本租约、工具面、表编辑规则
  test/domain/        68 项契约测试
```

## 运行

在本目录执行：

```powershell
node --test --experimental-strip-types test/domain/*.test.ts
```

## 对应文档

- [开工前修正验收](../../docs/数据库管理插件-开工前修正验收.md)
- [总体设计 v0.4](../../docs/数据库管理插件-总体设计.md)
- [架构评审 v0.3](../../docs/数据库管理插件-架构评审-v0.3.md)
- [v0.3 复核](../../docs/数据库管理插件-v0.3复核.md)

**它不是新的 `src/`/`test/`**：正式产品目录等明确进入 M0 后再建立。
