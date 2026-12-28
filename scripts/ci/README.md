# CI 按耗时均衡分片（F-716，DEC-1230③）

> app_owner 跳过功能已由 DEC-1254 移至 F-719，本文件不含该功能。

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
- 本地试跑：`node scripts/ci/shard-plan.mjs --kind pglite --shard 1 --of 10`（清单在 stdout，各片估计耗时在 stderr）。

## 2. 刷新耗时 JSON

耗时取自 CI 分片日志里 vitest 打印的逐文件行（`✓ <文件> (N tests) 1234ms`；整文件被跳过的记 100ms）。
单片内多个文件并行，所以该耗时是“并发下的挂钟时间”，数值约为实际单片运行时长的 2.6 倍
（2026-12-11 实测 `Duration` / 耗时之和 = 0.38～0.40，十八片一致），只用作相对权重。
两份表现有的 `source` 取自 CI 运行 48751129743（PR claude/F-547-FE，Node 24）：PGlite 为 1–8 片，PG 为超级用户与 app_owner 各 1–5 片的平均。

```bash
# 取一次完整 CI 运行（队首 PR 或 main）各分片作业的日志；<job-id> 用 gh run view <run> --json jobs 查
gh api repos/<owner>/<repo>/actions/jobs/<job-id>/logs > pglite-1.log     # PGlite 8 片各取一份
gh api repos/<owner>/<repo>/actions/jobs/<job-id>/logs > pg-1.log         # PG 超级用户与 app_owner 两组，各取所选运行的全部分片
node scripts/ci/refresh-durations.mjs --kind pglite --out scripts/ci/test-durations.pglite.json \
  --source "CI 运行 <id> PGlite 1–8 片" pglite-*.log
node scripts/ci/refresh-durations.mjs --kind pg --out scripts/ci/test-durations.pg.json \
  --source "CI 运行 <id> PG <M> 片与 app_owner <N> 片的平均" pg-*.log app-*.log   # 填所选运行的实际片数
```

同一文件出现在多份日志里取平均。解析与写表的顺序固定为“先全部校验，最后才写”，任何一步不通过都以非 0 退出，旧 JSON 逐字节保留：

- 凡形如逐文件结果行（时间戳 + `✓ / ❯ / ×` + `*.test.ts` + `(…)`）的行都必须带合法耗时：括号后整段只允许 `N ms`，可带
  `N MB heap used` 后缀；`375ms/s`、`1.25s`、缺耗时一律报错，不会因“没匹配上”被丢掉；
- 单行值、同一文件累加值、多份日志求和值、平均值都必须是非负安全整数，超界 / 舍入 / Infinity / NaN 都报错；
- 每份日志只含 1 行 `Test Files … (N)` 汇总，且解析出的文件数等于 N，路径都在仓库测试目录内。

耗时 JSON 不必精确：新增 / 变慢的文件按中位数或旧值估计，只会让某一片略忙，不影响正确性；建议在测试量增长约 10% 或某片明显变慢时刷新一次。

## 3. 片数取舍（2026-12-11 实测 / 估计）

日志取自运行 48751129743（Node 24）。按“估计耗时之和 × 0.38 + 约 1.5 分钟启动 / 安装开销”折算最慢一片：

| 组 | 旧（哈希切） | 新（估计） |
|---|---|---|
| PGlite | 8 片，25～42 分钟 | 8 片，约 33 分钟 |
| PostgreSQL / app_owner | 5 片，33～58 分钟（PG 2/5 近 5 次 36～58 分钟） | 5 片，约 39 分钟 |

DEC-1250：PG 两组保持 5 片，只换成按耗时均衡分片。曾评估 6 片（约 33 分钟），但峰值并发作业数会增加（估计）：

- 单个 Node 24 完整运行：PGlite 8 + PG 5 + app_owner 5 + race 1 + light 1 = 20 个同时就绪（估计）；若 PG / app_owner 改 6 片则为 22。
  实测仓库可用并发约 20～22，与别的运行重叠时 6+6 已见作业排队（light checks 排约 3.5 分钟，分片排 22～80 秒），所以不采用；5 片峰值 20，实测不排队。
- 每周定时和默认手动触发同时跑 Node 22 与 24（估计）：PGlite 16 + PG 5 + app_owner 5 + race 1 + light 2 = 29 个同时就绪，上述 20 对 22 的比较不适用于这两类运行。

## 4. PG16 app_owner 增至 7 片（F-743，DEC-1371，2026-12-17）

完整 CI 只将 app_owner 从 5 片增至 7 片，PG 超级用户仍为 5 片，PGlite 仍为 8 片，三组超时均为 60 分钟。
#985 的 app_owner 3/5 在慢 runner 上首次跑完测试已用 3565 秒，6 秒后作业被取消。
单个 Node 24 完整运行中测试分片、race 与 light 的同时就绪数预计由 20 增至 22（沿用 DEC-1250 口径；计入同样只依赖 changes 的 audit-prod 则为 21→23）。DEC-1250 记录的 6+6 方案同口径为 22，
当时分片排队 22～80 秒，light checks 排队约 3.5 分钟。本次接受类似的排队风险，给慢分片留出收尾时间。

对 2424 个 PG 测试文件逐片运行 `node scripts/ci/shard-plan.mjs --kind pg --shard i --of N`，取标准错误首行。
最重片估计是文件耗时之和，仅用于按比例折算实际运行时间。

| 片数 N | 最重片估计 | 相对 5 片 |
|---|---:|---:|
| 5 | 6245 秒 | 100% |
| 6 | 5204 秒 | 83% |
| 7 | 4460 秒 | 71% |

按 4460 / 6245 折算，慢 runner 从 3565 秒降至约 2550 秒（约 42 分钟），正常 runner 从 2300 秒降至约 1640 秒。
各片实际用时以合并队列的完整 CI 为准。

## 5. PG16 超级用户增至 7 片（F-746，DEC-1371 延伸、DEC-1375，2026-12-18）

超级用户分 5 片时，已有 4 个分片用时超过 50 分钟，最慢一片距 60 分钟上限仅剩 3 分钟。

| PR | CI 运行 | 超级用户分片用时 |
|---|---|---|
| #987 | 50095069661 | 1/5 用时 54 分钟 |
| #988 | 50192485262 | 4/5 用时 57 分钟 |
| #987 | 50202295179 | 3/5 用时 56 分钟，4/5 用时 52 分钟 |

在运行 50202295179 中，app_owner 分为 7 片后每片用时 26～29 分钟。超级用户也从 5 片增至 7 片，保留 60 分钟上限。
按第 4 节口径，单次 Node 24 完整运行的同时就绪作业从 22 个增至 24 个。接受额外两个作业的启动开销和排队风险，
给慢分片留出收尾时间。超级用户的实际用时以合并队列完整 CI 为准。

要改片数，同时改 ci.yml 里的 `matrix.shard`、作业名 `shard N/M`、`shard-plan.mjs --of M` 及 `push-reuse.mjs` 的预期作业名。
前三处由 `tests/ci-shard-plan.test.ts` 核对，复用名单由 `AC-CI-F784` 按工作流矩阵核对。

合并队列脚本把名称含 `shard` 的作业 ≥ 8 个且无一为 `skipped` 认作完整运行，PGlite 组始终保持 ≥ 8 片，作业名格式不变。

## 6. 三组加片（F-753，DEC-1432②，2026-12-21）

PGlite 由 8 片增至 10 片，PG16 超级用户与 app_owner 两组都由 7 片增至 9 片；三组 `timeout-minutes` 仍为 60，
测试时限与断言不变，不加重试。

动因：慢分片已贴近 60 分钟上限。#998 的 app_owner 1/7 中有用例用时 30009ms，超过 30000ms 用例时限（负载敏感，原因另查）；
#925 / #986 的完整 CI 各有分片跑满 60 分钟被取消（DEC-1433⑤，不重跑）。

按第 4 节口径（逐片运行 `shard-plan.mjs`，取标准错误首行的最重片估计，耗时表未重刷）：

| 组 | 旧片数 | 旧最重片估计 | 新片数 | 新最重片估计 | 相对旧片数 |
|---|---:|---:|---:|---:|---:|
| PGlite（2459 个文件） | 8 | 5358 秒 | 10 | 4287 秒 | 80% |
| PostgreSQL / app_owner（2458 个文件） | 7 | 4503 秒 | 9 | 3502 秒 | 78% |

按第 4 节口径，单次 Node 24 完整运行的同时就绪作业从 24 个增至 30 个（PGlite 10 + PG 9 + app_owner 9 + race 1 + light 1；
计入 audit-prod 则为 25→31）。每周定时和默认手动触发同跑 Node 22 与 24 时为 PGlite 20 + 9 + 9 + 1 + 2 = 41 个。
这已超过第 3 节实测的仓库可用并发（约 20～22），分片会排队；接受这一排队风险和额外 6 个作业的启动开销，换取慢分片的收尾余量。
各片实际用时以合并后第一次完整 CI 为准。

`test-durations.*.json` 本次不重刷：LPT 装箱对任意片数都适用。
合并队列脚本“含 `shard` 的作业 ≥ 8 个且无一 `skipped`”的判定仍满足，作业名格式不变。

## 7. main 推送复用 PR 分片（F-784，DEC-1515、DEC-1519）

只有 main 的 push 可进入 `reuse`。分类作业限时 6 分钟，其中取全历史限时 3 分钟，
`push-reuse.mjs` 的 Git 与只读查询合计限时 60 秒。失败、超时、证据不足都回到 `full`，不等在途运行。

1. 推送提交 M 必须恰有两个父提交，且从推送前的 main 到 M 不能改动 `.github/`。
2. 按第二父 M^2 查 ci.yml 的 pull_request 运行。核对成功运行同一次尝试的完整作业清单，
   按名称逐一确认 Node 24 的 PGlite 10 片、PG 9 片、app_owner 9 片和 F-043 race 成功。
3. 从该次 classify changes 的 checkout 日志取得唯一的 `Merge M^2 into B`，确认 B 是第一父的祖先。
   用 `git merge-tree --write-tree B M^2` 无冲突重算 T。同一日志须确认 `GENERATED_STRICT=1`，T 必须等于 M^2 的树。
4. T 与 M 相同，或差异全部通过 `ci-classify.sh --push-diff` 的文档判定才可复用。
   该入口和 PR 共用 `--no-renames -z` 文件清单及扩展名规则。代码改名成文档仍计入旧路径。

`reuse` 时轻量检查和生产依赖审计照跑。两个汇总都要求这两项和 `light-evidence` 成功，且各自负责的分片和竞态都为 skipped。
摘要和 notice 提供 M、M^2、B、PR 运行链接、29/29 及差异明细。push 成功本身不能证明执行过完整测试。
只差文档时，手册或 TSV 引起的回归可能到下一次完整运行才发现。

定时、手动运行始终完整，按运行 ID 单独分组。PR 和 push 延续原并发组及取消行为。
封版前在 main 手动跑完一次完整 CI，结论只适用于该次测试的提交。

## 8. F090b 证据快检独立运行（F-792，DEC-1567）

#1053 的轻量检查在快检期间触及 10 分钟上限。`light` 时限调至 15 分钟，
`light-evidence` 固定用 Node 24，与 `light` 并行，单独限时 10 分钟。

只有 `light` 模式且 `evidence_check=true` 时才执行检出、配置 pnpm 和 Node、安装依赖及严格快检。
判定范围仍是 `apps/api/src` 和 `tests/acceptance/support/route-policy`，差异读取失败或清单为空时也执行。
其他在途 PR、`full` 和 `reuse` 都启动作业并跳过五步，避免本机队列把队首跳过的作业判为真红。
两个汇总在上述三种模式都要求快检作业为 `success`，仅 `docs` 要求 `skipped`。

按第 6 节口径，分类后同时就绪的作业多 1 个。单次 Node 24 完整运行从 30 增至 31 个，
同时跑 Node 22 和 24 时从 41 增至 42 个（计入 `audit-prod` 分别为 32 和 43 个）。
即使五步都跳过，独立作业仍占用 runner 并按作业单独计费。第 7 节的 29 项复用清单不变。
