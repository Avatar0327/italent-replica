import type { DbHandle } from '@italent/db';
import { afterAll, beforeAll, expect } from 'vitest';
import { deferConfirmationRelations, needsConfirmationRelations } from './f648-fixture.js';
import { createTestDb, type TestDbOptions } from './test-db.js';

/**
 * 在当前测试文件里注册一个全新测试库：beforeAll 建库并迁移，afterAll 关闭（真 PG 时删库）。
 * 返回取值函数，须在测试体内调用：`const testDb = useTestDb(); ... testDb().db`。
 */
export function useTestDb(options: TestDbOptions & { confirmationRelations?: true } = {}): () => DbHandle {
  let handle: DbHandle | undefined;
  let checkConfirmationRelations: (() => Promise<void>) | undefined;
  // 不写死超时：沿用 vitest 的 hookTimeout，才能被 `--hookTimeout`、环境变量 TEST_HOOK_TIMEOUT_MS
  // 与文件内 `vi.setConfig({ hookTimeout })` 覆盖（F-592；默认值与优先级见根 vitest.config.ts）。
  beforeAll(async () => {
    handle = await createTestDb(options);
    if (
      handle.driver === 'pg' &&
      options.migrateBefore === undefined &&
      !options.confirmationRelations &&
      !needsConfirmationRelations(expect.getState().testPath)
    ) {
      checkConfirmationRelations = await deferConfirmationRelations(handle);
    }
  });
  afterAll(async () => {
    try {
      await checkConfirmationRelations?.();
    } finally {
      await handle?.close();
    }
  });
  return () => {
    if (!handle) throw new Error('测试库尚未初始化：useTestDb() 返回的函数只能在测试体内调用');
    return handle;
  };
}
