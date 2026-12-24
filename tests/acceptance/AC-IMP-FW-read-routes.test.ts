import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { exitImportBatches, grantMembership, importRowResults, sql, withTenant } from '@italent/db';
import { EXIT_IMPORT_HISTORY_PAGE_SIZE as size } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { purgeExpiredImports } from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';
import { importWorld, TODAY } from './AC-DM-30-support.js';
import { importOperator, PROFILE_OBJECT_CODE, RECORD_OBJECT_CODE } from './support/exit-import-operator.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { readXlsx, valueAt } from './support/xlsx-read.js';

const database = useTestDb();
const base = '/api/tenant/imports/batches';
const clock = () => new Date(TODAY + 'T01:00:00Z');
const missing = JSON.stringify({ error: { code: 'NOT_FOUND', message: '导入批次不存在' } });

async function denied(response: Response) {
  expect(response.status).toBe(404);
  expect(await response.text()).toBe(missing);
}
async function ok(response: Response) {
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as {
    total: number;
    items: { summary?: unknown; decision?: string; reason?: string }[];
  };
}
async function world() {
  const { db } = database();
  const { ctx, id, peer, other } = await batchWorld(db, 'onboard');
  const { tenantId, userId, kinds } = ctx;
  await grantMembership(db, { tenantId: other, userId, expectedRevision: 0 }, cmd());
  const hidden = new Set<string>();
  const access = { full: false, allowed: true, summary: true };
  const authorities = new ImportAuthorities();
  for (const object of ['employee', 'hire', 'profile', 'education'] as const)
    authorities.register(object, async () => ({
      keyDomainAll: true,
      writeKeys: new Set<string>(),
      scopePredicate: async (target) => 'id' in target && !hidden.has(target.id),
    }));
  for (const kind of ['tenant', 'onboard'] as const)
    kinds.register(
      fakeKind(kind, {
        authorize: async () => access.allowed,
        canReadTenantResults: async () => access.full,
        object: () => 'employee',
        targetCode: async () => 'P-1',
        conflict: async (_tx, reader, row) => ({
          key: row.sourceCode,
          summary: access.summary && reader.userId === userId ? { name: '合成甲' } : {},
          overwriteFields: ['name'],
        }),
        async purge(tx, tenant, ids) {
          for (const batch of ids)
            await tx.execute(
              sql`UPDATE import_sheet_chunks SET rows=NULL WHERE tenant_id=${tenant} AND batch_id=${batch}`,
            );
        },
      }),
    );
  kinds.register(fakeKind('assignment'));
  const api = tenantApi(db, {
    clock,
    imports: { kinds, authorities },
    authorize: ({ action }) => action !== 'admin.audit_log',
  });
  const get = (suffix = '', user = userId, tenant = tenantId) => api.request('GET', base + suffix, { user, tenant });
  async function batch(kind: string, tenant = tenantId, index = 0) {
    const batchId = randomUUID();
    await withTenant(db, tenant, (tx) =>
      tx.insert(exitImportBatches).values({
        tenantId: tenant,
        id: batchId,
        kind,
        submittedBy: userId,
        commandId: batchId,
        fileName: '合成.xlsx',
        createdAt: new Date(clock().getTime() + index * 1000),
        total: 12,
        status: 'completed',
        overwrittenCount: 7,
        skippedCount: 5,
        conflictCount: 9,
      }),
    );
    return batchId;
  }
  return { db, id, peer, other, tenantId, userId, get, batch, access, hidden, kinds };
}

it('S-11/S-13/T-01 非法、随机、跨租户、非本人、失权和缺登记同形，默认不登记', async () => {
  const x = await world();
  const tenantBatch = await x.batch('tenant');
  for (const id of [x.id, tenantBatch]) {
    const path = '/' + id + '/rows';
    await denied(await x.get('/' + randomUUID() + '/rows'));
    await denied(await x.get('/bad/rows'));
    await denied(await x.get(path, x.peer));
    await denied(await x.get(path, x.userId, x.other));
    await denied(await x.get(path + '?page=0'));
    await denied(await tenantApi(x.db).request('GET', base + path, { tenant: x.tenantId, user: x.userId }));
  }
  await denied(await x.get('/' + tenantBatch + '/rows'));
  x.access.full = true;
  expect(await ok(await x.get('/' + tenantBatch + '/rows'))).toMatchObject({ total: 0 });
  x.access.allowed = false;
  await denied(await x.get('/' + x.id + '/rows'));
  await denied(await x.get('/' + (await x.batch('assignment')) + '/rows'));
});

it('T-05 同一用户双租户、两类混排，先排除不可读一键再分页计数，支持日期状态和 kind', async () => {
  const x = await world();
  const tenantBatch = await x.batch('tenant', x.tenantId, 100);
  const others = [await x.batch('tenant', x.other), await x.batch('onboard', x.other)];
  const visible: string[] = [];
  for (let i = 0; i < size; i++) visible.unshift(await x.batch('onboard', x.tenantId, i));
  const filter = '?status=succeeded&from=' + TODAY + '&to=' + TODAY;
  const page = await ok(await x.get(filter));
  const check = (p: unknown) =>
    expect(p).toMatchObject({
      page: 1,
      total: size,
      hasNext: false,
      items: visible.map((id) => ({ id, kind: 'onboard', status: 'succeeded' })),
    });
  check(page);
  // 变异对照：按原始位置取满一页后才排除首项，将缺最后一条。
  const early = [tenantBatch, ...visible].slice(0, size).filter((id) => id !== tenantBatch);
  expect(() => check({ ...page, items: early.map((id) => ({ id, kind: 'onboard', status: 'succeeded' })) })).toThrow();
  expect(await ok(await x.get(filter + '&page=2'))).toMatchObject({ items: [], total: size });
  expect(await ok(await x.get('?kind=tenant'))).toMatchObject({ items: [], total: 0 });
  x.access.full = true;
  expect(await ok(await x.get(filter))).toMatchObject({ total: size + 1, hasNext: true });
  expect(await ok(await x.get('?kind=tenant'))).toMatchObject({ total: 1, items: [{ id: tenantBatch }] });
  for (const [i, kind] of ['tenant', 'onboard'].entries())
    expect(await ok(await x.get('?kind=' + kind, x.userId, x.other))).toMatchObject({
      total: 1,
      items: [{ id: others[i], kind }],
    });
  for (const query of ['?page=0', '?status=none', '?from=bad', '?kind=none'])
    expect((await x.get(query)).status).toBe(400);
});

it('D-06 冲突、状态、两个分页和列表只计可见行，摘要随权变更，引用未登记不披露', async () => {
  const x = await world();
  const batchId = await x.batch('onboard');
  const path = '/' + batchId + '/rows';
  const seed = { tenantId: x.tenantId, batchId, sheet: '人员' };
  const hidden = randomUUID();
  x.hidden.add(hidden);
  const pending = Array.from({ length: size + 2 }, (_, i) => ({
    ...seed,
    rowNo: i + 1,
    sourceCode: 'K' + i,
    targetId: i === 0 ? hidden : randomUUID(),
    conflictKind: 'PERSON_EXISTS',
    decision: i === 1 ? 'skip' : null,
  }));
  await withTenant(x.db, x.tenantId, (tx) =>
    tx.insert(importRowResults).values([
      ...pending,
      { ...seed, rowNo: 40, status: 'skipped' },
      { ...seed, rowNo: 41, status: 'overwritten', targetId: hidden },
      { ...seed, rowNo: 42, status: 'overwritten', targetId: randomUUID() },
      { ...seed, rowNo: 43, status: 'failed', errors: [{ column: 'B', reason: 'REF_DISABLED' }] },
      {
        ...seed,
        rowNo: 44,
        status: 'succeeded_with_warning',
        decision: 'overwrite',
        conflictKind: 'PERSON_EXISTS',
        targetId: randomUUID(),
        errors: [
          { column: 'B', reason: 'FIELD_HIDDEN' },
          { column: 'C', reason: 'IGNORED_ON_OVERWRITE' },
        ],
      },
    ]),
  );
  const summary = { total: size + 5, conflictCount: size + 1, skippedCount: 1, overwrittenCount: 2 };
  expect(await ok(await x.get('?status=succeeded'))).toMatchObject({ items: [{ ...summary, errorCount: 3 }] });
  expect(await ok(await x.get(path))).toMatchObject(summary);
  const filtered = path + '?status=pending&conflictKind=PERSON_EXISTS';
  const first = await ok(await x.get(filtered));
  const check = (items: unknown) =>
    expect(items).toMatchObject(pending.slice(1, size + 1).map(({ rowNo }) => ({ rowNo })));
  check(first.items);
  expect(() => check(pending.slice(0, size).filter((row) => row.targetId !== hidden))).toThrow();
  expect(first.items[0]).toMatchObject({
    key: 'K1',
    decision: 'skip',
    summary: { name: '合成甲' },
    overwriteFields: ['name'],
  });
  expect(first.items[1]!.decision).toBeNull();
  expect(await ok(await x.get(filtered + '&page=2'))).toMatchObject({ total: size + 1, items: [{ rowNo: size + 2 }] });
  expect(await ok(await x.get(path + '?conflictKind=ASSIGNMENT_EXISTS'))).toMatchObject({ total: 0, items: [] });
  expect(await ok(await x.get(path + '?status=failed'))).toMatchObject({
    items: [{ errors: [{ reason: 'REF_NOT_FOUND' }] }],
  });
  x.access.summary = false;
  expect((await ok(await x.get(filtered))).items[0]!.summary).toEqual({});
  x.hidden.add(pending[1]!.targetId);
  expect(await ok(await x.get(filtered))).toMatchObject({ total: size, hasNext: false });
});

it('DEC-1479② 逐列对照实际 xlsx，只有错误文件行序与 A 列，失去字段和范围同步收紧', async () => {
  const { db } = database();
  const x = await importWorld(db, 'fwread');
  const op = await importOperator(x);
  const { code } = await x.dept('合成部门');
  const response = await op.submit([x.row(1, code), x.row(2, 'missing-dept'), x.row(3, code, { name: null })]);
  expect(response.status).toBe(202);
  const { batchId } = (await response.json()) as { batchId: string };
  await x.settle();
  const api = tenantApi(db, { authorize: undefined, clock });
  const file = () => op.get('/exits/import/batches/' + batchId + '/error-file');
  const rows = (user = op.userId) => api.request('GET', base + '/' + batchId + '/rows', { user, tenant: x.tenantId });
  async function compare() {
    const download = await file();
    expect(download.status).toBe(200);
    const book = readXlsx(Buffer.from(await download.arrayBuffer()));
    expect(book.cells.has('A4')).toBe(false);
    const projected = await ok(await rows());
    expect(projected.total).toBe(2);
    expect(projected.items).toEqual([2, 3].map((rowNo) => ({ rowNo, reason: valueAt(book, 'A' + rowNo) })));
    for (const [cell, { value }] of book.cells)
      if (!cell.startsWith('A') && !cell.endsWith('1'))
        for (const item of projected.items) expect(Object.values(item)).not.toContain(value);
    return projected.items[0]!.reason;
  }
  expect(await compare()).toContain('missing-dept');
  await op.reconfigure({ noView: [[RECORD_OBJECT_CODE, 'departmentId']] });
  expect(await compare()).toContain('已隐藏');
  await denied(await rows(x.session.user.id));
  await op.revokeScope(PROFILE_OBJECT_CODE);
  expect((await file()).status).toBe(403);
  await denied(await rows());
});

it('T-08 过期清理只影响本租户的行、块与文件，通用行入口也拒绝过期文件', async () => {
  const x = await world();
  for (const tenant of [x.tenantId, x.other]) {
    const exit = await x.batch('exit', tenant);
    const onboard = await x.batch('onboard', tenant);
    await withTenant(x.db, tenant, async (tx) => {
      await tx.execute(sql`INSERT INTO exit_import_rows(tenant_id,batch_id,row_no,status,name,errors)
        VALUES(${tenant},${exit},7,'failed','合成','[{"column":"B","reason":"REQUIRED"}]')`);
      await tx.execute(sql`INSERT INTO import_sheet_chunks(tenant_id,batch_id,sheet,chunk_no,rows,row_count)
        VALUES(${tenant},${onboard},'人员',1,'[{}]',1)`);
      await tx.execute(sql`UPDATE exit_import_batches SET expires_at=now()-interval '1 day',error_count=1
        WHERE tenant_id=${tenant} AND status='completed'`);
    });
    await denied(await x.get('/' + exit + '/rows', x.userId, tenant));
  }
  expect(await purgeExpiredImports(x.db, x.tenantId, x.kinds)).toBe(2);
  for (const tenant of [x.tenantId, x.other]) {
    const purged = tenant === x.tenantId;
    await withTenant(x.db, tenant, async (tx) => {
      const result = await tx.execute(sql`SELECT r.name IS NULL AS cleaned,c.rows IS NULL AS cleared,
        b.purged_at IS NOT NULL AS purged FROM exit_import_rows r JOIN import_sheet_chunks c USING(tenant_id)
        JOIN exit_import_batches b ON b.id=r.batch_id AND b.tenant_id=r.tenant_id WHERE r.tenant_id=${tenant}`);
      expect(rowsOf(result)).toEqual([{ cleaned: purged, cleared: purged, purged }]);
    });
  }
});
