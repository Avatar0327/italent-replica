/**
 * F-592 夹具：只由 `src/hook-timeout.test.ts` 在子进程里跑（配置见 `vitest.hook-timeout.config.ts`），
 * 不在常规 include 之内。建库被替换成固定耗时的假实现，用来观察 useTestDb 的 beforeAll 实际用的钩子超时。
 */
import { expect, it, vi } from 'vitest';
import { useTestDb } from '../src/vitest.js';

vi.mock('../src/test-db.js', () => ({
  createTestDb: async () => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    return { close: async () => undefined };
  },
}));

const testDb = useTestDb();

it('建库钩子完成后用例才会执行', () => {
  expect(testDb()).toBeDefined();
});
