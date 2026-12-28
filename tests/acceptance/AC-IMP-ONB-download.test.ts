import { createHash } from 'node:crypto';
import { and, eq, exitImportBatches, importRowResults, importSheetChunks, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { zipFiles } from '../../apps/api/src/modules/qualification/chart-files.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';
import { tenantApi } from './support/tenant-api.js';
import { readXlsx } from './support/xlsx-read.js';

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
  // 锁定 0466d1fd3 的条目名称、顺序和 XML 全文，按当前 zlib 重打包核对下载字节。
  const hashes: Record<string, string> = {};
  for (const op of ['error-file', 'receipt-file', 'source-file']) {
    const response = await request('GET', '/api/tenant/imports/batches/' + id + '/' + op, {
      tenant: tenantId,
      user: userId,
    });
    expect(response.status).toBe(200);
    const bytes = Buffer.from(await response.arrayBuffer());
    const entries = [...readXlsx(bytes).entries];
    hashes[op] = createHash('sha256').update(JSON.stringify(entries)).digest('hex');
    expect(bytes).toEqual(zipFiles(entries.map(([name, xml]) => ({ name, data: Buffer.from(xml) }))));
  }
  expect(hashes).toEqual({
    'error-file': '72bc4a722c6c6e29ce936eb05b9b584392ada601730689c3c78c8d5401ea7db8',
    'receipt-file': '37036b3121744c3584116049db1655f5f26da1ffc2cda12af618eb53ef4bf295',
    'source-file': 'd6b204c4c8cd0d7596ad434ebc2bdd2c135c7672610c3b43fc57e547051d6c7d',
  });
});
