/// <reference lib="dom" />
// @vitest-environment happy-dom
/**
 * AC-FE-F590（F-590 第 2 轮，Sol r1 P3-1）公用收尾 clearMessages 的自证：
 * 只导入 helper、不另装补丁时，静态 message 能渲染出来（helper 已装 React 19 兼容补丁，antd 不报“[antd: compatible]”），
 * 提示节点先出现，再由 clearMessages 清零。补丁缺失时静态提示渲染不出来，清零断言只读到空列表，防御就失效了。
 */
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { clearMessages } from './support/antd-message.js';

const requireWeb = createRequire(resolve('apps/web/package.json'));
const { act } = requireWeb('react');
const { message } = requireWeb('antd');
const TEXT = 'F590 静态提示自证';
const notices = () => Array.from(document.querySelectorAll('.ant-message-notice-wrapper'));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('静态 message 经 helper 装好补丁后能渲染、不报兼容警告，并被 clearMessages 清零', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const logged = vi.spyOn(console, 'error');
  await act(async () => {
    message.info(TEXT);
  });
  for (let tick = 0; tick < 50 && notices().length === 0; tick += 1)
    await act(() => new Promise<void>((done) => setTimeout(done, 10)));
  expect(notices().map((node) => node.textContent)).toEqual([TEXT]);
  const warnings = logged.mock.calls.map((args) => String(args[0]));
  expect(warnings.filter((text) => text.includes('[antd: compatible]'))).toEqual([]);

  await clearMessages();
  expect(notices()).toEqual([]);
});
