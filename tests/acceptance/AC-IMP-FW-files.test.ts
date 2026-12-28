import { createHash, randomUUID } from 'node:crypto';
import {
  auditEvents,
  grantMembership,
  importAuditLinks,
  importRowResults,
  importSheetChunks,
  sql,
  withTenant,
  type Tx,
} from '@italent/db';
import { diffAuditFields, PERSONNEL_OBJECT as profile } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { AppError } from '../../apps/api/src/errors.js';
import { StatSheet, statWorkbook } from '../../apps/api/src/modules/analytics/stat-xlsx.js';
import { purgeExpiredImports } from '../../apps/api/src/modules/employment/exit-import-worker.js';
import { ImportAuthorities } from '../../apps/api/src/modules/employment/import-authority.js';
import { ImportKindRegistry, type ImportKind } from '../../apps/api/src/modules/employment/import-kind.js';
import { REASON_DISCLOSURE } from '../../apps/api/src/modules/employment/import-reasons.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { zipFiles } from '../../apps/api/src/modules/qualification/chart-files.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { readXlsx, rowValues, valueAt } from './support/xlsx-read.js';

const database = useTestDb();
const clock = () => new Date('2025-04-15T12:00:00Z');
const files = ['error-file', 'receipt-file', 'source-file'] as const;
type FileOp = (typeof files)[number];
const hidden = '字段已隐藏';
const reasonText = (reason: string) => (reason === 'FIELD_HIDDEN' ? hidden : '原因-' + reason);
const columns = [
  { letter: 'A', title: '标记', object: null, field: null },
  { letter: 'B', title: '姓名', object: profile, field: 'name' },
  { letter: 'C', title: '邮箱', object: profile, field: 'email' },
  { letter: 'D', title: '未知对象', object: 'Unmapped', field: 'detail' },
];
const missing = JSON.stringify({ error: { code: 'NOT_FOUND', message: '导入批次不存在' } });

async function world(kind: ImportKind = 'onboard', names = ['Z人员', 'A任职']) {
  const { db } = database();
  const { ctx, id, peer, other } = await batchWorld(db, kind);
  const { tenantId, userId, kinds } = ctx;
  await grantMembership(db, { tenantId: other, userId, expectedRevision: 0 }, cmd());
  const [sheet, second] = names as [string, string];
  const rights = { full: true, allow: true, admin: true, email: true, code: true, exception: false };
  const blocked = new Set<string>();
  const hooks: { admit?: (tx: Tx) => Promise<void> } = {};
  const authorities = new ImportAuthorities();
  for (const key of ['profile', 'transfer_request'] as const)
    authorities.register(key, async (_tx, _ctx, purpose) => ({
      keyDomainAll: rights.full || (purpose !== 'view' && rights.exception),
      writeKeys: new Set<string>(),
      scopePredicate: async (target) => 'id' in target && !blocked.has(target.id),
    }));
  const main = randomUUID();
  const lost = randomUUID();
  const last = randomUUID();
  const handler = fakeKind(kind, {
    readObjects: ['profile', 'transfer_request'],
    object: () => 'profile',
    authorize: async ({ tx }) => {
      await hooks.admit?.(tx);
      return rights.allow;
    },
    canReadTenantResults: async (tx, reader) => (await authorities.get('profile')(tx, reader, 'view')).keyDomainAll,
    fileColumns: () => columns,
    reasonText,
    overwriteObject: (type) => (type === profile ? 'profile' : undefined),
    targetCode: async (_tx, _reader, type, target) => {
      if (!rights.code || (type !== 'profile' && type !== profile)) return null;
      if (target === main) return '目标甲';
      return target === lost ? '目标乙' : '目标丙';
    },
    async purge(tx, tenant, ids) {
      for (const batch of ids)
        await tx.execute(sql`UPDATE import_sheet_chunks SET rows=NULL WHERE tenant_id=${tenant} AND batch_id=${batch}`);
    },
  });
  if (kind !== 'exit') kinds.register(handler);
  const authorize: Authorizer = ({ action, userId: actor }) =>
    action === 'admin.audit_log'
      ? actor === peer
      : action !== 'admin.other_settings' || (actor === userId && rights.admin);
  registerScopeProvider(authorize, {
    authorize: async (request) => authorize(request),
    scope: async () => ({ ...EMPTY_SCOPE, all: true, hasDataPermission: true }),
    fields: async (_tenant, _user, object) => {
      if (object !== profile) return new Set<string>();
      return new Set(rights.email ? ['name', 'email'] : ['name']);
    },
  });
  function api(registry = kinds, auth = authorize, objects = authorities, method = 'GET') {
    const { request } = tenantApi(db, { authorize: auth, clock, imports: { kinds: registry, authorities: objects } });
    return (file: FileOp, batch: string = id, user = userId, tenant = tenantId) =>
      request(method, '/api/tenant/imports/batches/' + batch + '/' + file, { tenant, user });
  }
  const get = api();
  const seed = { tenantId, batchId: id, sheet };
  const failed = { status: 'failed', errors: [{ column: 'C', reason: 'INVALID_EMAIL' }] };
  const raw = (rowNo: number, label: string, email = '') => ({
    rowNo,
    values: { A: label, B: '合成' + label, C: email, D: '无定义值', E: '漏登记值' },
  });
  const firstRows = [
    raw(3, '成功'),
    raw(6, '失败', 'private@example.com'),
    raw(9, '跳过'),
    raw(10, '覆盖'),
    raw(12, '回滚'),
    raw(13, '移出'),
  ];
  const manifest = [
    { sheet, chunks: 2, rows: 6 },
    { sheet: second, chunks: 1, rows: 1 },
  ];
  const where = sql`tenant_id=${tenantId} AND batch_id=${id}`;
  async function update(set: ReturnType<typeof sql>) {
    await withTenant(db, tenantId, (tx) =>
      tx.execute(sql`UPDATE exit_import_batches SET ${set} WHERE tenant_id=${tenantId} AND id=${id}`),
    );
  }
  await update(
    sql`status='completed', total=7, file_name='导入.v1.xls', sheet_manifest=${JSON.stringify(manifest)}::jsonb`,
  );
  await withTenant(db, tenantId, async (tx) => {
    await tx.insert(importSheetChunks).values([
      { ...seed, chunkNo: 2, rowCount: 3, rows: firstRows.slice(3) },
      { ...seed, chunkNo: 1, rowCount: 3, rows: firstRows.slice(0, 3) },
      { ...seed, sheet: second, chunkNo: 1, rowCount: 1, rows: [raw(3, '次页')] },
    ]);
    await tx.insert(importRowResults).values([
      { ...seed, rowNo: 3, status: 'succeeded', targetId: main },
      { ...seed, rowNo: 6, ...failed, unitKey: '组1' },
      { ...seed, rowNo: 9, status: 'skipped' },
      { ...seed, rowNo: 10, status: 'overwritten', targetId: main },
      {
        ...seed,
        rowNo: 12,
        status: 'failed',
        unitKey: '组1',
        causeRowNo: 6,
        errors: [{ column: null, reason: 'EMPLOYEE_GROUP_ROLLED_BACK' }],
      },
      { ...seed, rowNo: 13, ...failed, targetId: lost },
      { ...seed, sheet: second, rowNo: 3, ...failed, targetId: last },
    ]);
    const before = { name: '前名', email: 'before@example.com' };
    const after = { name: '后名', email: 'after@example.com' };
    const auditEventId = randomUUID();
    await tx.insert(auditEvents).values({
      id: auditEventId,
      tenantId,
      actorUserId: userId,
      objectType: profile,
      objectId: main,
      scopeEmployeeId: main,
      action: 'profile.update',
      occurredAt: clock(),
      before,
      after,
      changes: diffAuditFields(before, after),
    });
    await tx.insert(importAuditLinks).values({
      ...seed,
      rowNo: 10,
      seq: 0,
      targetType: profile,
      targetId: main,
      auditEventId,
    });
  });
  async function logs() {
    return withTenant(db, tenantId, async (tx) =>
      rowsOf<{ summary: string; n: number }>(
        await tx.execute(sql`
        SELECT summary, success_count AS n FROM audit_operation_logs WHERE tenant_id=${tenantId}
        AND object_id=${id} AND actor_user_id=${userId} AND behavior='export' AND object_type='import'`),
      ),
    );
  }
  async function editRows(set: ReturnType<typeof sql>) {
    await withTenant(db, tenantId, (tx) => tx.execute(sql`UPDATE import_row_results SET ${set} AND ${where}`));
  }
  return {
    get,
    head: api(kinds, authorize, authorities, 'HEAD'),
    api,
    id,
    userId,
    tenantId,
    peer,
    other,
    update,
    rights,
    blocked,
    hooks,
    lost,
    last,
    logs,
    handler,
    kinds,
    editRows,
    db,
    where,
  };
}

async function denied(request: Promise<Response>) {
  const res = await request;
  expect(res.status).toBe(404);
  expect(await res.text()).toBe(missing);
  for (const name of ['Content-Disposition', 'Location', 'Link']) expect(res.headers.get(name)).toBeNull();
  const headers: string[][] = [];
  res.headers.forEach((value, name) => headers.push([name, value]));
  expect(JSON.stringify(headers)).not.toMatch(/xlsx|filename/i);
  return headers.filter(([name]) => name !== 'x-trace-id');
}

async function download(request: Promise<Response>) {
  const res = await request;
  expect(res.status).toBe(200);
  expect(res.headers.get('Cache-Control')).toBe('no-store');
  expect(res.headers.get('Content-Type')).toContain('spreadsheetml.sheet');
  const name = decodeURIComponent(res.headers.get('Content-Disposition')!.split("UTF-8''")[1]!);
  const book = readXlsx(Buffer.from(await res.arrayBuffer()));
  const xml = [...book.entries.values()].join('\n');
  return { ...book, xml, name };
}

it('AC-IMP-FW V1 两页三份文件按清单、原行号和投影结果写出，行号也是文本', async () => {
  const x = await world();
  const [error, receipt, source] = [
    await download(x.get('error-file')),
    await download(x.get('receipt-file')),
    await download(x.get('source-file')),
  ] as const;
  for (const file of [error, receipt, source]) {
    expect(file.sheetNames).toEqual(['Z人员', 'A任职']);
    expect(file.entries.get('xl/worksheets/sheet2.xml')).toContain('合成次页');
    expect(file.xml).not.toContain('<v>');
  }
  expect(error.name).toBe('导入错误文件.xlsx');
  expect(receipt.name).toBe('导入回执文件.xlsx');
  expect(source.name).toBe('导入.v1.xlsx');
  expect(rowValues(error, 1, ['A', 'B', 'C'])).toEqual(['结果与失败原因', '原文件行号', '标记']);
  expect(rowValues(error, 2, ['A', 'B', 'C'])).toEqual(['失败：原因-INVALID_EMAIL', '6', '失败']);
  expect(valueAt(error, 'A3')).toContain('原因-EMPLOYEE_GROUP_ROLLED_BACK');
  expect(valueAt(error, 'A3')).toContain('原因-INVALID_EMAIL');
  expect(valueAt(error, 'B4')).toBe('13');
  expect(valueAt(error, 'B5')).toBeUndefined();
  expect(rowValues(receipt, 1, [...'ABCDEF'])).toEqual([
    '结果',
    '失败原因',
    '原文件行号',
    '目标编码',
    '覆盖字段名清单',
    '标记',
  ]);
  expect([2, 3, 4, 5, 6, 7].map((n) => valueAt(receipt, 'A' + n))).toEqual([
    '成功',
    '失败',
    '跳过',
    '覆盖',
    '回滚',
    '失败',
  ]);
  expect(rowValues(receipt, 3, [...'BCF'])).toEqual(['原因-INVALID_EMAIL', '6', '失败']);
  expect(valueAt(receipt, 'B6')).toContain('原因-INVALID_EMAIL');
  expect([1, 2, 3, 6, 9, 10, 12, 13].map((n) => valueAt(source, 'A' + n))).toEqual([
    '标记',
    undefined,
    '成功',
    '失败',
    '跳过',
    '覆盖',
    '回滚',
    '移出',
  ]);
  expect(source.entries.get('xl/worksheets/sheet2.xml')).toContain('r="A3"');
  expect(source.xml).not.toContain('原因-');
});

it('AC-IMP-FW V2 F-04 只有失败页签，单页统计工作簿与基线逐字节一致', async () => {
  const x = await world();
  await x.editRows(sql`errors='[]', status='succeeded' WHERE sheet='A任职'`);
  const file = await download(x.get('error-file'));
  expect(file.sheetNames).toEqual(['Z人员']);
  expect(file.xml).not.toContain('次页');
  expect(valueAt(file, 'B3')).toBe('12');
  const sheet = new StatSheet();
  sheet.set('A1', '=文本');
  sheet.set('B3', 12);
  const bytes = statWorkbook(sheet);
  // 锁定 9b704394 的条目次序和所有 XML 字节，再以本机 deflate 重组，避免绑定某个 zlib 版本。
  const entries = [...readXlsx(bytes).entries];
  expect(createHash('sha256').update(JSON.stringify(entries)).digest('hex')).toBe(
    '41a40c9c00c9ba4e502580a959691bf24348c9e4e613e45d142dd0459edb5f89',
  );
  expect(bytes).toEqual(zipFiles(entries.map(([name, xml]) => ({ name, data: Buffer.from(xml) }))));
});

it('AC-IMP-FW V3 D-05 撤权后有值、空值、无定义和漏登记列逐格同文，错误及回滚归因一起隐藏', async () => {
  const x = await world();
  for (const op of files) expect((await download(x.get(op))).xml).toContain('private@example.com');
  x.rights.email = false;
  for (const [op, letter, rows] of [
    ['error-file', 'E', [2, 3, 4]],
    ['receipt-file', 'H', [2, 3, 4, 5, 6, 7]],
    ['source-file', 'C', [3, 6, 9, 10, 12, 13]],
  ] as const) {
    const book = await download(x.get(op));
    expect(book.xml).not.toMatch(/private@example|无定义值|漏登记值|INVALID_EMAIL/);
    expect(valueAt(book, letter + '1')).toBe('邮箱');
    const tail = String.fromCharCode(letter.charCodeAt(0) + 2);
    expect(book.cells.has(tail + '1')).toBe(false);
    for (const n of rows)
      expect(
        rowValues(
          book,
          n,
          [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].slice(letter.charCodeAt(0) - 65, letter.charCodeAt(0) - 62),
        ),
      ).toEqual([hidden, hidden, undefined]);
    if (op !== 'source-file') expect(valueAt(book, op === 'error-file' ? 'A2' : 'B3')).toContain(hidden);
    const noFields = await download(x.api(x.kinds, () => true)(op));
    expect(noFields.xml).not.toContain('合成失败');
    expect(noFields.xml).toContain(hidden);
  }
});

it('AC-IMP-FW V4 出口⑤ 移出范围的目标不下发、不计数，整页消失', async () => {
  const x = await world();
  x.blocked.add(x.lost);
  x.blocked.add(x.last);
  for (const op of files) {
    const file = await download(x.get(op));
    expect(file.sheetNames).toEqual(['Z人员']);
    expect(file.xml).not.toMatch(/次页|移出|目标乙|目标丙/);
  }
  expect((await x.logs()).map((r) => r.n).sort()).toEqual([2, 5, 5]);
});

it('AC-IMP-FW V5 表 3 授权收窄后只显示投影原因，组回滚用同一个投影码', async () => {
  const x = await world();
  x.rights.full = false;
  x.blocked.add(x.lost);
  await x.editRows(sql`gate_class='transfer', gate_source='transfer_request',
    errors='[{"column":null,"reason":"TRANSFER_IN_REVIEW"}]' WHERE row_no=6`);
  await x.editRows(sql`errors='[{"column":null,"reason":"PENDING_SAME_KEY"}]' WHERE row_no=13`);
  await x.editRows(sql`errors='[{"column":"A","reason":"REF_DISABLED"}]' WHERE sheet='A任职'`);
  for (const op of files) {
    const file = await download(x.get(op));
    expect(file.xml).not.toMatch(/TRANSFER_IN_REVIEW|PENDING_SAME_KEY|REF_DISABLED|目标乙/);
    if (op === 'source-file') continue;
    expect(file.xml.match(/原因-TRANSFER_SCOPE_REQUIRED/g)).toHaveLength(2);
    expect(file.xml).toContain('原因-RESULT_SCOPE_CHANGED');
    expect(file.xml).toContain('原因-REF_NOT_FOUND');
  }
});

it('AC-IMP-FW V6 S-11/S-13/T-01 不可达、无权、未登记、不可用一律同形 404', async () => {
  const x = await world();
  const exit = await world('exit');
  const noColumns = new ImportKindRegistry();
  const { fileColumns: _columns, ...rest } = x.handler;
  noColumns.register(rest);
  const expectedHeaders = await denied(x.get('error-file', randomUUID()));
  async function same404(request: Promise<Response>) {
    expect(await denied(request)).toEqual(expectedHeaders);
  }
  for (const op of files) {
    await same404(x.get(op, randomUUID()));
    await same404(x.get(op, 'bad'));
    await same404(x.get(op, x.id, x.userId, x.other));
    await same404(x.get(op, x.id, x.peer));
    await same404(x.api(new ImportKindRegistry())(op));
    await same404(x.api(noColumns)(op));
    await same404(x.api(x.kinds, undefined, new ImportAuthorities())(op));
    await same404(exit.get(op));
    x.rights.allow = false;
    await same404(x.get(op));
    x.rights.allow = true;
  }
  for (const status of ['uploading', 'prechecking', 'expired']) {
    await x.update(sql`status=${status}`);
    for (const op of files) await same404(x.get(op));
  }
  await x.update(sql`status='completed', expires_at=now()`);
  for (const op of files) await same404(x.get(op));
  await x.update(sql`expires_at=NULL, purged_at=now()`);
  for (const op of files) await same404(x.get(op));
  await x.update(sql`purged_at=NULL`);
  await x.editRows(sql`errors='[]',status='succeeded' WHERE true`);
  await same404(x.get('error-file'));
  await withTenant(x.db, x.tenantId, (tx) =>
    tx.execute(sql`UPDATE import_sheet_chunks SET rows=NULL WHERE ${x.where}`),
  );
  for (const op of files) await same404(x.get(op));
  expect(await x.logs()).toEqual([]);
});

it('AC-IMP-FW V7 S-12/D-11～13/S-31 一键审计员无下载豁免，执行例外不扩大读取', async () => {
  const x = await world('tenant');
  for (const op of files) {
    await denied(x.get(op, x.id, x.peer));
    await download(x.get(op));
    x.rights.admin = false;
    await denied(x.get(op));
    x.rights.admin = true;
    x.rights.full = false;
    await denied(x.get(op));
    x.rights.full = true;
  }
  x.rights.full = false;
  x.rights.exception = true;
  await x.update(sql`status='running'`);
  for (const op of files) await denied(x.get(op));
  await x.update(sql`status='completed'`);
  for (const op of files) await denied(x.get(op));
  x.rights.full = true;
  for (const op of files) await download(x.get(op));
});

it('AC-IMP-FW V8 目标编码与覆盖字段名按现权裁剪，无前后值', async () => {
  const x = await world();
  const full = await download(x.get('receipt-file'));
  expect(valueAt(full, 'D2')).toBe('目标甲');
  expect(valueAt(full, 'D5')).toBe('目标甲');
  expect(String(valueAt(full, 'E5')).split('、').sort()).toEqual(['email', 'name']);
  expect(full.xml).not.toMatch(/前名|后名|before@example|after@example/);
  x.rights.email = false;
  x.rights.code = false;
  const trimmed = await download(x.get('receipt-file'));
  expect(rowValues(trimmed, 5, ['D', 'E'])).toEqual(['', 'name']);
  expect(trimmed.xml).not.toMatch(/目标甲|前名|后名|before@example|after@example/);
});

it('AC-IMP-FW V9 成功下载才记一条 export，404、生成失败、压缩前超限均无日志', async () => {
  const x = await world();
  for (const [i, op] of files.entries()) {
    await download(x.get(op));
    const logs = await x.logs();
    expect(logs).toHaveLength(i + 1);
    const n = i === 0 ? 4 : 7;
    expect(logs).toContainEqual({ n, summary: '下载导入' + ['错误文件', '回执文件', '原文件'][i] + '（' + n + '行）' });
  }
  await denied(x.get('error-file', randomUUID()));
  const fail = vi.spyOn(StatSheet.prototype, 'xml').mockImplementationOnce(() => {
    throw new AppError('VALIDATION_FAILED', '合成故障');
  });
  try {
    expect((await x.get('source-file')).status).toBe(400);
  } finally {
    fail.mockRestore();
  }
  const wide = vi.spyOn(StatSheet.prototype, 'xml').mockReturnValueOnce('a'.repeat(8 * 1024 * 1024));
  try {
    const response = await x.get('receipt-file');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { details: { reason: 'EXPORT_FILE_LIMIT' } } });
  } finally {
    wide.mockRestore();
  }
  expect(await x.logs()).toHaveLength(3);
});

it('AC-IMP-FW V10 非法字、截断重名、XML 转义与公式样文本', async () => {
  const prefix = '[]:*?/\\&"<>' + '字'.repeat(35);
  const x = await world('onboard', [prefix + '甲', prefix + '乙']);
  await withTenant(x.db, x.tenantId, (tx) =>
    tx.execute(sql`UPDATE import_sheet_chunks SET rows=
    jsonb_set(rows,'{0,values,A}',to_jsonb(${'=1+2\u0001<&'}::text)) WHERE ${x.where} AND chunk_no=1`),
  );
  for (const op of files) {
    const file = await download(x.get(op));
    expect(new Set(file.sheetNames).size).toBe(2);
    for (const name of file.sheetNames) {
      expect(name.length).toBeLessThanOrEqual(31);
      expect(name.startsWith('&"<>')).toBe(true);
    }
    expect(file.xml).not.toContain('\u0001');
    expect(file.xml).not.toContain('<f>');
    expect(file.entries.get('xl/worksheets/sheet2.xml')).toContain('=1+2&lt;&amp;');
    if (op !== 'error-file')
      expect(file.cells.get(op === 'source-file' ? 'A3' : 'F2')).toEqual({ type: 's', value: '=1+2<&' });
  }
});

it('AC-IMP-FW V11 预检完到执行中仅原文件可下载，三种终态全部可下', async () => {
  const x = await world();
  for (const status of ['prechecked', 'queued', 'running', 'completed', 'failed', 'stopped']) {
    await x.update(sql`status=${status}`);
    await download(x.get('source-file'));
    for (const file of ['error-file', 'receipt-file'] as const) {
      if (['completed', 'failed', 'stopped'].includes(status)) await download(x.get(file));
      else await denied(x.get(file));
    }
  }
});

it.skipIf(!process.env.TEST_DATABASE_URL)(
  'AC-IMP-FW V12 PG16 双连接，授权中途清理，当前快照完整，下一次同形拒绝',
  async () => {
    for (const op of files) {
      const x = await world();
      const before = await download(x.get(op));
      let purged = 0;
      x.hooks.admit = async (tx) => {
        if (purged) return;
        const [settings] = rowsOf(
          await tx.execute(sql`SELECT current_setting('transaction_isolation') AS level,
        current_setting('transaction_read_only') AS readonly`),
        );
        expect(settings).toEqual({ level: 'repeatable read', readonly: 'off' });
        await x.update(sql`expires_at=now() - interval '1 second'`);
        purged = await purgeExpiredImports(x.db, x.tenantId, x.kinds);
      };
      const during = await download(x.get(op));
      expect(purged).toBe(1);
      expect(during.xml).toBe(before.xml);
      await denied(x.get(op));
    }
  },
);

for (const location of ['null', '缺失'] as const) {
  it('AC-IMP-FW R1 P2-1 DEC-1537 邮箱列号' + location + '时本行和回滚归因都隐藏', async () => {
    const x = await world();
    x.rights.email = false;
    const error = location === 'null' ? { column: null, reason: 'INVALID_EMAIL' } : { reason: 'INVALID_EMAIL' };
    await x.editRows(sql`errors=${JSON.stringify([error])}::jsonb WHERE row_no=6`);
    for (const op of ['error-file', 'receipt-file'] as const) {
      const book = await download(x.get(op));
      const errorFile = op === 'error-file';
      expect.soft(valueAt(book, errorFile ? 'A2' : 'B3')).toBe((errorFile ? '失败：' : '') + hidden);
      expect
        .soft(valueAt(book, errorFile ? 'A3' : 'B6'))
        .toBe((errorFile ? '回滚：' : '') + '原因-EMPLOYEE_GROUP_ROLLED_BACK；' + hidden);
      expect.soft(book.xml.includes('INVALID_EMAIL')).toBe(false);
    }
  });
}

it('AC-IMP-FW R1 P2-1 DEC-1537 无列号的文件、引用及三个指定原因隐藏，保留整行原因', async () => {
  const x = await world();
  x.handler.referencesVisible = async () => true;
  const reasons = [...REASON_DISCLOSURE]
    .filter(([, group]) => group === 'file' || group === 'reference')
    .map(([reason]) => reason);
  reasons.push('REF_NOT_FOUND', 'FIELD_WRITE_FORBIDDEN', 'IGNORED_ON_OVERWRITE');
  const errors = reasons.flatMap((reason) => [{ column: null, reason }, { reason }]);
  await x.editRows(sql`errors=${JSON.stringify(errors)}::jsonb WHERE row_no=6`);
  await x.editRows(sql`errors='[{"reason":"MANAGER_ROW_FAILED"}]' WHERE row_no=13`);
  for (const op of ['error-file', 'receipt-file'] as const) {
    const book = await download(x.get(op));
    const errorFile = op === 'error-file';
    expect(valueAt(book, errorFile ? 'A2' : 'B3')).toBe(
      (errorFile ? '失败：' : '') + errors.map(() => hidden).join('；'),
    );
    expect(valueAt(book, errorFile ? 'A4' : 'B7')).toContain('原因-MANAGER_ROW_FAILED');
  }
});

async function setTail(x: Awaited<ReturnType<typeof world>>, value?: string) {
  const patch = JSON.stringify({ E: value });
  await withTenant(x.db, x.tenantId, (tx) =>
    tx.execute(sql`UPDATE import_sheet_chunks SET rows=(
      SELECT jsonb_agg(jsonb_set(item,'{values}',((item->'values') - 'E') || ${patch}::jsonb) ORDER BY n)
      FROM jsonb_array_elements(rows) WITH ORDINALITY AS line(item,n)
    ) WHERE ${x.where}`),
  );
}

it('AC-IMP-FW R1 P2-2 DEC-1537 尾列缺失、空、有值的三份工作簿逐字节相同', async () => {
  const x = await world();
  const baseline = new Map<FileOp, Buffer>();
  for (const value of [undefined, '', '不可见尾格']) {
    await setTail(x, value);
    for (const op of files) {
      const res = await x.get(op);
      expect(res.status).toBe(200);
      const bytes = Buffer.from(await res.arrayBuffer());
      if (value === undefined) baseline.set(op, bytes);
      else expect.soft(bytes.equals(baseline.get(op)!), op).toBe(true);
    }
  }
});

it('AC-IMP-FW R1 P2-2 DEC-1537 登记到 F，未登记的中间 E 列有值、空、缺格一律填隐藏文案', async () => {
  const x = await world();
  x.handler.fileColumns = () => [...columns, { letter: 'F', title: '末列', object: null, field: null }];
  for (const value of ['合成中间格', '', undefined]) {
    await setTail(x, value);
    for (const [op, gap, end, line] of [
      ['error-file', 'G', 'H', 2],
      ['receipt-file', 'J', 'K', 3],
      ['source-file', 'E', 'F', 6],
    ] as const) {
      const file = await download(x.get(op));
      expect(valueAt(file, gap + '1')).toBe('E');
      expect(valueAt(file, end + '1')).toBe('末列');
      expect(valueAt(file, gap + line)).toBe(hidden);
      expect(file.xml).not.toContain('合成中间格');
    }
  }
});

it('AC-IMP-FW R1 P2-3 非法字符清理后避开 History 和重名', async () => {
  const x = await world('onboard', ['Hi/storY', 'HISTORY-2']);
  for (const op of files) {
    const book = await download(x.get(op));
    const names = book.sheetNames.map((name) => name.toUpperCase());
    expect(names).not.toContain('HISTORY');
    expect(new Set(names).size).toBe(2);
    for (const name of names) {
      expect(name.length).toBeGreaterThan(0);
      expect(name.length).toBeLessThanOrEqual(31);
      expect(name).not.toContain('/');
    }
  }
});

it('AC-IMP-FW R1 P2-4 原始 XFD 有值时各文件只写模板与辅助列', async () => {
  const x = await world();
  x.blocked.add(x.lost);
  await x.editRows(sql`target_id=${x.lost} WHERE row_no<>6`);
  await withTenant(x.db, x.tenantId, (tx) =>
    tx.execute(sql`UPDATE import_sheet_chunks SET rows=
    jsonb_set(rows,'{1,values,XFD}','"合成边界格"') WHERE ${x.where} AND sheet='Z人员' AND chunk_no=1`),
  );
  for (const [op, expected, line] of [
    ['error-file', 'ABCDEF', 2],
    ['receipt-file', 'ABCDEFGHI', 2],
    ['source-file', 'ABCD', 6],
  ] as const) {
    const file = await download(x.get(op));
    expect(file.sheetNames).toEqual(['Z人员']);
    expect.soft(file.cells.size, op).toBe(expected.length * 2);
    for (const letter of expected) {
      expect(file.cells.has(letter + '1')).toBe(true);
      expect(file.cells.has(letter + line)).toBe(true);
    }
    expect.soft(file.xml.includes('合成边界格')).toBe(false);
  }
});

it('AC-IMP-FW R1 P2-5 三个下载的 HEAD 无正文不记日志，同批 GET 各记一条', async () => {
  const x = await world();
  for (const op of files) {
    const before = (await x.logs()).length;
    const response = await x.head(op);
    expect(response.status).toBe(200);
    expect((await response.arrayBuffer()).byteLength).toBe(0);
    const afterHead = (await x.logs()).length;
    expect.soft(afterHead - before, op).toBe(0);
    await download(x.get(op));
    expect((await x.logs()).length - afterHead, op).toBe(1);
  }
});
