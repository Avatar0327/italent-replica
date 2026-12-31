import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import * as audit from '../../apps/api/src/audit/record.js';
import { classifyOnboardRows } from '../../apps/api/src/modules/employment/onboard-verdict.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import {
  FILE,
  many,
  objects,
  precheckWorld,
  refusal,
  row,
  scopeError,
  trace,
  type PrecheckWorld,
} from './AC-IMP-ONB-precheck-support.js';

const database = useTestDb();
afterEach(() => vi.restoreAllMocks());

/** 两个租户用同一份载荷，差别只在键有没有被占用。 */
const payload = [row(2, { C: 'TAKEN', B: 'taken-source' }), row(3)];
let vacant: PrecheckWorld;
let taken: PrecheckWorld;
let person: string;
beforeAll(async () => {
  const db = database().db;
  vacant = await precheckWorld(db);
  taken = await precheckWorld(db);
  for (const x of [vacant, taken]) await x.department('合成部门', 'ORG');
  person = await taken.employee('TAKEN', undefined, 'u2@example.com');
  await taken.map({ 'taken-source': person });
});

async function refused(x: PrecheckWorld, rows: unknown) {
  const start = await x.counts();
  const error = await refusal(() => x.precheck(rows));
  expect(await x.counts()).toEqual(start);
  return error;
}

it('AC-IMP-ONB 4b2 C1 S-16 键空闲、被范围外人员占用、另有教育和入职业务占用，四个对象各缺一次都同形拒绝', async () => {
  const each = async (x: PrecheckWorld) => {
    const errors = [];
    for (const missing of objects) {
      await x.allExcept(missing);
      errors.push(await refused(x, payload));
    }
    return errors;
  };
  const expected = objects.map(() => scopeError);
  const free = await each(vacant);
  const occupied = await each(taken);
  await taken.hire(person, await taken.department(), 'u2@example.com');
  await taken.education(person);
  const busy = await each(taken);
  expect(free).toStrictEqual(expected);
  expect(JSON.stringify(occupied)).toBe(JSON.stringify(free));
  expect(JSON.stringify(busy)).toBe(JSON.stringify(free));
});

it.each(objects)('AC-IMP-ONB 4b2 C2 S-29 只缺 %s 的整租户范围就拒绝，不建批次', async (missing) => {
  await vacant.allExcept(missing);
  expect(await refused(vacant, payload)).toStrictEqual(scopeError);
});

it('AC-IMP-ONB 4b2 C2 S-29 四个对象都看全部才建批次', async () => {
  await vacant.allExcept();
  const start = await vacant.counts();
  const { batchId, ...result } = await vacant.precheck(payload);
  expect(result).toEqual({ total: 2, errorRowCount: 0, conflictCount: 0, createCount: 2 });
  expect((await vacant.facts(batchId)).batch).toMatchObject({ kind: 'onboard', status: 'prechecked', total: 2 });
  const { batches, chunks, results, audits } = start;
  expect(await vacant.counts()).toEqual({
    batches: batches + 1,
    chunks: chunks + 1,
    results: results + 2,
    audits: audits + 1,
  });
});

const business = /\b(?:personnel_\w+|employment_(?!custom_field_objects\b)\w+|users|tenant_member_accounts)\b/;
const imports = /\b(?:\w+_import_mappings|exit_import_\w+|import_\w+|org_versions|job_\w+|admin_regions)\b/;
const bodies: [string, unknown][] = [
  ['正常', payload],
  ['0 行', []],
  ['超 1000 行', many(1001)],
  ['不是数组', { rows: 1 }],
  ['单元格不是文本', [{ rowNo: 2, values: { B: 1 } }]],
  ['未知列', [row(2, { ZZ: 'x' })]],
  ['行号重复', [row(2), row(2)]],
  ['键重复', [row(2), row(3, { B: 'src2', C: 'C2', E: 'u2@example.com' })]],
  ['单元格格式错', [row(2, { D: '\0', E: 'bad', G: 'bad' })]],
];

it.each(bodies)('AC-IMP-ONB 4b2 C3 入口不通过时不读业务表，%s 也是同一个 403', async (_name, rows) => {
  await taken.allExcept('hire');
  const errors: unknown[] = [];
  const statements = await trace(database().db, async () => errors.push(await refusal(() => taken.precheck(rows))));
  expect(errors).toStrictEqual([scopeError]);
  const text = statements.join('\n');
  expect(text).toContain('permission_identity_scopes');
  expect(text).not.toMatch(business);
  expect(text).not.toMatch(imports);
  expect(text).not.toMatch(/\b(?:insert|update|delete|merge|truncate)\b/);
});

it('AC-IMP-ONB 4b2 C3 入口通过后才报文件错误，同一份记录能看到业务表', async () => {
  await taken.allExcept();
  const statements = await trace(database().db, () => taken.precheck(payload));
  const at = (pattern: RegExp) => statements.findIndex((s) => pattern.test(s));
  const entry = statements.findLastIndex((s) => s.includes('permission_identity_scopes') && !business.test(s));
  expect(entry).toBeGreaterThanOrEqual(0);
  expect(at(business)).toBeGreaterThan(0);
  expect(at(imports)).toBeGreaterThan(0);
  for (const rows of [[], many(1001), [row(2), row(2)]])
    expect(await refused(taken, rows)).toMatchObject({ code: 'VALIDATION_FAILED' });
});

it('AC-IMP-ONB 4b2 C11 审计只记行数和文件名，写不进审计就什么都不留', async () => {
  await taken.allExcept();
  const rows = [...payload, row(4, { N: '11010519491231002X', O: '13800000000' }), row(5, { F: 'NOPE' })];
  const { batchId } = await taken.precheck(rows, 'command-4b2');
  const { audits } = await taken.facts(batchId);
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({
    action: 'import.batch.precheck',
    objectType: 'import-batch',
    commandId: 'command-4b2',
    actorUserId: taken.ctx.userId,
    occurredAt: taken.time.now,
    before: null,
  });
  const after = { total: 4, errorRowCount: 1, conflictCount: 1, createCount: 2, fileName: FILE };
  expect(audits[0]!.after).toEqual(after);
  const text = JSON.stringify(audits);
  for (const { values } of rows)
    for (const letter of ['B', 'C', 'D', 'E', 'N', 'O']) {
      if (values[letter]) expect(text).not.toContain(values[letter]);
    }

  const start = await taken.counts();
  const fail = vi.spyOn(audit, 'recordAudit').mockRejectedValueOnce(new Error('测试审计故障'));
  await expect(taken.precheck(rows)).rejects.toThrow('测试审计故障');
  expect(fail).toHaveBeenCalledTimes(1);
  expect(await taken.counts()).toEqual(start);
});

it('AC-IMP-ONB 4b2 C12 别的租户占用同样的键不影响判定，业务角色只读写得到本租户的行', async () => {
  await vacant.allExcept();
  await taken.allExcept();
  const mine = await vacant.precheck(payload);
  expect(mine).toMatchObject({ conflictCount: 0, createCount: 2 });
  expect(await taken.precheck(payload)).toMatchObject({ conflictCount: 1, createCount: 1 });
  const seen = (x: PrecheckWorld) =>
    withTenant(database().db, x.ctx.tenantId, async (tx) => {
      const role = rowsOf<{ role: string }>(await tx.execute(sql`SELECT current_user AS role`))[0]!.role;
      const [found] = rowsOf<{ batches: number; chunks: number; results: number }>(
        await tx.execute(sql`SELECT
          (SELECT count(*)::int FROM exit_import_batches WHERE id=${mine.batchId}) AS batches,
          (SELECT count(*)::int FROM import_sheet_chunks WHERE batch_id=${mine.batchId}) AS chunks,
          (SELECT count(*)::int FROM import_row_results WHERE batch_id=${mine.batchId}) AS results`),
      );
      return { role, ...found! };
    });
  expect(await seen(vacant)).toEqual({ role: 'app_user', batches: 1, chunks: 1, results: 2 });
  expect(await seen(taken)).toEqual({ role: 'app_user', batches: 0, chunks: 0, results: 0 });
  // 范围内判定用的是本租户的人员，两边不会指到对方。
  const targets = await taken.run((tx) => classifyOnboardRows(tx, taken.ctx, payload));
  expect(targets.map((t) => t.targetId)).toEqual([person, null]);
});
