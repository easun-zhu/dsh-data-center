# dsh-data-center-all

Database workbench for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) in one install: the core bundle plus every first-party driver pack (MySQL / OceanBase, PostgreSQL, SQLite, Oracle, JDBC).

```sh
dsh plugin --profile <profile> add dsh-data-center-all
```

Restart DSH afterwards and open **Database** in the left sidebar. Need only one or two drivers? Install `dsh-data-center` with the single `@dsh-data-center/driver-*` packs instead. The [repository](https://github.com/easun-zhu/dsh-data-center) has the walkthrough, screenshots and the full documentation.
