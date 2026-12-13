// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { h, uiHarness } from './support/f474-ui.js';
import { TransferList } from '../../apps/web/src/transfer/TransferList.js';

// 用生产构建同一个生成函数产出的空壳替换调动替身，按页面真实渲染核对表现。
vi.mock('../../apps/web/src/demo-stubs/transfer.js', async () => {
  const { resolve } = await import('node:path');
  const { hollow } = await import('../../apps/web/dev/demo-stub-guard.js');
  const ts = (await import('typescript')).default;
  const code = hollow(ts, resolve('apps/web/src/demo-stubs/transfer.ts'));
  const names = [...code.matchAll(/^export (?:const|function) (\w+)/gm)].map(([, name]) => name);
  return new Function(`${code.replaceAll(/^export /gm, '')}\nreturn { ${names.join(', ')} };`)() as object;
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
