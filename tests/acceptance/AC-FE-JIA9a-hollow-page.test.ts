/// <reference lib="dom" />
// @vitest-environment happy-dom
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { hollow } from '../../apps/web/dev/demo-stub-guard.js';

// 生产空壳条件：demo-stubs 下每个替身都换成生产构建同一个生成函数产出的空壳，再动态导入页面。
// 不按页面逐个点名，页面经任何路径引用到替身，拿到的都是生产里的空值（C 审 P2-2 曾因此抛 TypeError）。
// 模块执行器只允许读工作区内的文件，空壳放在仓库 node_modules 下，每次覆盖。
const stubDir = resolve('apps/web/src/demo-stubs');
const shellDir = resolve('node_modules/.jia9a-c');
mkdirSync(shellDir, { recursive: true });
for (const name of readdirSync(stubDir)) {
  const shell = join(shellDir, name.replace(/\.ts$/, '.mjs'));
  writeFileSync(shell, hollow(ts, join(stubDir, name)));
  vi.doMock(join(stubDir, name), () => import(/* @vite-ignore */ shell));
}
const { h, uiHarness } = await import('./support/f474-ui.js');
const { TransferList } = await import(resolve('apps/web/src/transfer/TransferList.tsx'));
const { UsersPage } = await import(resolve('apps/web/src/settings/UsersPage.tsx'));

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
