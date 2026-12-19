FE-R2e2-1b r2 完成 head=e53d2cc22dd1a8adf487b626a7af5b37dca3a4df 产品 296 行 / 测试 392 行 待审

续做基线 `eb36dfee0e9870a043a1899c6431b4799f79df1d` 已包含 origin/main。首行 head 为代码提交，结果文件另交，由 03 在开 PR 前删除。

## 改动与行数

文件均在 `apps/web/src/org-adjustment/`。

- P2-1 见 `CreateActions.tsx:78,126–130`、`messages.ts:35`。普通 409 后预览读取失败，原弹窗提供“重读预览”。读取期间保存保持锁定，成功后保留草稿，用户改编码再保存。重读只发 GET。
- P2-2 见 `org-create.ts:81,92–99`、`CreateActions.tsx:37,87–93`。用 F-123 的原单基线和重读值比较生效日期，仅在有查看权且日期变化时显示只读差异。日期不进新建请求体，核对后保留可编辑草稿。
- 每改完一个文件均按指定命令复算。相对 `36ee9ddc0`，产品 +290/−6 共 296 行，余 4 行。测试 +392/−0，含前端 348、契约 26、冒烟 18 行。本轮相对续做基线，产品 +28/−6，测试仅追加 94 行。两份结果文件均不计。

## 新增用例与修复前验证

`AC-FE-R2e2-1b.test.ts` 原 20 条、contract 和 AC-OA-42 冒烟断言均未改，未加重试。

- 第 257 行，修复前红，弹窗缺少“重读预览”。现验证编码冲突 409 → 预览 503 → 手动重读 → 名称和编码保留 → 改码保存成功并显示新增。
- 第 292 行，修复前红，确认区显示“字段值无变化”。现验证原值 2026-12-21 → 最新值 2026-12-23，核对后可改编码，按版本 2 提交且请求体不带日期。
- 第 326 行，修复前已绿。经保存入口返回错单号 201，界面保持结果待确认，关闭后三个入口均锁定，点击及查询后仍只有一次 POST。

## 内核与范围自查

- `org-create.ts:12–26,31–50,52–75`、`model.ts:130` 按原单集合路径占槽，日期放在上下文。用实际提交版本、单号和明细 ID 验回执。普通拒绝、版本冲突和结果未知分别处理。覆盖见上述三例及“断网锁定，关闭重开仍锁定，查询确认后刷新”。
- `CreateActions.tsx:18–37,130–140` 复用主单 update、组织 create、入口按钮和字段裁剪，沿用内核回填。覆盖见“按两个对象投影字段”和缺权用例。未改列表、查询、共享登记、F-123、后端或核心门禁。
- 按 F273A §1.3、R2-T08 §6.2 和 F-123 自查。保留底座“保存”文案，原站为“确定”。两处异常态的原站布局未验证，按派发卡复用现有弹窗和差异表。OCR 按 Web、冒烟、验收三组核对，无新增阻塞项。

## 云端运行情况

- 首次拉取后云端仅跟踪 main，检出报 `fatal: 'origin/codex/FE-R2e2-1b-org-create' is not a commit and a branch 'codex/FE-R2e2-1b-org-create' cannot be created from it`。补跟踪已有远端分支后检出成功。pnpm 10.34.6 冻结安装通过。
- Web 全目录 ESLint、Prettier、typecheck、build 和改动文件 ESLint、Prettier 均通过。`git diff --check` 无输出。初检 `[warn] apps/web/src/org-adjustment/CreateActions.tsx` 和 `Function 'useOrgCreate' has too many lines (84). Maximum allowed is 80` 已通过格式化及提取函数解决。
- Vitest 最终 `16 passed (16)`，`149 passed (149)`，含 PGlite。上轮报告未列 7 个文件名，按 R2e1、R2e2-1a、R2e2-1b、1b-contract、F566 组织调整、F570 组织调整、F110-24 跑 7 文件 69 条，另跑 F123、F142 和 AC-OA-42 相关 9 文件 80 条。F566 警告首行 `An update to ItemHolder inside a test was not wrapped in act(...).`
- `pnpm -C apps/web test:smoke AC-FE-R2e1 --workers=1` 使用云端 Chromium 156。首行 `Running 14 tests using 1 worker`，结果 `14 passed (2.9m)`。仅有颜色配置警告 `Warning: The 'NO_COLOR' env is ignored due to the 'FORCE_COLOR' env being set.`
- 云端无 PG，03 本机补跑。按 DEC-1392 跳过本机内存门禁、F090b、tsc 名额锁和 PG16 临时实例。未开 PR。
