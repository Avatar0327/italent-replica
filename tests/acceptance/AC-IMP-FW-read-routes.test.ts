import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { exitImportBatches, grantMembership, importRowResults, sql, withTenant } from '@italent/db';
import { EXIT_IMPORT_HISTORY_PAGE_SIZE as size } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import type { ImportKindHandler } from '../../apps/api/src/modules/employment/import-kind.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { purgeExpiredImports } from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { resolveDataScope } from '../../apps/api/src/modules/permission/scope-resolver.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';
import { importWorld, TODAY } from './AC-DM-30-support.js';
import {
  EMPLOYEE_OBJECT_CODE,
  importOperator,
  PROFILE_OBJECT_CODE,
  RECORD_OBJECT_CODE,
} from './support/exit-import-operator.js';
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
async function world(assignment: Partial<ImportKindHandler> = {}) {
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
        fileColumns: () => [
          { letter: 'B', title: '合成标记乙', object: null, field: null },
          { letter: 'C', title: '合成标记丙', object: null, field: null },
        ],
        authorize: async () => access.allowed,
        canReadTenantResults: async () => access.full,
        readObjects: ['employee', 'profile', 'education', 'hire'],
        object: () => 'employee',
        referencesVisible: async (_row, _column, read) => {
          await read('organization');
          return true;
        },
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
  kinds.register(fakeKind('assignment', assignment));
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
  return { db, id, peer, other, tenantId, userId, get, batch, access, hidden, kinds, authorities };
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
    await denied(await x.get(path + '?page=0', x.peer));
    await denied(await x.get(path + '?page=0', x.userId, x.other));
    if (id === tenantBatch) await denied(await x.get(path + '?page=0'));
    else {
      const invalid = await x.get(path + '?page=0');
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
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
  const restricted = await ok(await x.get(filter + '&kind=tenant'));
  expect(() => check(restricted)).toThrow();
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
  const otherPage = await ok(await x.get(filtered + '&page=2'));
  expect(() => check(otherPage.items)).toThrow();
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
  const history = () => api.request('GET', base, { user: op.userId, tenant: x.tenantId });
  expect(await ok(await history())).toMatchObject({ total: 1, items: [{ id: batchId }] });
  await op.revokeScope(PROFILE_OBJECT_CODE);
  expect(await ok(await history())).toMatchObject({ total: 0, items: [], hasNext: false });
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

it('P2-3 §6.5 任职已覆盖和可勾选行在撤回写权前后均不输出版本与指纹', async () => {
  const x = await world({
    readObjects: ['transfer'],
    object: () => 'transfer',
    conflict: async () => ({ key: '合成键', summary: {}, overwriteFields: ['level'] }),
  });
  let write = true;
  x.authorities.register('transfer', async () => ({
    keyDomainAll: false,
    writeKeys: new Set<string>(),
    scopePredicate: async (target) => 'id' in target && (target.access === 'read' || write),
  }));
  const batchId = await x.batch('assignment');
  const row = {
    tenantId: x.tenantId,
    batchId,
    sheet: '任职',
    conflictKind: 'ASSIGNMENT_EXISTS',
    targetRevision: 9,
    targetFingerprint: '合成指纹',
  };
  await withTenant(x.db, x.tenantId, (tx) =>
    tx.insert(importRowResults).values([
      { ...row, rowNo: 1, targetId: randomUUID(), status: 'overwritten' },
      { ...row, rowNo: 2, targetId: randomUUID() },
    ]),
  );
  for (write of [true, false]) {
    const { items } = await ok(await x.get('/' + batchId + '/rows'));
    expect(items).toMatchObject([
      { status: 'overwritten' },
      write ? { key: '合成键', decision: null } : { status: 'failed', errors: [{ reason: 'RESULT_SCOPE_CHANGED' }] },
    ]);
    for (const item of items) {
      expect.soft(item).not.toHaveProperty('targetRevision');
      expect.soft(item).not.toHaveProperty('targetFingerprint');
    }
  }
});

it.each(['transfer', 'transfer_request', 'job_namespace'] as const)(
  'P2-4 DEC-1485 缺 %s 授权时整类批次均不可见，其他类型仍按完整页返回',
  async (absent) => {
    const x = await world({
      readObjects: ['employee', absent],
      object: () => (absent === 'transfer' ? 'transfer' : 'employee'),
    });
    const populated = await x.batch('assignment', x.tenantId, 101);
    const empty = await x.batch('assignment', x.tenantId, 100);
    await withTenant(x.db, x.tenantId, (tx) =>
      tx.insert(importRowResults).values({
        tenantId: x.tenantId,
        batchId: populated,
        sheet: '任职',
        rowNo: 1,
        targetId: randomUUID(),
        status: 'succeeded',
      }),
    );
    const visible: string[] = [];
    for (let i = 0; i < size; i++) visible.unshift(await x.batch('onboard', x.tenantId, i));
    const query = '?status=succeeded';
    const page = await ok(await x.get(query));
    expect.soft(page).toMatchObject({
      total: size,
      hasNext: false,
      items: visible.map((id) => ({ id, kind: 'onboard' })),
    });
    expect.soft(await ok(await x.get(query + '&page=2'))).toMatchObject({ total: size, items: [] });
    await denied(await x.get('/' + randomUUID() + '/rows'));
    for (const id of [populated, empty]) {
      await denied(await x.get('/' + id + '/rows'));
      await denied(await x.get('/' + id + '/rows?page=0'));
    }
    x.authorities.register(absent, async () => ({
      keyDomainAll: false,
      writeKeys: new Set<string>(),
      scopePredicate: async () => true,
    }));
    expect(await ok(await x.get(query))).toMatchObject({ total: size + 2, hasNext: true });
    expect(await ok(await x.get('/' + empty + '/rows'))).toMatchObject({ total: 0 });
    expect(await ok(await x.get('/' + populated + '/rows'))).toMatchObject({ total: 1 });
  },
);

it('P2-4 DEC-1485 未声明、空声明和行对象授权未登记均不能读取空批次', async () => {
  const x = await world({ object: () => 'transfer' });
  const batchId = await x.batch('assignment');
  const handler = x.kinds.get('assignment');
  for (const objects of [undefined, [], ['transfer']] as const) {
    if (objects) handler.readObjects = objects;
    const list = await ok(await x.get('?kind=assignment'));
    expect.soft(list).toMatchObject({ total: 0, items: [], hasNext: false });
    for (const query of ['', '?page=0']) await denied(await x.get('/' + batchId + '/rows' + query));
  }
});

it('P2-5 S-13 先验可达性，非法页码只对可达者报错，保留处理器与已登记判据的异常', async () => {
  const x = await world({
    readObjects: ['employee', 'profile', 'education', 'hire'],
    object: () => 'employee',
    conflict: async () => {
      throw new AppError('CONFLICT', '摘要冲突');
    },
  });
  for (const id of ['bad', randomUUID()]) await denied(await x.get('/' + id + '/rows?page=0'));
  const batchId = await x.batch('assignment');
  const path = '/' + batchId + '/rows';
  const row = {
    tenantId: x.tenantId,
    batchId,
    sheet: '人员',
    rowNo: 1,
    conflictKind: 'PERSON_EXISTS',
    targetId: randomUUID(),
  };
  await withTenant(x.db, x.tenantId, (tx) => tx.insert(importRowResults).values(row));
  const handler = x.kinds.get('assignment');
  const mapping = handler.object;
  delete handler.object;
  await denied(await x.get(path + '?page=0'));
  handler.object = mapping!;
  const invalid = await x.get(path + '?page=0');
  expect.soft(invalid.status).toBe(400);
  const conflict = await x.get(path);
  expect.soft(conflict.status).toBe(409);
  expect.soft(await conflict.json()).toMatchObject({ error: { code: 'CONFLICT', message: '摘要冲突' } });
  x.authorities.register('organization', async () => {
    throw new AppError('CONFLICT', '判据冲突');
  });
  handler.readObjects = ['organization', 'employee', 'profile', 'education', 'hire'];
  handler.object = () => 'organization';
  const failure = await x.get(path);
  expect.soft(failure.status).toBe(409);
  expect.soft(await failure.json()).toMatchObject({ error: { code: 'CONFLICT', message: '判据冲突' } });
  handler.authorize = async () => {
    throw new AppError('SERVICE_UNAVAILABLE', '暂不可用');
  };
  expect((await x.get('')).status).toBe(503);
});

it('P2-6 一键终态不算执行中，不扩充筛选值', async () => {
  const x = await world();
  x.access.full = true;
  const stopped = await x.batch('tenant', x.tenantId, 2);
  const expired = await x.batch('tenant', x.tenantId, 1);
  await withTenant(x.db, x.tenantId, async (tx) => {
    await tx.execute(sql`UPDATE exit_import_batches SET status='stopped' WHERE id=${stopped}`);
    await tx.execute(sql`UPDATE exit_import_batches SET status='expired' WHERE id=${expired}`);
  });
  const query = '?kind=tenant';
  expect.soft(await ok(await x.get(query))).toMatchObject({
    total: 2,
    items: [
      { id: stopped, status: 'stopped', errorCount: 0 },
      { id: expired, status: 'expired', errorCount: 0 },
    ],
  });
  expect.soft(await ok(await x.get(query + '&status=running'))).toMatchObject({ total: 0, items: [] });
  for (const status of ['stopped', 'expired']) expect((await x.get(query + '&status=' + status)).status).toBe(400);
});

it('P2-6 F-02 三行全成功、一行多错、部分成功和运行中的计数逐批与离职历史相同', async () => {
  const { db } = database();
  const x = await importWorld(db, 'fwcounts');
  const { code } = await x.dept('合成部门');
  const op = await importOperator(x);
  const submit = async (rows: ReturnType<typeof x.row>[]) => {
    const response = await op.submit(rows);
    expect(response.status).toBe(202);
    await x.settle();
    return ((await response.json()) as { batchId: string }).batchId;
  };
  const clean = await submit([1, 2, 3].map((n) => x.row(n, code)));
  const multi = await submit([x.row(1, code, { name: null, email: null })]);
  const mixed = await submit([x.row(1, code, { email: 'fresh@example.com' }), x.row(2, 'absent')]);
  const running = randomUUID();
  await withTenant(db, x.tenantId, (tx) =>
    tx.insert(exitImportBatches).values({
      tenantId: x.tenantId,
      id: running,
      submittedBy: op.userId,
      commandId: running,
      fileName: '合成.xlsx',
      status: 'running',
      total: 4,
    }),
  );
  const api = tenantApi(db, { authorize: undefined, clock });
  const get = (suffix: string) => api.request('GET', base + suffix, { user: op.userId, tenant: x.tenantId });
  const counts = async (response: Response) => {
    expect(response.status).toBe(200);
    type Item = { id: string; total: number; errorCount: number | null; hasErrorFile: boolean };
    const { items } = (await response.json()) as { items: Item[] };
    return Object.fromEntries(
      items.map(({ id, total, errorCount, hasErrorFile }) => [id, { total, errorCount, hasErrorFile }]),
    );
  };
  const old = await counts(await op.get('/exits/import/batches'));
  expect(old).toEqual({
    [clean]: { total: 3, errorCount: 0, hasErrorFile: false },
    [multi]: { total: 1, errorCount: 2, hasErrorFile: true },
    [mixed]: { total: 2, errorCount: 1, hasErrorFile: true },
    [running]: { total: 4, errorCount: null, hasErrorFile: false },
  });
  expect.soft(await counts(await get('?kind=exit'))).toEqual(old);
  await denied(await get('/' + clean + '/rows'));
  for (const id of [multi, mixed]) expect(await ok(await get('/' + id + '/rows'))).toMatchObject({ total: 1 });
  expect(await ok(await get('?kind=exit'))).toMatchObject({ total: 4 });
  await op.revokeScope(EMPLOYEE_OBJECT_CODE);
  expect(await ok(await get('?kind=exit'))).toMatchObject({ total: 0, items: [], hasNext: false });
  await denied(await get('/' + multi + '/rows?page=0'));
});

it('P2-7 DEC-1479② 部门编码内的控制字符与错误文件 A 列同步剔除', async () => {
  const { db } = database();
  const x = await importWorld(db, 'fwclean');
  const op = await importOperator(x);
  const response = await op.submit([x.row(1, 'absent\u0001dept')]);
  expect(response.status).toBe(202);
  const { batchId } = (await response.json()) as { batchId: string };
  await x.settle();
  const file = await op.get('/exits/import/batches/' + batchId + '/error-file');
  expect(file.status).toBe(200);
  const reason = valueAt(readXlsx(Buffer.from(await file.arrayBuffer())), 'A2');
  expect(reason).toContain('absentdept');
  const api = tenantApi(db, { authorize: undefined, clock });
  const result = await ok(
    await api.request('GET', base + '/' + batchId + '/rows', { user: op.userId, tenant: x.tenantId }),
  );
  expect(result.items).toEqual([{ rowNo: 2, reason }]);
});

it('P2-7 DEC-1479② 同批离职原因逐行等于 XML 1.0 解析的错误文件 A 列', async () => {
  const { db } = database();
  const x = await importWorld(db, 'fwxml');
  const op = await importOperator(x);
  const escaped = '转义<&>"\'&lt;&#13;]]>';
  const longest = '长'.repeat(2000);
  const codes = [
    '甲\r乙',
    '丙\r\n丁',
    '戊\r\u0001\n己',
    '  \t庚 \t 辛\t  ',
    escaped,
    '壬\ufffe\uffff癸\ufdd0\u{1fffe}',
    longest,
    '子\n丑',
  ];
  const expected = ['甲\n乙', '丙\n丁', '戊\n己', '庚 \t 辛', escaped, '壬癸\ufdd0\u{1fffe}', longest, '子\n丑'];
  const submit = await op.submit(codes.map((code, i) => x.row(i + 1, code)));
  expect(submit.status).toBe(202);
  const { batchId } = (await submit.json()) as { batchId: string };
  await x.settle();
  const stored = await x.q<{ code: string }>(sql`SELECT department_code AS code FROM exit_import_rows
    WHERE tenant_id=${x.tenantId} AND batch_id=${batchId} ORDER BY row_no`);
  expect(stored.map(({ code }) => code)).toEqual(codes.map((code) => code.trim()));
  const file = await op.get('/exits/import/batches/' + batchId + '/error-file');
  expect(file.status).toBe(200);
  const book = readXlsx(Buffer.from(await file.arrayBuffer()));
  const api = tenantApi(db, { authorize: undefined, clock });
  const result = await ok(
    await api.request('GET', base + '/' + batchId + '/rows', { user: op.userId, tenant: x.tenantId }),
  );
  expect(result.total).toBe(codes.length);
  expect(result.items).toHaveLength(codes.length);
  expected.forEach((value, i) => {
    const rowNo = i + 2;
    const reason = valueAt(book, 'A' + rowNo);
    expect(reason).toContain('【' + value + '】');
    expect.soft(result.items[i], 'A' + rowNo).toEqual({ rowNo, reason });
  });
});

it('AC-IMP-FW V18 离职提交人负责 201 个启用组织，范围超限时单批同形拒绝且列表排除', async () => {
  const { db } = database();
  const x = await importWorld(db, 'fw-scope-limit');
  const { tenantId } = x;
  const op = await importOperator(x);
  const { userId } = op;
  const submitted = await op.submit([x.row(1, 'missing-dept')]);
  expect(submitted.status).toBe(202);
  const { batchId } = (await submitted.json()) as { batchId: string };
  await x.settle();
  const api = tenantApi(db, { authorize: undefined, clock });
  const get = (path = '') => api.request('GET', base + path, { user: userId, tenant: tenantId });
  expect((await get('/' + batchId + '/rows')).status).toBe(200);
  expect(await ok(await get())).toMatchObject({ total: 1, items: [{ id: batchId }] });

  const person = await x.session.employee('合成负责人');
  await op.revokeScope(EMPLOYEE_OBJECT_CODE);
  await x.q(sql`INSERT INTO permission_user_person_links(tenant_id, user_id, employee_id)
    VALUES (${tenantId}, ${userId}, ${person.id})`);
  await x.q(sql`WITH orgs AS (
      INSERT INTO org_objects(id, tenant_id)
      SELECT gen_random_uuid(), ${tenantId} FROM generate_series(1, 201) RETURNING id)
    INSERT INTO org_versions(id, tenant_id, org_id, version_no, start_date, enabled, code, name, full_name,
      person_in_charge_id)
    SELECT gen_random_uuid(), ${tenantId}, id, 1, ${TODAY}::date, true, 'FW_' || id, '合成组织', '合成组织',
      ${person.id} FROM orgs`);
  await x.q(sql`WITH policy AS (
      INSERT INTO permission_scope_policies(tenant_id, app_code, object_code, target_kind, target_code)
      VALUES (${tenantId}, 'TenantBase', ${EMPLOYEE_OBJECT_CODE}, 'entity', ${EMPLOYEE_OBJECT_CODE}) RETURNING id)
    INSERT INTO permission_scope_policy_rules(tenant_id, policy_id, dimension, role_code)
    SELECT ${tenantId}, id, 'organization', 'head' FROM policy`);

  // 确认实际走到范围根节点上限，防止因提前失去按钮权限而误绿。
  await expect(
    withTenant(db, tenantId, (tx) =>
      resolveDataScope(tx, { tenantId, userId, appCode: 'TenantBase', objectCode: EMPLOYEE_OBJECT_CODE, asOf: TODAY }),
    ),
  ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE', status: 413 });
  for (const suffix of ['/overwrites', '/rows']) {
    const unknown = await get('/' + randomUUID() + suffix);
    const response = await get('/' + batchId + suffix);
    expect(unknown.status).toBe(404);
    expect.soft(response.status, suffix).toBe(404);
    expect.soft(await response.text(), suffix).toBe(await unknown.text());
  }
  expect(await ok(await get())).toMatchObject({ total: 0, items: [], hasNext: false });
});
