F-606 合 main 完成 head=45e5fa2f1257f87b6b4b9321ac747d72ed4dce87 解冲突 19 行 待开 PR

## 合并与计行

- 分支 `codex/F-606-report-export-audit`。合并提交 `d93d91ffd8743cc09f5912b9645fe1ed596f1253` 的第一父提交为基线 `7c6346beec44009a1f3dfc2037db4d2fba23e3e6`，第二父提交为 main `b75367939ecc3cd0ae25804d747405b3cf049e93`。首行是清理后的代码提交，结果文件另行提交。
- 产品改动新增 9 行、删除 10 行，共 19/60 行。下列计数不含生成物、main 引入的改动和原有 F-606 改动。

## 冲突与解法

- `apps/api/src/modules/analytics/hr-movement-routes.ts:407–427`（相对 main +2/−8）保留 main 的查询和下载模式，向统一导出审计传入查询实际使用的 `filters.employType`。
- `apps/api/src/modules/analytics/stat-report-export.ts:33,50–55`（相对基线 +3）原样传递该枚举。`apps/api/src/modules/hr-analysis/report-export-audit.ts:15,18–28`（相对基线 +4/−1）只在显式应用该条件时写入 `attachment.filter.employType`，其他导出保持空附件。
- `apps/api/src/modules/analytics/hr-structure-routes.ts:285–289`（自动合并后 −1）删除未使用的解构，完整查询仍交给 `loadReport`。
- `tests/acceptance/support/route-policy/required/digests/nodes.ts:646,5162` 和同目录 `units.ts:72,117,1015,1030,3412,3421` 由仓库脚本取 main 后重算。清理后脚本只更新 `units.ts:117`。合并日志记录上述两个生成物和流动路由共 3 个冲突，脚本处理生成物后 `git diff --name-only --diff-filter=U` 只列流动路由，提交前为空。

## employType 证据

- `apps/api/src/modules/analytics/hr-movement-report-query.ts:40–50` 校验枚举，`hr-movement-routes.ts:154–165` 将同一组筛选传给鉴权和查询，`hr-movement-cohort.ts:62–68,105–106` 校验字段权并应用筛选。
- `tests/acceptance/AC-HA-F605-09-movement-export.test.ts:269–296` 验证实习与内部员工的统计差异，各月、各机构两种模式共 4 条日志均保留 `intern`。撤权、非法值、重复参数和 F605-13 查询与导出参数一致性用例均通过。

## 云端运行情况

- 拉取、检出和 pnpm 10.34.6 冻结安装通过。首次安装首错 `npm error code ENOENT`，改用工作区缓存后成功。
- `pnpm -s merge:main` 首次按预期停在 `CONFLICT (content): Merge conflict in apps/api/src/modules/analytics/hr-movement-routes.ts`。解决后 `--continue` 成功，清理后 `--continue --no-fetch` 成功。重算 151 个用例通过，39 个登记文件核对通过，7 项证据差异均可解释。
- PGlite 验收与相关单测共 98 个文件、957 个用例全部通过，含 AC-HA-F606-export-audit 全部 16 个用例。清理后复核 F606、F482-quality 和 F605-08 共 34 个用例通过，未重复计数。
- 初次 lint 在 `hr-structure-routes.ts:289` 报 `'employType' is assigned a value but never used. Allowed unused vars must match /^_/u`，同一行的 `filter` 也未使用。删除该行后，`pnpm -s typecheck`、`pnpm -s lint`（含 Prettier）均通过。`git diff --check` 和 `git diff --check origin/main HEAD` 均无输出。
- 云端无 PG，03 本机补跑。本分支无新增迁移。按 DEC-1392 跳过本机内存门禁、F090b、tsc 名额锁和本机 PG16 实例。
