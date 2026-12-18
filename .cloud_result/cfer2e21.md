【等决定】超线

FE-R2e2-1 按 DEC-1235 / 1369 停手。产品代码实测 303 行，超出 3 行。已撤回本片全部产品与测试改动，分支只交本结果文件。编辑器尚未交付。

- 派发时基线为 `161da7ebf059229ccc0608ad3c0ee6025853e97b`。
- 云端执行 `git fetch origin main` 后从 `35cfad99dc2dbfad41c46a5c54f35e9a6b1b5912` 新建 `codex/FE-R2e2-1-adjust-editor`。

## 行数与改动对照

按新增加删除计，产品阶段计数为 92 → 272 → 265 → 303。最后一批处理 ESLint 函数长度限制时，我低估了改写旧行的增删量。以下为撤回前的统计，最终交付产品 0 行、测试 0 行。

| apps/web/src/org-adjustment 下的文件 | 改动 | 新增 | 删除 |
| --- | --- | ---: | ---: |
| AdjustmentDetail.tsx | 详情入口与编辑权限 | 14 | 12 |
| ApplicationForm.tsx | 校验并保存申请后进入编辑器 | 31 | 22 |
| Editor.tsx | 生效日树、三种新建与错误提示 | 162 | 0 |
| Preview.tsx | 复用节点名称和标记 | 1 | 1 |
| commands.ts | 路由 4 提交、回执与恢复 | 31 | 18 |
| messages.ts | 中文文案 | 6 | 1 |
| model.ts | 节点引用与增减字段 | 4 | 0 |
| 合计 | | 249 | 54 |

测试共 281 行，含前端用例 224 行、PGlite 契约用例 30 行、第一片冒烟新增 24 行和删除 3 行。

## 建议拆分

1. FE-R2e2-1a 预计 130～160 行。交付申请保存、入口权限、编辑器骨架与路由 15 预览树。复用第一片标记，按接口展示职位增减、编制原值与增减，不补人数。
2. FE-R2e2-1b 预计 180～220 行。交付三种新建、按钮和字段权限、两种组织引用、路由 4 回执、冲突重读、未知结果锁定与成功刷新。保留真实后端契约和浏览器验收。

## 云端运行情况

以下为撤回前的阶段记录，不能作为交付通过依据。

- 依赖安装成功。默认 pnpm 11 首报 `[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts`，切换版本时首报 `ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY`，改用仓库指定的 `CI=true npx --yes pnpm@10.34.6 install --frozen-lockfile` 成功。
- 前端测试先红，新增用例 12 失败、2 通过。中间版组织调整测试 20/20 通过，覆盖入口、三种标记、无人数、按钮权限、三种载荷、刷新及 400 / 403 / 409。
- PGlite 新建下级后读取预览契约 1/1 通过。云端无 PG，03 本机补跑。
- 改动文件 ESLint 未通过。停手时剩余 `commands.ts:129:8 Function 'useAdjustmentCommand' has too many lines (84). Maximum allowed is 80`。
- 已运行 Prettier 格式化。因超线未完成最终 Prettier 检查、全库 lint、build 和 OCR 自检。云端按 DEC-1392 跳过本机门禁。
- `pnpm -s typecheck` 退出码 0，运行跨越撤回操作，不能证明单一版本通过。
- Playwright 串行运行 12 条，10 通过、2 失败。含新建下级和预览刷新的 AC-OA-42 通过。非安全上下文用例首报 `TimeoutError: locator.click: Timeout 15000ms exceeded.`，撤权重读用例首报 `TimeoutError: page.waitForResponse: Timeout 15000ms exceeded while waiting for event "response"`。运行期间发生代码变更和撤回，未重试。
- 清理后 `git diff --check` 无输出。未修改后端、工作流或文档。
