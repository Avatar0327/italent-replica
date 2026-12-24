import { readdirSync, readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it } from 'vitest';

// 无会话来源登记。导入 worker 直接写入，不调用 runCommand。开发身份、演示入口沿用 tenantOf。
const registered = {
  'esign/scheduler.ts': '电子签截止提醒，SYSTEM_USER_ID',
  'personnel/order-code-scheduler.ts': '排序码定时处理，SYSTEM_USER_ID',
  'succession/calc-jobs.ts': 'prepareCommand，平台运营跨租户计算，留给 3b',
  'succession/platform-routes.ts': '平台运营重新编译，operatorOf，留给 3b',
  'survey360/answering.ts': '公开链接，SYSTEM_USER_ID',
  'survey360/portal.ts': '门户令牌经 registerAnswerRoutes 转交，SYSTEM_USER_ID',
};

it('A8 命令模块新增手工拼接的租户身份必须登记，覆盖直接传入、局部变量与工厂返回', () => {
  const root = 'apps/api/src/';
  const found: string[] = [];
  for (const file of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
    if (!file.endsWith('.ts') || file.endsWith('.test.ts')) continue;
    const text = readFileSync(root + file, 'utf8');
    if (!/(runCommand|runJobCommand|registerAnswerRoutes)/.test(text) || !text.includes('timezone')) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    let entry = false;
    const local: string[] = [];
    function visit(node: ts.Node) {
      if (ts.isIdentifier(node) && ['runCommand', 'runJobCommand', 'registerAnswerRoutes'].includes(node.text))
        entry = true;
      if (ts.isObjectLiteralExpression(node)) {
        const keys = node.properties.map((p) => p.name?.getText(source));
        const manual = ['tenantId', 'userId', 'timezone'].every((k) => keys.includes(k));
        // 两处授权请求只交给 authorize，不能作为命令上下文。已经带有 session 的也不是无会话入口。
        if (manual && !keys.includes('session') && !keys.includes('action')) local.push(file.replace(/^modules\//, ''));
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    if (entry) found.push(...local);
  }
  expect(found.sort()).toEqual(Object.keys(registered).sort());
});
