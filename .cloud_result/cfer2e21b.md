FE-R2e2-1b 完成 head=e8baad7900bbb0e9b49fe9fe13ad42ccd8d13ee7 产品 274 行 / 测试 298 行 待审

基线 origin/main 36ee9ddc03354c67f71ec0e1c23fcaf21cebdfd2，已含 1a。产品 +268/-6，测试 +298/-0，按 git diff --numstat 计，不含本文件。

## 改动与内核自查

以下产品文件均在 apps/web/src/org-adjustment/。

- AdjustmentDetail.tsx:89、Editor.tsx:31、Editor.tsx:50 传入原单和刷新函数，选择树节点后可新建下级或同级。自选上级只列范围预览内未停用的节点。
- CreateActions.tsx:12、:18、:40、:80 和 messages.ts:16 按入口按钮、主单 update、组织 create 和两对象字段权限控制表单。FormOverlay 只提交可编辑字段，按接口限制名称、编码、简称长度。
- model.ts:59、:126、:130 区分 orgId 和 itemId，按入口发 parent 或 siblingOf。核对回执单号、实际提交版本加一和明细 ID。
- commands.ts:16、org-create.ts:11、:30、:51 复用 F-123 和原模块存储。按单据下的 org-items 集合隔离恢复槽，生效日在上下文中。成功刷新详情和树，409 重读预览，版本冲突另读原单、保留可编辑草稿并显式核对。结果未知跨入口锁定，查询原命令并核对原单版本，不自动重发。
- 与原站的一致性依据 F273A 和设计 §6.2。复用底座“保存”按钮，取证为“确定”。精确布局未验证，未登录原站。“确定并设置编制”留给 R2e2-5。未改后端、核心门禁或共享登记。

## 验收与自检

- AC-FE-R2e2-1b.test.ts:135 起覆盖三入口两类引用、added、按钮与字段裁剪、400/403/409、延迟预览、断网重开和查询未确认。实现前 14 条失败，最终 20 条通过。
- tests/acceptance/AC-FE-R2e2-1b-contract.test.ts:8、:21 覆盖新建下级后读真实预览及无效回执。apps/web/smoke/AC-FE-R2e1.smoke.spec.ts:612 验证 AC-OA-42 写入 201、预览 200 和新增标记。
- OCR 按 Web、冒烟、验收三组自检。延迟预览用例复现 409 提示过早，已修复并验证。未发现待修阻塞项。

## 云端运行情况

- pnpm 10.34.6 冻结安装、lint、typecheck、build、改动文件 ESLint / Prettier 和 git diff --check 均通过。
- Vitest 相关回归 7 文件 65 条通过，补回执反例后本片单跑 22 条通过。PGlite 通过。云端无 PG，03 本机补跑。
- Chromium 串行冒烟 14/14 通过。既有 F110-23 用例附近两次记录 Vite 预览代理错误首行 `[vite] http proxy error: …/preview`，随后为 ECONNREFUSED。本片单跑及整组均通过。
- 按 DEC-1392 跳过本机内存门禁、F090b、tsc 锁和 PG16 临时实例。未开 PR。结果提交由 03 在开 PR 前删除。
