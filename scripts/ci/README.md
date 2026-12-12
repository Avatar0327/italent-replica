# CI 分片与 app_owner 跳过（F-716，DEC-1230③ / DEC-1231）

## 1. 按耗时均衡分片

`scripts/ci/shard-plan.mjs` 取代 vitest 自带的 `--shard=K/N`（按路径哈希切，各片耗时悬殊，实测 25～42 分钟）：

1. 全集取自 Vitest 自己的文件发现（`vitest list --filesOnly`，同一份 `vitest.config.ts`），不自写目录遍历；
   `tests/ci-shard-plan.test.ts` 用 Vitest Node API 另取一份清单逐项比对，含 dist 目录、符号链接等易漏情形；
2. 读 `test-durations.<kind>.json`（`pglite` 给 PGlite 组，`pg` 给 PostgreSQL 与 app_owner 两组共用）；
3. LPT 装箱：按耗时从大到小，每个文件放进当前总耗时最小的一片，同耗时按路径排序，结果完全确定；
4. 只输出第 K 片的清单（每行一个文件），ci.yml 把清单交给 vitest 作文件过滤参数。

要点：

- 登记表里没有的新文件按登记表**中位数**估计，不漏跑、不重跑；登记表里多出的已删除文件被忽略。
- `kind=pg` 先剔除 `tests/acceptance/AC-360-F043-race-pg.test.ts`（由 `test-pg-race` 单独跑，带重试）；PGlite 组照旧包含。
- 文件路径只允许 `[A-Za-z0-9_./@+-]`；vitest 的文件过滤是“小写后的路径包含该子串”，若某测试路径（大小写折叠后）是另一个
  测试路径的子串或折叠后同名，脚本直接报错（宁可红灯，也不静默多跑），现状为 0 处。
- 本地试跑：`node scripts/ci/shard-plan.mjs --kind pglite --shard 1 --of 8`（清单在 stdout，各片估计耗时在 stderr）。

## 2. 耗时 JSON

`test-durations.pglite.json` / `test-durations.pg.json` 是仓库里现有的两份耗时表，来源写在各自的 `source` 字段：
均取自 CI 运行 48751129743（PR claude/F-547-FE，Node 24）各分片日志里 vitest 逐文件打印的耗时——PGlite 表为 1–8 片，
PG 表为 PG 超级用户 1–5 片与 app_owner 1–5 片的平均。该耗时是“并发下的挂钟时间”，只用作相对权重，不必精确
（缺少条目的文件按中位数估计，只会让某一片略忙，不影响正确性）。**耗时表目前为静态数据，刷新工具在后续片提供。**

## 3. 片数取舍（2026-12-11 实测 / 估计）

日志取自运行 48751129743（Node 24）。按“估计耗时之和 × 0.38 + 约 1.5 分钟启动 / 安装开销”折算最慢一片：

| 组 | 旧（哈希切） | 新（估计） |
|---|---|---|
| PGlite | 8 片，25～42 分钟 | 8 片，约 33 分钟 |
| PostgreSQL / app_owner | 5 片，33～58 分钟（PG 2/5 近 5 次 36～58 分钟） | 5 片，约 39 分钟 |

DEC-1250：PG 两组保持 5 片，只换成按耗时均衡分片。曾评估 6 片（约 33 分钟），但**单个 Node 24 完整运行**的峰值作业数会从 20 升到 22
（PGlite 8 + PG 6 + app_owner 6 + race 1 + light 1），实测仓库可用并发约 20～22，与别的运行重叠时 6+6 已见作业排队
（light checks 排约 3.5 分钟，分片排 22～80 秒），所以不采用；5 片峰值 20，实测不排队。
每周定时和默认手动触发会同时跑 Node 22 与 24，同时就绪的作业可达 29 个（16 + 5 + 5 + 1 + 2），上述 20 对 22 的比较不适用于这两类运行。
要改片数，同时改 ci.yml 里的 `matrix.shard`、作业名 `shard N/M` 与 `shard-plan.mjs --of M` 三处；
这三处一致性由 `tests/ci-shard-plan.test.ts` 的“工作流接线”核对。

合并队列脚本把名称含 `shard` 的作业 ≥ 8 个且无一为 `skipped` 认作完整运行，PGlite 组始终保持 ≥ 8 片，作业名格式不变。

## 4. app_owner 跳过（DEC-1231）

`scripts/ci/backend-changed.mjs` 在 changes 作业里判定，输出 `backend_changed`：

- 只有 `pull_request` 事件且 PR 相对 base 的**全部**改动都是新增（A）或修改（M），且路径都在白名单内才为 `false`；
- 白名单：`apps/web/**`、`docs/**`、仓库内各处的 `*.md`（`.github/` 下除外）。其余一律视为后端，
  包括 `apps/api/**`、`packages/**`、`tests/**`、`scripts/**`、`.github/**`、根配置、`pnpm-lock.yaml`；
- 失败即关：任何文件不在白名单内、出现重命名 / 复制 / 删除 / 类型变更、改动清单为空、`git diff` 出错或输出无法解析、
  脚本异常、非 `pull_request` 事件（schedule / workflow_dispatch / push），一律 `true`，app_owner 照跑。

`backend_changed=false` 时 app_owner 作业**照常启动**，只有第一步“skip notice”运行：日志与 `GITHUB_STEP_SUMMARY` 写
“app_owner tests skipped: backend_changed=false (DEC-1231)”和参与判定的改动文件；其余步骤用步骤级 `if:` 跳过，
作业以 success 结束。**不得改成作业级 `if:`**：作业会变 `skipped`，合并队列脚本不再认这次完整运行。
