import { createApp } from '@italent/api';
import { type DbHandle, sql } from '@italent/db';
import { createTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';

async function probe(app: ReturnType<typeof createApp>, path: string, status: 200 | 503) {
  const response = await app.request(path);
  expect(response.status, path).toBe(status);
  expect(await response.json()).toEqual(
    status === 200 ? { status: 'ok' } : { error: { code: 'SERVICE_UNAVAILABLE', message: '服务未就绪' } },
  );
  const head = await app.request(path, { method: 'HEAD' });
  expect(head.status).toBe(status);
  expect(await head.text()).toBe('');
}

it('AC-DEP-jia5a-1 未配置数据库时匿名存活，未就绪', async () => {
  const app = createApp();
  await probe(app, '/healthz', 200);
  await probe(app, '/readyz', 503);
});

describe('AC-DEP-jia5a-1 匿名健康探针', () => {
  let handle: DbHandle;
  beforeAll(async () => {
    handle = await createTestDb({ migrateBefore: '_b01_s1a2_eligibility' });
  });

  it('同一进程从旧库升级到就绪，台账内容漂移后停止接流，断库仍存活', async () => {
    const { db } = handle;
    try {
      const app = createApp({ db });
      await probe(app, '/healthz', 200);
      await probe(app, '/readyz', 503);
      await handle.migrate();
      await probe(app, '/readyz', 200);
      const first = sql`id = (SELECT min(id) FROM drizzle.__drizzle_migrations)`;
      await db.execute(sql`UPDATE drizzle.__drizzle_migrations SET created_at = created_at + 1 WHERE ${first}`);
      await probe(app, '/readyz', 503);
      await db.execute(sql`UPDATE drizzle.__drizzle_migrations SET created_at = created_at - 1 WHERE ${first}`);
      await probe(app, '/readyz', 200);
      await db.execute(sql`UPDATE drizzle.__drizzle_migrations SET hash = 'fixture' WHERE ${first}`);
      await probe(app, '/readyz', 503);
    } finally {
      await handle.close();
    }
    const disconnected = createApp({ db });
    await probe(disconnected, '/healthz', 200);
    await probe(disconnected, '/readyz', 503);
  });
});
