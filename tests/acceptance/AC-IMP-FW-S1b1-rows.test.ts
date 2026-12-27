import { randomUUID } from 'node:crypto';
import { eq, exitImportBatches, importRowResults, importSheetChunks, sql, withTenant, type Tx } from '@italent/db';
import { EXIT_IMPORT_HISTORY_PAGE_SIZE as size, PERSONNEL_OBJECT as profile } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';
import { tenantApi } from './support/tenant-api.js';
import { readXlsx, valueAt } from './support/xlsx-read.js';

const database = useTestDb();
const clock = () => new Date('2030-02-10T00:00:00Z');
const hidden = 'FIELD_HIDDEN';
const rollback = 'EMPLOYEE_GROUP_ROLLED_BACK';
const issue = (column: string | null, reason = 'INVALID_FORMAT') => ({ column, reason });
const first = 'A';
const second = 'B';
type Fact = Partial<typeof importRowResults.$inferInsert> & { rowNo: number };
type Item = Pick<typeof importRowResults.$inferSelect, 'rowNo' | 'sheet' | 'status' | 'errors'> & {
  causeReason: string | null;
};

async function world(facts: Fact[], options: { noColumns?: boolean; prechecked?: boolean } = {}) {
  const { db } = database();
  const { ctx, id } = await batchWorld(db, 'assignment');
  const { tenantId, userId, kinds } = ctx;
  const rights = new Set(['name']);
  const reads: string[] = [];
  let admitted: Tx | undefined;
  const authorities = new ImportAuthorities();
  authorities.register('transfer', async () => ({
    keyDomainAll: true,
    scopePredicate: async () => true,
    writeKeys: new Set<string>(),
  }));
  const handler = fakeKind('assignment', {
    object: () => 'transfer',
    readObjects: ['transfer'],
    authorize: async ({ tx }) => {
      admitted = tx;
      return true;
    },
    referencesVisible: async () => true,
    fileColumns: (sheet) => [
      { letter: 'A', title: '标记', object: null, field: null },
      { letter: 'B', title: '合成列', object: profile, field: sheet === first ? 'name' : 'email' },
      { letter: 'C', title: '邮箱', object: profile, field: 'email' },
      { letter: 'D', title: '无定义', object: 'Unmapped', field: 'detail' },
    ],
  });
  if (options.noColumns) delete handler.fileColumns;
  kinds.register(handler);
  const authorize: Authorizer = () => true;
  registerScopeProvider(authorize, {
    authorize: async () => true,
    scope: async () => EMPTY_SCOPE,
    fields: async (tenant, user, object, tx) => {
      expect(tx).toBeDefined();
      expect(tx).toBe(admitted);
      expect([tenant, user]).toEqual([tenantId, userId]);
      reads.push(object);
      return object === profile ? new Set(rights) : new Set<string>();
    },
  });
  const run = <T>(action: (tx: Tx) => Promise<T>) => withTenant(db, tenantId, action);
  const seed = { tenantId, batchId: id };
  const records = facts.map((fact) => ({ ...seed, sheet: first, status: 'failed', ...fact }));
  await run(async (tx) => {
    const manifest = [];
    for (const sheet of new Set(records.map((r) => r.sheet))) {
      const rows = records.filter((r) => r.sheet === sheet).map(({ rowNo }) => ({ rowNo, values: { B: '合成' } }));
      manifest.push({ sheet, chunks: 1, rows: rows.length });
      await tx.insert(importSheetChunks).values({ ...seed, sheet, rows, rowCount: rows.length, chunkNo: 1 });
    }
    await tx
      .update(exitImportBatches)
      .set({
        total: facts.length,
        status: options.prechecked ? 'prechecked' : 'completed',
        precheckExpiresAt: new Date(clock().getTime() + 60000),
        sheetManifest: manifest,
      })
      .where(eq(exitImportBatches.id, id));
    await tx.insert(importRowResults).values(records);
  });
  const { request } = tenantApi(db, { clock, authorize, imports: { kinds, authorities } });
  const path = '/api/tenant/imports/batches/' + id + '/';
  const viewer = { user: userId, tenant: tenantId };
  async function rows(query = '') {
    const response = await request('GET', path + 'rows' + query, viewer);
    expect(response.status).toBe(200);
    return (await response.json()) as { items: Item[]; counts: Record<string, number> };
  }
  const decide = (rowNo: number) =>
    request('PUT', path + 'decisions', {
      ...viewer,
      body: { revision: 1, decisions: [{ sheet: first, rowNo, decision: 'skip' }] },
    });
  const file = () => request('GET', path + 'error-file', viewer);
  return { rows, decide, file, rights, reads, run, id, tenantId };
}

it('AC-IMP-FW S1b-1 V1 同批次按提交人当前字段权逐条裁剪，保留列号与错误顺序', async () => {
  const errors = [issue('A', 'REQUIRED'), issue('B'), issue('C', 'REF_DISABLED')];
  const x = await world([{ rowNo: 2, errors }]);
  const denied = await x.rows();
  x.rights.add('email');
  expect((await x.rows()).items[0]!.errors).toEqual(errors);
  expect(denied.items[0]!.errors).toEqual([issue('A', 'REQUIRED'), issue('B'), issue('C', hidden)]);
});

it('AC-IMP-FW S1b-1 V2 DEC-1537 无列号或缺列号隐藏字段相关码，保留整行原因', async () => {
  const reasons = ['INVALID_FORMAT', 'REF_DISABLED', 'REF_NOT_FOUND', 'FIELD_WRITE_FORBIDDEN', 'IGNORED_ON_OVERWRITE'];
  const plain = ['SUBMITTER_FORBIDDEN', 'SYSTEM_ERROR'];
  const errors = [...reasons, ...plain].flatMap((reason) => [issue(null, reason), { reason }]);
  const x = await world([{ rowNo: 2 }]);
  await x.run((tx) =>
    tx.execute(sql`UPDATE import_row_results SET errors=${JSON.stringify(errors)}::jsonb
    WHERE tenant_id=${x.tenantId} AND batch_id=${x.id}`),
  );
  expect((await x.rows()).items[0]!.errors).toEqual(
    [...reasons.map(() => hidden), ...plain].flatMap((reason) => [issue(null, reason), { reason }]),
  );
});

it('AC-IMP-FW S1b-1 V3 跨页回滚按原因行首错列判，响应字段集合不变', async () => {
  const x = await world([
    { rowNo: 2, unitKey: '组', errors: [issue('C'), issue('B')] },
    ...Array.from({ length: size - 1 }, (_, i) => ({ rowNo: i + 3, status: 'succeeded' })),
    { rowNo: size + 2, unitKey: '组', causeRowNo: 2, errors: [issue(null, rollback)] },
  ]);
  const expected = {
    sheet: first,
    rowNo: size + 2,
    status: 'failed',
    errors: [issue(null, rollback)],
    conflictKind: null,
    targetId: null,
    causeReason: hidden,
  };
  const page = await x.rows('?page=2');
  x.rights.add('email');
  expect((await x.rows('?page=2')).items).toEqual([{ ...expected, causeReason: 'INVALID_FORMAT' }]);
  expect(page.items).toEqual([expected]);
});

it.each([
  ['缺 fileColumns', 'B', true],
  ['列未登记', 'E', false],
  ['对象无字段权定义', 'D', false],
] as const)('AC-IMP-FW S1b-1 V4 %s 时带列号的原因一律隐藏', async (_label, column, noColumns) => {
  const x = await world([{ rowNo: 2, errors: [issue(column, 'SYSTEM_ERROR')] }], { noColumns });
  expect((await x.rows()).items[0]!.errors).toEqual([issue(column, hidden)]);
});

it('AC-IMP-FW S1b-1 V5 撤权后再次读同一行立即隐藏', async () => {
  const x = await world([{ rowNo: 2, errors: [issue('B')] }]);
  expect((await x.rows()).items[0]!.errors).toEqual([issue('B')]);
  x.rights.delete('name');
  expect((await x.rows()).items[0]!.errors).toEqual([issue('B', hidden)]);
});

it('AC-IMP-FW S1b-1 V6 权限变化不改变筛选、计数和有硬错误的冲突行不可勾选的规则', async () => {
  const conflict = { status: 'pending', conflictKind: 'ASSIGNMENT_EXISTS' };
  const x = await world(
    [
      { rowNo: 2, ...conflict, targetId: randomUUID(), errors: [issue('B')] },
      { rowNo: 3, ...conflict, targetId: randomUUID() },
      { rowNo: 4, unitKey: '组', errors: [issue('B')] },
      { rowNo: 5, unitKey: '组', causeRowNo: 4, errors: [issue(null, rollback)] },
      { rowNo: 6, status: 'skipped' },
      { rowNo: 7, status: 'overwritten' },
    ],
    { prechecked: true },
  );
  const summary = async (query: string) => {
    const { items, ...rest } = await x.rows(query);
    return { ...rest, rows: items.map((r) => [r.rowNo, r.errors.length]) };
  };
  const all = async () => [
    await summary(''),
    await summary('?status=failed'),
    await summary('?status=pending&conflictKind=ASSIGNMENT_EXISTS'),
  ];
  const before = await all();
  expect(before).toMatchObject([
    {
      total: 6,
      counts: { pending: 2, failed: 1, rolledBack: 1, skipped: 1, overwritten: 1 },
      conflictCount: 2,
      skippedCount: 1,
      overwrittenCount: 1,
    },
    {
      total: 2,
      counts: { failed: 1, rolledBack: 1 },
      rows: [
        [4, 1],
        [5, 1],
      ],
    },
    {
      total: 2,
      conflictCount: 2,
      rows: [
        [2, 1],
        [3, 0],
      ],
    },
  ]);
  x.rights.clear();
  expect(await all()).toEqual(before);
  x.reads.length = 0;
  const rejected = await x.decide(2);
  expect(rejected.status).toBe(400);
  expect(await rejected.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  expect((await x.decide(3)).status).toBe(200);
  expect(x.reads).toEqual([]);
});

it('AC-IMP-FW S1b-1 V7 同批次 /rows 与实际错误文件逐原因一致，含回滚归因', async () => {
  const x = await world([
    {
      rowNo: 2,
      unitKey: '组',
      errors: [issue('C'), issue('B'), issue(null, 'REF_DISABLED'), issue(null, 'SYSTEM_ERROR')],
    },
    { rowNo: 3, unitKey: '组', causeRowNo: 2, errors: [issue(null, rollback)] },
  ]);
  for (const allowed of [false, true]) {
    if (allowed) x.rights.add('email');
    const { items } = await x.rows();
    const response = await x.file();
    expect(response.status).toBe(200);
    const book = readXlsx(Buffer.from(await response.arrayBuffer()));
    for (const [index, row] of items.entries()) {
      const reasons = row.errors.map(({ reason }) => reason);
      if (row.causeReason) reasons.push(row.causeReason);
      expect(valueAt(book, 'B' + (index + 2))).toBe(String(row.rowNo));
      expect(valueAt(book, 'A' + (index + 2))).toBe((index ? '回滚：' : '失败：') + reasons.join('；'));
    }
  }
});

it('AC-IMP-FW S1b-1 V8 两张表同列号按各自登记裁剪，同一事务内每个对象只读一次字段权', async () => {
  const x = await world(
    [first, second].flatMap((sheet) => [2, 3].map((rowNo) => ({ sheet, rowNo, errors: [issue('B')] }))),
  );
  const { items } = await x.rows();
  expect(items.map((r) => [r.sheet, r.errors])).toEqual([
    [first, [issue('B')]],
    [first, [issue('B')]],
    [second, [issue('B', hidden)]],
    [second, [issue('B', hidden)]],
  ]);
  expect(x.reads.filter((object) => object === profile)).toHaveLength(1);
});
