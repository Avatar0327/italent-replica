/**
 * BE-11e2-1b，R2-T08 §2.3 / §2.5 / §8.4 / §8.5、OA-R13、AC-OA-08：兼职明细的载荷、结束日默认与日期边界（DEC-1427）、
 * 500 上限、原兼职基线（统一 404）与基线冲突。直接调 part-time-items.ts，路由在 1d 才注册。
 */
import { randomUUID } from 'node:crypto';
import { withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { loadPartTime } from '../../apps/api/src/modules/employment/part-time/read.js';
import { bumpPartTimeRevision } from '../../apps/api/src/modules/employment/part-time/store.js';
import {
  newPartTimeItem,
  partTimeAdd,
  partTimeBaseline,
  partTimeBaselineIssues,
  partTimePatch,
  partTimePatchOf,
  type PartTimeBaseline,
} from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import { parseBody } from '../../apps/api/src/modules/permission/http.js';
import { insertPartTimeRecord, partTimeWorld } from './AC-PT-support.js';

const testDb = useTestDb();
const EFFECTIVE = '2026-11-01';
const adjustment = { id: randomUUID(), effectiveDate: EFFECTIVE };
const base: PartTimeBaseline = { revision: 3, startDate: '2026-09-01' };
const [employeeId, recordId, departmentId, departmentItemId, positionId, positionItemId] = Array.from(
  { length: 6 },
  () => randomUUID(),
);

/** 路由层同一入口：parseBody（zod 失败 → 400）再建行；返回行或 AppError 的状态码。 */
async function add(raw: Record<string, unknown>, rows: unknown[] = []) {
  try {
    const c = { req: { json: async () => raw } } as unknown as Parameters<typeof parseBody>[0];
    const input = await parseBody(c, partTimeAdd);
    const withBase = input.operation === 1 ? null : base;
    return newPartTimeItem(randomUUID(), adjustment, rows as never, input, withBase);
  } catch (error) {
    if (error instanceof AppError) return error.status;
    throw error;
  }
}
const end = (fields: Record<string, unknown> = {}) =>
  add({ operation: 2, employeeId, partTimeRecordId: recordId, ...fields });
const move = (fields: Record<string, unknown> = {}) =>
  add({ operation: 3, employeeId, partTimeRecordId: recordId, departmentId, ...fields });
const create = (fields: Record<string, unknown> = {}) => add({ operation: 1, employeeId, departmentId, ...fields });
const endDateOf = async (row: Promise<unknown>) => ((await row) as { endDate: string | null }).endDate;

it('AC-OA-08：结束 / 转移未给结束日 = 生效日 − 1；新增行缺省无结束日', async () => {
  expect(await endDateOf(end())).toBe('2026-10-31');
  expect(await endDateOf(move())).toBe('2026-10-31');
  expect(await endDateOf(create())).toBeNull();
  const row = (await end()) as { baseRecordRevision: number; operation: number; seq: number };
  expect([row.operation, row.baseRecordRevision, row.seq]).toEqual([2, 3, 1]);
});

it('AC-OA-08 §2.5 新增行无基线：调用方传入非空基线也不写 baseRecordRevision（库 CHECK baseline）', () => {
  const input = partTimeAdd.parse({ operation: 1, employeeId, departmentId });
  const row = newPartTimeItem(randomUUID(), adjustment, [], input, base);
  expect([row.operation, row.partTimeRecordId, row.baseRecordRevision]).toEqual([1, null, null]);
});

it('AC-OA-08 三种操作的载荷正反例：原兼职、部门二选一、职位至多一个、结束行只结束', async () => {
  expect(typeof (await create({ positionItemId }))).toBe('object');
  expect(typeof (await move({ departmentId: undefined, departmentItemId, positionId }))).toBe('object');
  const rejected = await Promise.all([
    create({ partTimeRecordId: recordId }),
    add({ operation: 2, employeeId }),
    add({ operation: 3, employeeId, departmentId }),
    create({ departmentId: undefined }),
    create({ departmentItemId }),
    move({ departmentId: undefined }),
    end({ departmentId }),
    end({ departmentItemId }),
    create({ positionId, positionItemId }),
    end({ positionId }),
    end({ positionItemId }),
    end({ createdRecordId: randomUUID() }),
    add({ operation: 4, employeeId, departmentId }),
    create({ extra: 1 }),
  ]);
  expect(rejected).toEqual(Array(rejected.length).fill(400));
});

it('AC-OA-08 DEC-1427 日期边界：结束 [开始日 − 1, 生效日 − 1]，转移固定生效日 − 1，新增不早于生效日', async () => {
  expect(await endDateOf(end({ endDate: '2026-08-31' }))).toBe('2026-08-31');
  expect(await endDateOf(end({ endDate: '2026-10-31' }))).toBe('2026-10-31');
  expect(await endDateOf(move({ endDate: '2026-10-31' }))).toBe('2026-10-31');
  expect(await endDateOf(create({ endDate: EFFECTIVE }))).toBe(EFFECTIVE);
  const rejected = await Promise.all([
    end({ endDate: '2026-08-30' }),
    end({ endDate: EFFECTIVE }),
    move({ endDate: '2026-10-30' }),
    move({ endDate: EFFECTIVE }),
    create({ endDate: '2026-10-31' }),
    end({ endDate: '2026-09-31' }),
  ]);
  expect(rejected).toEqual(Array(rejected.length).fill(400));
});

it('AC-OA-08 补丁：改引用整组替换并重判形状与日期；空补丁 400', async () => {
  const row = (await end()) as Parameters<typeof partTimePatchOf>[0];
  expect(partTimePatchOf(row, { endDate: '2026-09-30' }, EFFECTIVE, base).endDate).toBe('2026-09-30');
  expect(partTimePatchOf(row, { endDate: null }, EFFECTIVE, base).endDate).toBe('2026-10-31');
  const status = (patch: Parameters<typeof partTimePatchOf>[1]) => {
    try {
      return partTimePatchOf(row, patch, EFFECTIVE, base);
    } catch (error) {
      return (error as AppError).status;
    }
  };
  expect([status({ positionId }), status({ departmentId }), status({ endDate: '2026-11-15' })]).toEqual([
    400, 400, 400,
  ]);
  const created = (await create()) as typeof row;
  expect(partTimePatchOf(created, { departmentItemId }, EFFECTIVE, null)).toMatchObject({
    departmentId: null,
    departmentItemId,
  });
  expect(partTimePatch.safeParse({}).success).toBe(false);
  const parsed = async (raw: Record<string, unknown>) => {
    try {
      const c = { req: { json: async () => raw } } as unknown as Parameters<typeof parseBody>[0];
      return await parseBody(c, partTimePatch);
    } catch (error) {
      return (error as AppError).status;
    }
  };
  const smuggled = [{ operation: 3 }, { employeeId }, { partTimeRecordId: recordId }];
  expect(await Promise.all(smuggled.map((extra) => parsed({ endDate: '2026-09-30', ...extra })))).toEqual([
    400, 400, 400,
  ]);
  const staffed = partTimePatchOf(created, { positionId }, EFFECTIVE, null);
  expect(partTimePatchOf(staffed, { positionItemId }, EFFECTIVE, null)).toMatchObject({
    positionId: null,
    positionItemId,
  });
  let both: unknown;
  try {
    both = partTimePatchOf(staffed, { positionId, positionItemId }, EFFECTIVE, null);
  } catch (error) {
    both = (error as AppError).status;
  }
  expect(both).toBe(400);
});

it('AC-OA-08 §5.3 兼职明细上限 500：第 501 条 413 ORG_ADJUSTMENT_LIMIT_EXCEEDED', async () => {
  const rows = Array.from({ length: 500 }, (_, index) => ({ seq: index + 1 }));
  expect(((await add({ operation: 1, employeeId, departmentId }, rows.slice(1))) as { seq: number }).seq).toBe(501);
  try {
    const input = partTimeAdd.parse({ operation: 1, employeeId, departmentId });
    newPartTimeItem(randomUUID(), adjustment, rows as never, input, null);
    expect.unreachable();
  } catch (error) {
    expect([(error as AppError).status, (error as AppError).details]).toEqual([
      413,
      { reason: 'ORG_ADJUSTMENT_LIMIT_EXCEEDED', section: 'partTime', limit: 500, count: 501 },
    ]);
  }
});

it('AC-OA-08 §2.5 基线：revision 同 read.ts 读形状；四种拒绝同一 404；改记录 / 不再进行中报 BASELINE_CHANGED', async () => {
  const w = await partTimeWorld(testDb().db, 'oa08-rules');
  const other = await w.employee('他人');
  const hire = { kind: 'hire', mode: 'direct', effectiveDate: '2025-01-01', fields: { departmentId: w.primaryOrg.id } };
  await w.business(other.id, hire, other.revision);
  const record = await w.seedPartTime({ startDate: '2026-09-01' });
  const ended = await w.seedPartTime({ startDate: '2026-09-01', endDate: '2026-10-15' });
  const others = await withTenant(w.db, w.tenantId, (tx) =>
    insertPartTimeRecord(tx, { tenantId: w.tenantId, employeeId: other.id, departmentId: w.partTimeOrg.id }),
  );
  const primary = (await w.primaryView()).current!.id;
  await withTenant(w.db, w.tenantId, async (tx) => {
    const read = await loadPartTime(tx, w.context(), record);
    const got = await partTimeBaseline(tx, w.tenantId, w.employeeId, record, EFFECTIVE);
    expect(got).toEqual({ revision: read!.revision, startDate: read!.effectiveDate });
    const refused = async (id: string) =>
      partTimeBaseline(tx, w.tenantId, w.employeeId, id, EFFECTIVE).then(
        () => 'ok',
        (error: AppError) => JSON.stringify([error.status, error.code, error.message, error.details]),
      );
    const answers = await Promise.all([randomUUID(), others, primary, ended].map(refused));
    expect(answers[0]).toContain('404');
    expect(new Set(answers).size).toBe(1);
    const row = (input: Record<string, unknown>) =>
      newPartTimeItem(w.tenantId, adjustment, [], partTimeAdd.parse({ employeeId: w.employeeId, ...input }), got);
    const rows = [
      row({ operation: 2, partTimeRecordId: record }),
      row({ operation: 3, partTimeRecordId: record, departmentId: w.partTimeOrg.id }),
      newPartTimeItem(w.tenantId, adjustment, [], partTimeAdd.parse({ operation: 1, employeeId, departmentId }), null),
    ];
    expect(await partTimeBaselineIssues(tx, w.tenantId, EFFECTIVE, rows)).toEqual([]);
    await bumpPartTimeRevision(tx, w, { id: record, employeeId: w.employeeId, revision: got.revision });
    const issues = await partTimeBaselineIssues(tx, w.tenantId, EFFECTIVE, rows);
    expect(issues).toEqual(
      rows.slice(0, 2).map((entry) => ({
        section: 'partTime',
        itemId: entry.id,
        reason: 'ORG_ADJUSTMENT_BASELINE_CHANGED',
        message: expect.any(String),
      })),
    );
    const gone = { ...rows[0]!, partTimeRecordId: ended, baseRecordRevision: 1 };
    expect(await partTimeBaselineIssues(tx, w.tenantId, EFFECTIVE, [gone])).toHaveLength(1);
  });
});
