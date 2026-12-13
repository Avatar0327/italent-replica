/// <reference lib="dom" />
// @vitest-environment happy-dom
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { h, uiHarness } from './support/f474-ui.js';
const { TransferList } = await import(resolve('apps/web/src/transfer/TransferList.tsx'));
const { UsersPage } = await import(resolve('apps/web/src/settings/UsersPage.tsx'));

// 用生产构建同一个生成函数产出的空壳替换调动替身，按页面真实渲染核对表现。
// 模块执行器只允许读工作区内的文件，临时文件放在仓库 node_modules 下，每次覆盖。
vi.mock('../../apps/web/src/demo-stubs/transfer.js', async () => {
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { hollow } = await import('../../apps/web/dev/demo-stub-guard.js');
  const ts = (await import('typescript')).default;
  const dir = resolve('node_modules/.jia9a-c');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'transfer.mjs');
  writeFileSync(file, hollow(ts, resolve('apps/web/src/demo-stubs/transfer.ts')));
  return import(/* @vite-ignore */ file);
});

it('AC-FE-JIA9a 调动列表拿到空壳时照常显示表头和空列表，不出现合成行', async () => {
  const ui = uiHarness();
  await ui.render(h(TransferList, { view: 'progress' }));
  expect(ui.headers()).toContain('工号');
  expect(ui.host.querySelectorAll('tbody .ant-table-row')).toHaveLength(0);
  expect(ui.host.querySelector('.ant-empty')).not.toBeNull();
  expect(ui.host.textContent).not.toMatch(/林晓|DEMO-001|demo-transfer/);
  await ui.close();
});

// DEC-1281 / DEC-1285：内部员工页的占位列不来自替身，生产空壳下照常渲染（C 审 P2-2 曾因空列定义抛 TypeError）。
it('AC-FE-JIA9a 内部员工页照常渲染，保留 7 个原站占位列及 F474 列宽', async () => {
  const ui = uiHarness();
  await ui.render(h(UsersPage, { code: 'users.internal', title: '内部员工', editable: false }));
  expect(ui.headers()).toEqual([
    '姓名',
    '登录手机号',
    '联系邮箱',
    '联系手机号',
    '部门',
    '职务',
    '工号',
    '入职时间',
    '直线经理',
    '状态',
  ]);
  expect(ui.widths()).toEqual([128, 128, 188, 128, 128, 128, 128, 93, 118, 128].map((n) => `${n}px`));
  await ui.close();
});
