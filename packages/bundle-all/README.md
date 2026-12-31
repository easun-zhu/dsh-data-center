# dsh-data-center-all

**Database workbench for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) in one install.**

One install for the whole workbench: the core bundle plus every first-party driver pack (MySQL, OceanBase, PostgreSQL, SQLite, Oracle, JDBC). Install `dsh-data-center` with single `@dsh-data-center/driver-*` packs when you need only some of them; choose one of the two, not both.

```sh
dsh plugin --profile <profile> add dsh-data-center-all
```

Restart DSH afterwards and open **Database** in the left sidebar. The [repository](https://github.com/easun-zhu/dsh-data-center) has the full walkthrough and documentation.

## Screenshots

<img src="https://raw.githubusercontent.com/easun-zhu/dsh-data-center/main/docs/images/workbench-light.png" alt="Database workbench overview: connection sidebar, SQL tabs, result grid and AI pane" width="880">

| Connections and results | Object browser and execution plans |
|---|---|
| <img src="https://raw.githubusercontent.com/easun-zhu/dsh-data-center/main/docs/images/connections-light.png" alt="Manifest-driven connection list and connection form"> | <img src="https://raw.githubusercontent.com/easun-zhu/dsh-data-center/main/docs/images/object-browser.png" alt="Object browser with columns, indexes, foreign keys, DDL and table data"> |
| <img src="https://raw.githubusercontent.com/easun-zhu/dsh-data-center/main/docs/images/result-grid.png" alt="Result grid with sorting, filtering, column controls and value viewer"> | <img src="https://raw.githubusercontent.com/easun-zhu/dsh-data-center/main/docs/images/explain-plan.png" alt="Execution plan preview with a normalized plan tree and raw text"> |

| AI DBA | Tool approval |
|---|---|
| <img src="https://raw.githubusercontent.com/easun-zhu/dsh-data-center/main/docs/images/ai-panel.png" alt="AI DBA pane bound to the current database connection"> | <img src="https://raw.githubusercontent.com/easun-zhu/dsh-data-center/main/docs/images/tool-card.png" alt="db_execute approval card and structured result tool card"> |

<img src="https://raw.githubusercontent.com/easun-zhu/dsh-data-center/main/docs/images/workbench-dark.png" alt="Database workbench overview in dark mode" width="880">
