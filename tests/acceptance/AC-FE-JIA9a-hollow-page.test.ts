/// <reference lib="dom" />
// @vitest-environment happy-dom
import { resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { h, uiHarness } from './support/f474-ui.js';
const { TransferList } = await import(resolve('apps/web/src/transfer/TransferList.tsx'));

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

let ui: ReturnType<typeof uiHarness>;
beforeEach(() => {
  ui = uiHarness();
});
afterEach(async () => {
  await ui.close();
});

it('AC-FE-JIA9a 调动列表拿到空壳时照常显示表头和空列表，不出现合成行', async () => {
  await ui.render(h(TransferList, { view: 'progress' }));
  expect(ui.headers()).toContain('工号');
  expect(ui.host.querySelectorAll('tbody .ant-table-row')).toHaveLength(0);
  expect(ui.host.querySelector('.ant-empty')).not.toBeNull();
  expect(ui.host.textContent).not.toMatch(/林晓|DEMO-001|demo-transfer/);
});
