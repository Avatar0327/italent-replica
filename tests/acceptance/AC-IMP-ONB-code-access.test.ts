import { and, eq, exitImportBatches, importRowResults, importSheetChunks, withTenant } from '@italent/db';
import { onboardFileColumns, ONBOARD_SHEET as sheet } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { FIELD_HIDDEN_TEXT as hidden } from '../../apps/api/src/modules/employment/import-reasons.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';
import { tenantApi } from './support/tenant-api.js';
import { readXlsx, valueAt } from './support/xlsx-read.js';

const database = useTestDb();
const rows = [
  { rowNo: 2, values: { B: 'SRC-001', C: 'EMP-001' } },
  { rowNo: 3, values: { B: '', C: 'EMP-002' } },
];
const reasons = ['DUPLICATE_IN_FILE', 'REQUIRED'];

it.each([true, false])('AC-IMP-ONB DEC-1562 工号可见=%s，三个文件和行查询共用 B 列查看权', async (allowed) => {
  const { db } = database();
  const { ctx, id } = await batchWorld(db, 'onboard');
  const { kinds, tenantId, userId } = ctx;
  const authorities = new ImportAuthorities();
  authorities.register('employee', async () => ({
    keyDomainAll: true,
    scopePredicate: async () => true,
    writeKeys: new Set<string>(),
  }));
  kinds.register(
    fakeKind('onboard', {
      object: () => 'employee',
      readObjects: ['employee'],
      fileColumns: onboardFileColumns,
      reasonText: (reason) => (reason === 'FIELD_HIDDEN' ? hidden : reason),
    }),
  );
  const authorize: Authorizer = () => true;
  registerScopeProvider(authorize, {
    authorize: async () => true,
    scope: async () => EMPTY_SCOPE,
    fields: async (_tenant, _user, object) =>
      new Set(object === 'TenantBase.Employee' && allowed ? ['name', 'code'] : ['name']),
  });
  const seed = { tenantId, batchId: id, sheet };
  await withTenant(db, tenantId, async (tx) => {
    await tx.insert(importSheetChunks).values({ ...seed, chunkNo: 1, rowCount: 2, rows });
    await tx
      .update(exitImportBatches)
      .set({
        status: 'completed',
        total: 2,
        sheetManifest: [{ sheet, rows: 2, chunks: 1 }],
      })
      .where(and(eq(exitImportBatches.tenantId, tenantId), eq(exitImportBatches.id, id)));
    await tx.insert(importRowResults).values(
      rows.map(({ rowNo }, i) => ({
        ...seed,
        rowNo,
        status: 'failed' as const,
        errors: [{ column: 'B', reason: reasons[i]! }],
      })),
    );
  });
  const { request } = tenantApi(db, {
    authorize,
    clock: () => new Date('2030-02-10T00:00:00Z'),
    imports: { kinds, authorities },
  });
  const get = async (op: string) => {
    const response = await request('GET', '/api/tenant/imports/batches/' + id + '/' + op, {
      tenant: tenantId,
      user: userId,
    });
    expect(response.status).toBe(200);
    return response;
  };
  const result = (await (await get('rows')).json()) as { items: { rowNo: number; errors: unknown[] }[] };
  expect
    .soft(result.items.map((item) => [item.rowNo, item.errors]))
    .toEqual(rows.map(({ rowNo }, i) => [rowNo, [{ column: 'B', reason: allowed ? reasons[i] : 'FIELD_HIDDEN' }]]));
  for (const [op, b, c] of [
    ['error-file', 'D', 'E'],
    ['receipt-file', 'G', 'H'],
    ['source-file', 'B', 'C'],
  ] as const) {
    const book = readXlsx(Buffer.from(await (await get(op)).arrayBuffer()));
    expect(valueAt(book, b + '1')).toBe('*原系统人员编码');
    rows.forEach(({ rowNo, values }, i) => {
      expect.soft(valueAt(book, b + rowNo), op).toBe(allowed ? values.B : hidden);
      expect.soft(valueAt(book, c + rowNo), op).toBe(allowed ? values.C : hidden);
      const reason = allowed ? reasons[i] : hidden;
      if (op === 'error-file') expect.soft(valueAt(book, 'A' + rowNo)).toBe('失败：' + reason);
      if (op === 'receipt-file') expect.soft(valueAt(book, 'B' + rowNo)).toBe(reason);
    });
  }
});
