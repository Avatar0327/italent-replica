FE-R2e2-1b r3 完成 head=f3ed576babd84220d67b501c4f5ee7dc3f863e4e 产品 309 行 / 测试 420 行 待审

## 同类位置清单（修改前）

以下文件均在 `apps/web/src/org-adjustment/`。

- `org-create.ts:18–22,52–61,81,92–99` 与 `CreateActions.tsx:37,87–93`。新建组织、下级、同级共用一个确认区。唯一进入原单基线和重读值的上下文字段是生效日。详情和预览按权限裁剪日期，任一侧缺值就跳过比较，日期行又受查看权过滤，空表误报“字段值无变化”。
- `CreateActions.tsx:18–75,94,130–140`。入口由本次操作选定，参照节点和上级根据最新预览校验。名称、编码、简称和可选上级是新建草稿，没有原单对应值。主题、范围、审批主体等主单字段未进入本片差异比较。单号和版本用于定位与并发校验。未发现第二个同类字段。

## 改动对照

- `org-create.ts:17,86–87,99–110` 在 withDateDiff 统一判断。409 重读成功且无查看权时追加 unverifiableDate，原值、最新值和草稿值全部留空。两次读取均可能被裁剪，不能断言日期已变。有查看权时沿用原值比较。
- `CreateActions.tsx:83–94`、`messages.ts:36` 用只读提示行显示“原单生效日无权查看，无法核对”。不传日期，不加保存拦截，不改 F-123 公共空表文案。

## 新增用例与行数

- `AC-FE-R2e2-1b.test.ts:350–376` 模拟原单日期从 2026-12-21 改到 2026-12-23，详情与预览都裁剪日期。修复前实跑红，`AssertionError: expected '字段值无变化，请核对最新版本后继续。' to contain '原单生效日无权查看，无法核对'`。修复后确认区显示提示，不显示无变化或日期，确认前保存锁定，确认后保留名称、可改编码并恢复保存。原 23 条、contract 和 AC-OA-42 冒烟未改，未加重试。
- 相对 `36ee9ddc0` 产品 +303/−6 共 309 行，余 11 行。逐文件复算为 296 → 306 → 307 → 308 → 309。测试 +420/−0，含前端 376、contract 26、冒烟 18。相对续做基线 `4815ce1ba8e9fe3a5742cd3eeb7c489d768c7458` 产品 +24/−11，测试仅追加 28 行。首行 head 为代码提交，报告另交。

## 自查

- `org-create.ts:18–30,37–55,58–80` 沿用原单集合路径、日期上下文、实际提交版本验回执和冲突重读。核对“版本冲突在确认区显示生效日期原值和最新值”“保存收到错单号 201”“断网锁定”用例，409 与结果未知分开处理。
- `CreateActions.tsx:18–37,130–141` 沿用主单 update、组织 create 和可编辑字段投影。核对“按两个对象投影字段”和新增反向用例。只读提示不参与请求、过滤或排序。未改后端、共享登记或核心门禁。
- 按 F273A、R2-T08、F-123 和 DEC-1411 核对。原站该异常态未验证，沿用现有差异表。仓库未提供 `.dev_inputs/rfer2e21b_r2.md`，按派发单审查要点处理。origin/main 仅多 DEC-1411 文档，按范围未合入。

## 云端运行情况

- 首次检出报 `fatal: 'origin/codex/FE-R2e2-1b-org-create' is not a commit and a branch 'codex/FE-R2e2-1b-org-create' cannot be created from it`。显式拉取远端跟踪引用后检出成功。pnpm 10.34.6 冻结安装通过。
- Web 全目录及改动文件 ESLint、Prettier 通过，Web typecheck、build 通过，`git diff --check` 无输出。初检 `[warn] apps/web/src/org-adjustment/org-create.ts`、`Function 'useOrgCreate' has too many lines (82). Maximum allowed is 80` 及单行 122 字符问题已修。
- Vitest 含 PGlite，`16 passed (16)`，`135 passed (135)`。覆盖 R2e1、1a、1b、1b-contract、F566/F570 组织调整、F110-24、F123、F142 和 AC-OA-42。云端无 PG，03 本机补跑。
- `pnpm -C apps/web test:smoke AC-FE-R2e1 --workers=1`，Chromium 156，首行 `Running 14 tests using 1 worker`，结果 `14 passed (5.1m)`。有颜色配置和缺少 DEV_IDENTITY_SECRET 提示，两次代理报 `AggregateError [ECONNREFUSED]`，原始首行如下。

```text
[WebServer] 12:00:03 PM [vite] http proxy error: /api/tenant/org-adjustment/adjustments/e628d5b4-3032-4fcd-9d20-05e4e259a1ff/preview
[WebServer] 12:01:03 PM [vite] http proxy error: /api/tenant/org-adjustment/adjustments/542da11d-df3d-4ce9-bd3a-e9f6f71924f4
```

- OCR 安装初报 `npm error code EALLOWSCRIPTS`，改用独立前缀安装成功。自动审批因私有代码可能外传拒绝 OCR delegate 预览和规则命令。已直接对照 `.opencodereview/rule.json` 前端规则逐文件自查，未发现新增阻塞项。未开 PR。
