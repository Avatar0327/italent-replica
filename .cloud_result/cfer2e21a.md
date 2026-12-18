【等决定】FE-R2e2-1a 旧冒烟要求显示已移除的占位文案。代码 head=1fca01a644a76d3a72d37c49bf60be12dbb0c1bd 产品 188 行 / 测试 235 行

基线为 origin/main 的 b75367939ecc3cd0ae25804d747405b3cf049e93，分支为 codex/FE-R2e2-1a-adjust-editor。

## 待决定

AC-FE-R2e1.smoke.spec.ts:250–251 在未选择调整范围时点击“去调整”，要求看到“编辑器在第二片提供”。真入口会先保存，接口返回 400 并提示“调整范围须选择 1～20 个组织”。原断言按要求保留，AC-OA-42 在这里中断。建议允许将该条占位断言替换为校验 400、保留输入和未进入编辑器，其余断言照旧。

## 改动与验收

以下路径相对 apps/web/src/org-adjustment。

- ApplicationForm.tsx:65–84、../foundation/FormOverlay.tsx:35,68–103 共用校验、提交锁、字段投影和拒绝提示。为共用表单增加可选的第二提交按钮，未配置时沿用原页脚。
- commands.ts:71–81,163–196、AdjustmentPage.tsx:30–35、AdjustmentDetail.tsx:60–111 在保存成功后用回执 ID 进入原详情路由的 action=editor。无改动沿用第一片免 PATCH 逻辑。详情直达也校验本人、实时视图、已暂存或已驳回、update、EditAdjustOrgDetailBtn 和命令锁。
- Editor.tsx:8–61、Preview.tsx:20–29、model.ts:59–61、messages.ts:22–27 实现标题、返回、左树右操作区。只读路由 15 的范围树，沿用名称遮蔽和新增、变更、停用标记。按返回值显示生效日、职位增减、编制原值与增减，保留零值，不显示在岗或兼岗人数。403、404 由底座提示，仍可返回。
- AC-FE-R2e2-1a.test.ts:116–196 共 10 例通过，覆盖正反向权限、不可编辑状态、校验与拒绝、保存成功、返回、树和错误提示。apps/web/smoke/AC-FE-R2e1.smoke.spec.ts:565 追加的真实后端新建、修正、进入、返回、再进入用例通过。既有断言未改。
- git diff --numstat 基线至代码提交，产品 9 文件 +143/-45，测试 3 文件 +235/-0，结果文件另计。无业务后端、迁移、共享登记表、CI 或依赖清单改动。

## 一致性与内核自查

按 F273A §4、§8.1 与 R2-T08 §4.5、§5.6、§6.2、§9.2 实现。复用详情抽屉，原站像素级布局未验证。操作区仅留标题，路由 4 和新建组织留给 1b。未登录原站，未引用旧代码。OCR 两组规则逐文件核对，核心门禁无变化。

- a、b、g　commands.ts:106–119,131–161,184–196 用实际 sent.revision 验回执，沿用原单重读、核对、草稿回填和未知结果锁定及回查。AC-FE-R2e1 的回执、冲突重读、丢回执重开和 F566、F570 通过。
- c、d　commands.ts:71–103、ApplicationForm.tsx:65–84、Editor.tsx:8–46 按操作与字段授权提交，预览不另查补值。新测的权限、裁剪、零值用例通过。
- e、f　commands.ts:125,183、apps/web/smoke/AC-FE-R2e1.smoke.spec.ts:565 沿用集合或原单稳定槽键，业务日期在命令上下文。冒烟使用真实 PGlite 服务和回执。

## 云端运行情况

- git fetch origin main、建分支、CI=true npx --yes pnpm@10.34.6 install --frozen-lockfile 均成功。首次 npx 报 npm error code ENOENT，改用工作区可写缓存后成功。
- pnpm lint、pnpm -s typecheck、pnpm build、改动文件 ESLint 与 Prettier 均通过。git diff --check 无输出。
- Vitest 相关 31 文件共 278 例。首轮 276 通过，F566 两例报 AssertionError: expected "vi.fn()" to be called with arguments: [ Array(1) ]。已恢复普通保存回调单参数，复核 R2e1、R2e2-1a、F566、F570 四文件 35/35 通过。其余含 F123、F142、F110-24 及 PGlite 的 OA-19、24、27、42、44、F411、11cb 预览均通过。
- 串行 Playwright 使用系统 Chromium。F123 与 F123-R2 共 13/13 通过。AC-OA-19-44 初次遇 TimeoutError: locator.check: Timeout 15000ms exceeded.，复核时遇 Error: apiRequestContext.fetch: read ECONNRESET。apps/web/smoke/fer2e1-live-backend.ts:208–209 为测试服务设置 Connection: close 后，导出和切换申请均通过。未加重试。
- pnpm -C apps/web test:smoke AC-FE-R2e1 --workers=1 最终 12/13 通过，唯一失败为上述 AC-OA-42，首行 Error: expect(locator).toBeVisible() failed。另有两条预览代理日志 AggregateError [ECONNREFUSED]，对应测试通过。夹具调整后另跑 web typecheck、夹具 ESLint 和 Prettier，均通过。
- 云端无 PG，03 本机补跑。按 DEC-1392 跳过本机内存、F090b、tsc 名额锁和临时 PG16。
