import { randomUUID } from 'node:crypto';
import { exitImportBatches, importRowResults, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { JOB_KINDS } from '../../apps/api/src/modules/job/metadata.js';
import {
  ImportAuthorities,
  importAuthority,
  type ImportObject,
  type Authority,
} from '../../apps/api/src/modules/employment/import-authority.js';
import { projectImportResults, REASON_DISCLOSURE } from '../../apps/api/src/modules/employment/import-projection.js';
import { batchWorld, fakeKind } from './AC-IMP-FW-S27-support.js';

const database = useTestDb();
const objects: ImportObject[] = [
  ...JOB_KINDS,
  'organization',
  'job_namespace',
  'management_unit',
  'employee',
  'profile',
  'education',
  'hire',
  'transfer',
  'regularization',
  'org_adjustment',
  'transfer_request',
  'regularization_request',
  'probation_assessment',
  'regularization_assessment',
];
const plan = () => ({
  kind: 'transfer',
  mode: 'direct',
  effectiveDate: '2026-10-01',
  fields: { departmentId: randomUUID() },
});
function checkPlan(keys: ReadonlySet<string>) {
  const { fields, ...top } = plan();
  for (const key of Object.keys({ ...top, ...fields })) expect(keys.has(key), key).toBe(true);
}

type Fact = Partial<typeof importRowResults.$inferInsert>;
const error = (reason: string) => ({ column: 'D', reason });
const hidden = randomUUID();
const visible = randomUUID();
const old = { targetId: visible, targetRevision: 9, targetFingerprint: '原始指纹' };
const cleared = { targetId: null, targetRevision: null, targetFingerprint: null, conflictKind: null };
const changed = { ...cleared, status: 'failed', errors: [{ column: null, reason: 'RESULT_SCOPE_CHANGED' }] };

async function fixture() {
  const { db } = database();
  const { ctx } = await batchWorld(db, 'assignment');
  ctx.kinds.register(fakeKind('assignment'));
  const calls: string[] = [];
  const limited = new Set<ImportObject>();
  const noDetails = new Set<ImportObject>();
  const authorities = new ImportAuthorities();
  const viewer = { ...ctx, authorities, authorize: () => false };
  const add = (object: ImportObject) =>
    authorities.register(object, async (_tx, reader, purpose): Promise<Authority> => {
      expect(reader.userId).toBe(ctx.userId);
      calls.push(purpose);
      return {
        keyDomainAll: !limited.has(object),
        writeKeys: new Set(['kind', 'mode', 'effectiveDate', 'departmentId']),
        scopePredicate: async (target) => {
          if ('id' in target) return target.id !== hidden;
          expect(target.detailFields).toEqual(['id', 'assessmentName', 'assessmentDate']);
          return !noDetails.has(object);
        },
      };
    });
  const run = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, ctx.tenantId, fn);
  await run(async (tx) => {
    await expect(importAuthority(tx, viewer, 'transfer', 'view')).rejects.toThrow();
  });
  objects.forEach(add);
  expect(() => add('transfer')).toThrow();
  let id: string;
  async function load(facts: Fact[]) {
    await run(async (tx) => {
      id = randomUUID();
      await tx.insert(exitImportBatches).values({
        tenantId: ctx.tenantId,
        id,
        submittedBy: ctx.userId,
        commandId: id,
        kind: 'assignment',
        fileName: 'test.xlsx',
        total: facts.length,
      });
      await tx.insert(importRowResults).values(
        facts.map((fact, index) => ({
          tenantId: ctx.tenantId,
          batchId: id,
          sheet: '任职',
          rowNo: index + 1,
          status: 'failed',
          ...fact,
        })),
      );
    });
  }
  const read = (query: { offset?: number; limit?: number; status?: string } = {}, object: ImportObject = 'transfer') =>
    withTenant(db, ctx.tenantId, (tx) => projectImportResults(tx, viewer, id, () => object, query));
  return { limited, noDetails, viewer, run, load, read, calls };
}

it.each([true, false])('S-27 三处同源、写计划完整键，整租户=%s', async (all) => {
  const w = await fixture();
  await w.run(async (tx) => {
    for (const object of objects) {
      if (!all) w.limited.add(object);
      for (const purpose of ['precheck', 'execute', 'view'] as const) {
        const auth = await importAuthority(tx, w.viewer, object, purpose);
        expect(auth.keyDomainAll).toBe(all);
        expect(await auth.scopePredicate({ id: visible })).toBe(true);
        expect(await auth.scopePredicate({ id: hidden })).toBe(false);
        checkPlan(auth.writeKeys);
        const mutant = new Set(auth.writeKeys);
        mutant.delete('effectiveDate');
        expect(() => checkPlan(mutant)).toThrow(/effectiveDate/);
      }
    }
  });
  expect(w.calls).toEqual(objects.flatMap(() => ['precheck', 'execute', 'view']));
});

const gates = [
  ['transfer_request', 'transfer', 'TRANSFER_IN_REVIEW', 'TRANSFER_SCOPE_REQUIRED'],
  ['transfer_request', 'transfer', 'TRANSFER_APPROVED_PENDING', 'TRANSFER_SCOPE_REQUIRED'],
  ['regularization_request', 'regularization', 'PROBATION_PROCESS_IN_REVIEW', 'REGULARIZATION_SCOPE_REQUIRED'],
  ['probation_assessment', 'regularization', 'PROBATION_PROCESS_IN_REVIEW', 'REGULARIZATION_SCOPE_REQUIRED'],
  ['regularization_assessment', 'regularization', 'PROBATION_PROCESS_IN_REVIEW', 'REGULARIZATION_SCOPE_REQUIRED'],
] as const;
const assignments = ['PENDING_SAME_KEY', 'APPROVED_NOT_EFFECTIVE', 'ASSIGNMENT_EXISTS', 'TARGET_AMBIGUOUS'];
const plain = [
  'REQUIRED',
  'TOO_LONG',
  'INVALID_FORMAT',
  'INVALID_DATE',
  'INVALID_EMAIL',
  'DATE_IN_FUTURE',
  'DUPLICATE_IN_FILE',
  'KIND_NOT_SUPPORTED',
  'SYSTEM_ERROR',
  'SUBMITTER_FORBIDDEN',
  'FIELD_WRITE_FORBIDDEN',
  'VALIDATION_FAILED',
  'EMPLOYEE_GROUP_ROLLED_BACK',
  'CHUNK_ROLLED_BACK',
  'IMPORT_SCOPE_REQUIRED',
  'RESULT_SCOPE_CHANGED',
  'REGULARIZATION_SCOPE_REQUIRED',
  'TRANSFER_SCOPE_REQUIRED',
  'REF_NOT_FOUND',
  'REF_AMBIGUOUS',
  'REF_DISABLED',
  'MANAGER_CYCLE',
  'MANAGER_ROW_FAILED',
  'PARENT_CYCLE',
  'IGNORED_ON_OVERWRITE',
  'NO_MANAGEMENT_UNIT',
  'MANAGEMENT_UNIT_REQUIRED',
  'FIELD_HIDDEN',
  'STAGE_BLOCKED_BY_DATA_ERRORS',
];
it('S-27 枚举守卫：门禁分来源，新增未登记原因码变异必红', () => {
  const reasons = [
    ...plain,
    ...assignments,
    'PERSON_EXISTS',
    'KEY_MISMATCH',
    'CODE_CONFLICT',
    'TARGET_LEFT',
    'LOGIN_BOUND_OTHER',
    'TARGET_CHANGED',
    'TARGET_GONE',
    'CONFLICT_APPEARED',
    ...gates.map((g) => g[2]),
  ];
  const check = (codes: string[]) => expect([...REASON_DISCLOSURE.keys()].sort()).toEqual([...new Set(codes)].sort());
  check(reasons);
  expect(() => check([...reasons, 'NEW_REASON'])).toThrow();
});

it.each(gates)(
  'S-27 表 3 %s / %s / %s 以读者现权重投影，未执行对照首尾页与汇总同形',
  async (source, gateClass, reason, mask) => {
    const w = await fixture();
    const facts = (exists: boolean): Fact[] => [
      { status: 'succeeded', targetId: hidden },
      {
        unitKey: 'group',
        gateClass,
        status: exists ? 'failed' : 'pending',
        gateSource: exists ? source : null,
        errors: exists
          ? [{ ...error(reason), ...{ assessmentName: '合成', assessmentDate: '2026-10-01', assessmentId: hidden } }]
          : [],
      },
      {
        unitKey: 'group',
        status: exists ? 'failed' : 'pending',
        causeRowNo: exists ? 2 : null,
        errors: exists ? [error('EMPLOYEE_GROUP_ROLLED_BACK')] : [],
      },
    ];
    async function view(exists: boolean) {
      await w.load(facts(exists));
      const all = await w.read();
      const first = await w.read({ limit: 1 });
      const last = await w.read({ offset: 1, limit: 1 });
      expect(first.items).toEqual(all.items.slice(0, 1));
      expect(last.items).toEqual(all.items.slice(1));
      expect(first.counts).toEqual(all.counts);
      expect(last.total).toBe(2);
      return JSON.stringify({ all, first, last });
    }
    expect(await view(false)).not.toBe(await view(true));
    const full = await w.read();
    expect(full.items[0]?.errors).toEqual([error(reason)]);
    expect(full.items[1]?.causeReason).toBe(reason);
    expect(JSON.stringify(full)).not.toContain(hidden);
    expect(JSON.stringify(full)).not.toContain(source);
    if (source.endsWith('assessment')) {
      w.noDetails.add(source);
      expect(await view(true)).toBe(await view(false));
      w.noDetails.clear();
    }
    w.limited.add(source);
    expect(await view(false)).toBe(await view(true));
    const masked = await w.read({ status: 'failed' });
    expect(masked).toMatchObject({
      total: 2,
      counts: { failed: 1, rolledBack: 1 },
      items: [
        { rowNo: 2, ...cleared, errors: [{ column: null, reason: mask }] },
        { rowNo: 3, errors: [{ column: null, reason: 'EMPLOYEE_GROUP_ROLLED_BACK' }], causeReason: mask },
      ],
    });
    expect(new Set(w.calls)).toEqual(new Set(['view']));
    w.limited.clear();
    expect((await w.read()).items[0]?.errors).toEqual([error(reason)]);
  },
);

it('S-27 表 3 旧单写范围与行目标分开，冲突列和硬错误同样裁剪，未知码不回显', async () => {
  const w = await fixture();
  await w.load([
    ...assignments.map((reason) => ({ ...old, errors: [error(reason)] })),
    { ...old, conflictKind: 'ASSIGNMENT_EXISTS' },
  ]);
  const full = await w.read();
  expect(full.items.map((row) => row.errors)).toEqual([...assignments.map((reason) => [error(reason)]), []]);
  expect(full.items[4]).toMatchObject({ ...old, conflictKind: 'ASSIGNMENT_EXISTS' });
  await w.load([
    ...assignments.map((reason) => ({ ...old, targetId: hidden, errors: [error(reason)] })),
    { ...old, targetId: hidden, conflictKind: 'ASSIGNMENT_EXISTS' },
    { ...old, errors: [error('UNKNOWN')] },
    { ...old, errors: [error('toString')] },
    { ...old, errors: [error('PROBATION_PROCESS_IN_REVIEW')] },
  ]);
  const limited = await w.read();
  expect(limited.total).toBe(8);
  for (const row of limited.items) expect(row).toMatchObject(changed);
  expect(JSON.stringify(limited)).not.toMatch(/UNKNOWN|原始指纹|toString/);
});

it('S-27 表 3 人员四个键域逐一撤销；职务按共享命名空间', async () => {
  const w = await fixture();
  for (const [reason, object] of [
    ['KEY_MISMATCH', 'employee'],
    ['PERSON_EXISTS', 'employee'],
    ['CODE_CONFLICT', 'posts'],
  ] as const) {
    await w.load([{ ...old, errors: [error(reason)] }]);
    expect((await w.read({}, object)).items[0]).toMatchObject({ ...old, errors: [error(reason)] });
    const domains: ImportObject[] =
      object === 'employee' ? ['employee', 'profile', 'education', 'hire'] : ['job_namespace'];
    for (const domain of domains) {
      w.limited.add(domain);
      expect((await w.read({}, object)).items[0]).toMatchObject(changed);
      w.limited.clear();
    }
  }
});

it('S-27 表 3 已写入只看行目标，格式类原样；先分页后投影变异打破同形', async () => {
  const w = await fixture();
  const written = { status: 'succeeded', gateClass: 'transfer', ...old };
  w.limited.add('transfer_request');
  const rows: Fact[] = [written, { status: 'overwritten', ...old }, { errors: plain.slice(0, 6).map(error) }];
  const check = (page: unknown) => expect(page).toEqual([expect.objectContaining({ ...old, status: 'succeeded' })]);
  for (const object of ['organization', 'employee', 'transfer', 'positions'] as const) {
    await w.load([{ ...written, targetId: hidden }, ...rows]);
    const page = await w.read({ limit: 1 }, object);
    check(page.items);
    expect(page.total).toBe(3);
    const full = await w.read({}, object);
    expect(full.items[2]?.errors).toEqual(rows[2]!.errors);
    const beforeProjection = [{ ...written, targetId: hidden }, ...rows].slice(0, 1);
    await w.load(beforeProjection);
    const mutant = await w.read({}, object);
    expect(() => check(mutant.items)).toThrow();
  }
});

it('AC-IMP-FW S-27 同组多条门禁拒绝仍按 cause_row_no 归因，不能用最后一次拒绝覆盖', async () => {
  const w = await fixture();
  w.limited.add('transfer_request');
  w.limited.add('regularization_request');
  await w.load([
    { unitKey: 'same', gateClass: 'transfer', gateSource: 'transfer_request', errors: [error('TRANSFER_IN_REVIEW')] },
    { unitKey: 'same', causeRowNo: 1, errors: [error('EMPLOYEE_GROUP_ROLLED_BACK')] },
    {
      unitKey: 'same',
      gateClass: 'regularization',
      gateSource: 'regularization_request',
      errors: [error('PROBATION_PROCESS_IN_REVIEW')],
    },
  ]);
  const page = await w.read({ offset: 1, limit: 1 });
  expect(page.items[0]?.causeReason).toBe('TRANSFER_SCOPE_REQUIRED');
});

it('AC-IMP-FW S-27 已写入行的历史冲突不改写成功状态、不重现冲突摘要', async () => {
  const w = await fixture();
  w.limited.add('profile');
  await w.load([{ ...old, status: 'overwritten', conflictKind: 'PERSON_EXISTS' }]);
  expect(await w.read({}, 'employee')).toMatchObject({
    counts: { overwritten: 1 },
    conflictCount: 0,
    items: [{ status: 'overwritten', targetId: visible, conflictKind: null, errors: [] }],
  });
});

it('AC-IMP-FW A-06 覆盖投影只给审计员当前可见的覆盖行，不包含其他行和计数', async () => {
  const { db } = database();
  const { id, ctx, peer } = await batchWorld(db, 'assignment');
  ctx.kinds.register(fakeKind('assignment'));
  const authorities = new ImportAuthorities();
  authorities.register('transfer', async () => ({
    keyDomainAll: false,
    writeKeys: new Set<string>(),
    scopePredicate: async (target) => 'id' in target && target.id === visible,
  }));
  const viewer = {
    ...ctx,
    authorities,
    userId: peer,
    authorize: ({ action }: { action: string }) => action === 'admin.audit_log',
  };
  await withTenant(db, ctx.tenantId, async (tx) => {
    await tx.insert(importRowResults).values(
      ['succeeded', 'overwritten', 'overwritten'].map((status, i) => ({
        tenantId: ctx.tenantId,
        batchId: id,
        sheet: '任职',
        rowNo: i + 1,
        status,
        targetId: i === 2 ? hidden : visible,
      })),
    );
    await expect(projectImportResults(tx, viewer, id, () => 'transfer')).rejects.toMatchObject({ status: 404 });
    const result = await projectImportResults(tx, viewer, id, () => 'transfer', { overwrites: true });
    expect(result).toMatchObject({ total: 1, counts: { overwritten: 1 }, items: [{ rowNo: 2 }] });
    expect(JSON.stringify(result)).not.toContain(hidden);
  });
});
