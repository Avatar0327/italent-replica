FE-R2e2-1b r4 完成 head=b02c5495a44152d5e4dea25a27b8ec651a7e7cd0 产品 309 行 / 测试 446 行 待审

## 改动与复现

- 续做基线 `33f13ee60ac0b852030585f397843e70fc1c772e`，未合 main。首行 head 为代码提交，结果另交。
- `apps/web/src/org-adjustment/org-create.ts:99–109` 仅改 withDateDiff。409 重读成功后，页面已知无权或最新数据缺生效日，都追加 unverifiableDate。两边有日期且有权时仍按原逻辑比较。复用 `CreateActions.tsx:87–92` 和 `messages.ts:36` 的“原单生效日无权查看，无法核对”，F-123 确认和按新版本保存流程不变。
- `apps/web/src/org-adjustment/AC-FE-R2e2-1b.test.ts:378–402` 新增 1 例。打开弹窗并编辑后保留有权快照，保存返回 409，详情与预览重读均裁掉日期。修复前实测红，393 行收到“字段值无变化，请核对最新版本后继续。”修复后确认区提示无法核对，不显示无变化，确认后保留草稿、可改编码和保存，无自动重提。
- 相对 `36ee9ddc0` 逐文件复算产品 309 → 309 → 309（+303/−6），距本轮上限 320 余 11 行。测试 +446/−0（前端 402、contract 26、冒烟 18）。相对续做基线产品 +3/−3，测试仅追加 26 行。原 24 例、contract 和 AC-OA-42 冒烟断言未改，未加重试。
- 按 DEC-1412 和派发单审查要点核对，仓库未提供 `.dev_inputs/rfer2e21b_r3.md`，原站该异常态未验证。OCR 前端规则 1 组，逐文件自检未发现新增问题。核心门禁无变化。

## 云端运行情况

- 首次检出报 `fatal: 'origin/codex/FE-R2e2-1b-org-create' is not a commit and a branch 'codex/FE-R2e2-1b-org-create' cannot be created from it`。显式拉取跟踪引用后成功。pnpm 10.34.6 冻结安装通过。
- Web 全目录与改动文件 ESLint、Prettier 通过，Web typecheck、build 通过，`git diff --check` 无输出。
- Vitest 含 PGlite，15 个文件 127/127 通过，覆盖 R2e1、1a、1b（25/25）、1b-contract、F-123、F-142、F566/F570 组织调整和 AC-OA-42。云端无 PG，03 本机补跑。
- `pnpm -C apps/web test:smoke AC-FE-R2e1 --workers=1` 使用系统 Chromium 156，首行 `Running 14 tests using 1 worker`，结果 `14 passed (3.2m)`。有 NO_COLOR 警告及一次 Vite 代理连接被拒，原始首行如下。

```text
[WebServer] 1:15:20 PM [vite] http proxy error: /api/tenant/org-adjustment/adjustments/14d04439-b9f6-4940-b797-88c5e0f9b3f0/preview
[WebServer] AggregateError [ECONNREFUSED]:
```
