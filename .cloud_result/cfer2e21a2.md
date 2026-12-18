FE-R2e2-1a r2 完成 head=061f9fc9ae27108352d87f0c4b9d802e79d37281 产品 0 行 / 测试 12 行 待审

从远端已有分支 codex/FE-R2e2-1a-adjust-editor 续做，基线为 13211ea2a6c9a2153f8e1ef1b648a57c9de1aa0e。首行 head 为测试提交，结果文件单独提交。

## DEC-1395 改动对照

仅替换 apps/web/smoke/AC-FE-R2e1.smoke.spec.ts 中 AC-OA-42 原第 251 行的占位断言。新增 11 行、删除 1 行。逐字节核对确认其余原有内容不变，未加重试。

1. 第 250–252 行在点击“去调整”前用 responseFor（第 95–98 行封装 page.waitForResponse）监听申请保存 POST，断言响应为 400。
2. 第 253 行精确匹配可见提示“调整范围须选择 1～20 个组织”。
3. 第 254–258 行核对调整主题、生效日期、调整内容和审批主体组织的选中值均与填写时一致。
4. 第 259–261 行确认申请表单仍可见，编辑器标题和调整预览区域均不可见。

## 云端运行情况

- 已抓取原分支及 main，按原分支检出，未合并 main，未改写历史。CI=true npx --yes pnpm@10.34.6 install --frozen-lockfile 成功。
- pnpm -C apps/web test:smoke AC-FE-R2e1 --workers=1 使用 PGlite 串行运行，13/13 通过，退出码 0。

```text
Running 13 tests using 1 worker
  ✓   1 [chromium] › smoke/AC-FE-R2e1.smoke.spec.ts:128:1 › AC-OA-19 组织管理入口、列表三项筛选、八项审批状态 (5.3s)
  ✓   5 [chromium] › smoke/AC-FE-R2e1.smoke.spec.ts:234:1 › AC-OA-42 新建草稿、0 和 21 个范围由服务器拒绝、编辑后提交 (25.1s)
  13 passed (2.7m)
```

- Vite 记录一次预览请求代理错误 AggregateError [ECONNREFUSED]，未导致用例失败。
- AC-FE-R2e2-1a.test.ts 原有 10/10 通过。Web typecheck、build、改动文件 ESLint 和 Prettier 均通过。git diff --check 无输出。
- 云端无 PG，03 本机补跑。按 DEC-1392 跳过本机内存门禁、F090b 脚本、tsc 名额锁和临时 PG16。
