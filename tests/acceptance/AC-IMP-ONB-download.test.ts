import { createHash } from 'node:crypto';
import { and, eq, exitImportBatches, importRowResults, importSheetChunks, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();

it('AC-IMP-ONB DEC-1553 V3 不传文本列参数，三个 HTTP 下载文件保持基线字节', async () => {
  const { db } = database();
  const { ctx, id } = await batchWorld(db, 'assignment');
  const { kinds, tenantId, userId } = ctx;
  const authorities = new ImportAuthorities();
  authorities.register('transfer', async () => ({
    keyDomainAll: true,
    scopePredicate: async () => true,
    writeKeys: new Set<string>(),
  }));
  kinds.register(
    fakeKind('assignment', {
      object: () => 'transfer',
      readObjects: ['transfer'],
      fileColumns: () => [{ letter: 'A', title: '标记', object: null, field: null }],
    }),
  );
  const sheet = '合成';
  const seed = { tenantId, batchId: id, sheet };
  await withTenant(db, tenantId, async (tx) => {
    await tx.insert(importSheetChunks).values({
      ...seed,
      chunkNo: 1,
      rowCount: 1,
      rows: [{ rowNo: 2, values: { A: '0001' } }],
    });
    await tx
      .update(exitImportBatches)
      .set({
        status: 'completed',
        total: 1,
        sheetManifest: [{ sheet, rows: 1, chunks: 1 }],
      })
      .where(and(eq(exitImportBatches.tenantId, tenantId), eq(exitImportBatches.id, id)));
    await tx.insert(importRowResults).values({
      ...seed,
      rowNo: 2,
      status: 'failed',
      errors: [{ column: 'A', reason: 'INVALID_FORMAT' }],
    });
  });
  const { request } = tenantApi(db, {
    authorize: () => true,
    clock: () => new Date('2030-02-10T00:00:00Z'),
    imports: { kinds, authorities },
  });
  const hashes: string[] = [];
  for (const op of ['error-file', 'receipt-file', 'source-file']) {
    const response = await request('GET', '/api/tenant/imports/batches/' + id + '/' + op, {
      tenant: tenantId,
      user: userId,
    });
    expect(response.status).toBe(200);
    hashes.push(
      createHash('sha256')
        .update(Buffer.from(await response.arrayBuffer()))
        .digest('hex'),
    );
  }
  expect(hashes).toMatchInlineSnapshot(`
    [
      "a014c7f4bbe62916e7ad18160f954fd3d37ad91b32be3d6bc7bc887ace7fa24f",
      "6e1a05c0ebac6fecaa18b82489e7aad7986c6969d263c8ec702e1f2650d5b97d",
      "27a363e3dbad3e344a264b9d90e74c937ba70ed7ec05f02950ecec2cf8b95555",
    ]
  `);
});
