/**
 * BE-11e2-1c，R2-T08 §6.3 / §8.5、DEC-1435：兼职明细增删改服务（直接调 applyPartTimeItem，路由 22～24 随 1d）。
 * 正例落库 + revision + 1 + 一条审计；他单行 404；editable 回执沿用；结束行 PATCH 不刷新基线；同一记录至多一条结束 / 转移；
 * 本单组织 / 职位引用；授权负例（行按钮、partTimeItems 字段、兼职按钮按口径①、目标部门组织范围）；范围外员工 / 记录同形。
 */
import { randomUUID } from 'node:crypto';
import { orgAdjustmentPositionItems, sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { findCurrentRecord } from '../../apps/api/src/modules/employment/read-model.js';
import { bumpPartTimeRevision } from '../../apps/api/src/modules/employment/part-time/store.js';
import { loadPartTimes } from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import { insertPartTimeRecord } from './AC-PT-support.js';
import { only, onlyPeople } from './AC-OA-head-support.js';
import { newOrg, rename } from './AC-OA-items-support.js';
import { APPROVE_BUTTON, errorBytes, ptCrudWorld, type PtCrudWorld, type Receipt } from './AC-OA-pt-crud-support.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const CUTOFF = '2026-10-31'; // 生效日 2026-11-01 − 1
const [CREATE, UPDATE] = ['org-adjustment.item.create', 'org-adjustment.item.update'];

function expectError(res: Receipt, status: number, code: string, reason?: string) {
  expect(res.status, JSON.stringify(res)).toBe(status);
  expect(res.error?.code).toBe(code);
  if (reason) expect((res.error?.details as { reason?: string } | undefined)?.reason).toBe(reason);
}

/** 拒绝后：不留行、revision 不变、不写审计。 */
async function expectUnchanged(w: PtCrudWorld, id: string, before: Awaited<ReturnType<PtCrudWorld['state']>>) {
  expect(await w.state(id)).toEqual(before);
}

describe('AC-OA-08 兼职明细增删改：正例', () => {
  it.each([
    ['新增', 1, { endDate: '2027-01-31' }],
    ['结束', 2, { endDate: '2026-10-20' }],
    ['转移', 3, { departmentId: 'a' }],
  ] as const)('%s行：增 / 改 / 删各自落库、revision + 1、审计一条', async (_name, operation, patch) => {
    const w = await ptCrudWorld(testDb().db, `pt-crud-${operation}`);
    const id = await w.draft();
    const recordId = operation === 1 ? undefined : await w.record(w.b);
    const body = {
      operation,
      employeeId: w.employeeId,
      partTimeRecordId: recordId,
      ...(operation === 2 ? {} : { departmentId: w.b }),
    };
    const s0 = await w.state(id);

    const created = await w.apply(id, 'add', body);
    expect(created.status, JSON.stringify(created)).toBe(201);
    const row = created.body!.change.after!;
    expect(created.body!.revision).toBe(s0.revision + 1);
    expect(await w.rows(id)).toEqual([row]);
    if (operation === 2) expect(row.endDate).toBe(CUTOFF);
    expect(await w.itemAudits(id)).toEqual([CREATE]);

    const value = 'departmentId' in patch ? { departmentId: w.a } : patch;
    const patched = await w.apply(id, 'patch', value, row.id);
    expect(patched.status, JSON.stringify(patched)).toBe(200);
    expect(patched.body!.revision).toBe(s0.revision + 2);
    expect((await w.rows(id))[0]).toMatchObject(value);
    expect((await w.itemAudits(id)).sort()).toEqual([CREATE, UPDATE]); // 固定时钟同一时刻，按动作比对

    const removed = await w.apply(id, 'delete', {}, row.id);
    expect(removed.status, JSON.stringify(removed)).toBe(200);
    expect(await w.state(id)).toEqual({ rows: [], revision: s0.revision + 3, audits: 3 });
    expect((await w.itemAudits(id)).sort()).toEqual([CREATE, 'org-adjustment.item.delete', UPDATE]);
  });

  it('结束行 PATCH 只按现读开始日判边界，不刷新 baseRecordRevision；同一记录再加结束 / 转移 → 409', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-base');
    const id = await w.draft();
    const recordId = await w.record(w.b);
    const row = await w.added(id, { operation: 2, employeeId: w.employeeId, partTimeRecordId: recordId });
    await w.inTenant((tx) =>
      bumpPartTimeRevision(
        tx,
        { tenantId: w.tenant.id },
        { id: recordId, employeeId: w.employeeId, revision: row.baseRecordRevision! },
      ),
    );
    const patched = await w.apply(id, 'patch', { endDate: '2026-10-01' }, row.id);
    expect(patched.status, JSON.stringify(patched)).toBe(200);
    expect((await w.rows(id))[0]).toMatchObject({ endDate: '2026-10-01', baseRecordRevision: row.baseRecordRevision });

    const s = await w.state(id);
    for (const operation of [2, 3]) {
      const body = {
        operation,
        employeeId: w.employeeId,
        partTimeRecordId: recordId,
        ...(operation === 3 ? { departmentId: w.a } : {}),
      };
      expectError(await w.apply(id, 'add', body), 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_DUPLICATE');
    }
    await expectUnchanged(w, id, s);
  });
});

describe('AC-OA-08 兼职明细增删改：行定位、editable 与本单引用', () => {
  it('他单行 404；revision 冲突 / 非申请人 / 非草稿沿用 editable 回执', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-editable');
    const [id, other] = [await w.draft(), await w.draft()];
    const row = await w.added(other, { operation: 1, employeeId: w.employeeId, departmentId: w.b });
    expectError(await w.apply(id, 'patch', { endDate: null }, row.id), 404, 'NOT_FOUND');
    expectError(await w.apply(id, 'delete', {}, row.id), 404, 'NOT_FOUND');
    const body = { operation: 1, employeeId: w.employeeId, departmentId: w.b };
    expectError(await w.apply(id, 'add', body, undefined, { revision: 99 }), 409, 'REVISION_CONFLICT');
    expectError(
      await w.apply(id, 'add', body, undefined, { user: randomUUID() }),
      403,
      'FORBIDDEN',
      'ORG_ADJUSTMENT_NOT_APPLICANT',
    );
    await w.setStatus(id, 1);
    expectError(await w.apply(id, 'add', body), 409, 'CONFLICT', 'ORG_ADJUSTMENT_IN_REVIEW');
    expect((await w.rows(id)).length).toBe(0);
  });

  it('departmentItemId 指向非新增组织行 → 400，指向不存在行 → 404；positionItemId 非本单职位明细 → 404', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-refs');
    const id = await w.draft();
    const renamed = (await w.item(id, rename(w.a))).items[0]!.id;
    const s = await w.state(id);
    const body = (over: object) => ({ operation: 1, employeeId: w.employeeId, ...over });
    expectError(await w.apply(id, 'add', body({ departmentItemId: renamed })), 400, 'VALIDATION_FAILED');
    expectError(await w.apply(id, 'add', body({ departmentItemId: randomUUID() })), 404, 'NOT_FOUND');
    const position = body({ departmentId: w.b, positionItemId: randomUUID() });
    expectError(await w.apply(id, 'add', position), 404, 'NOT_FOUND');
    await expectUnchanged(w, id, s);
    const created = (await w.item(id, newOrg(w.a))).items[0]!.id;
    expect((await w.apply(id, 'add', body({ departmentItemId: created }))).status).toBe(201);
  });
});

describe('AC-OA-08 兼职明细增删改：授权（DEC-1435 口径①）', () => {
  const denied = [
    ['无行按钮', 1, 'button', 'EditAdjustOrgDetailBtn'],
    ['无 partTimeItems.* 字段写权', 1, 'field', 'partTimeItems.departmentId'],
    ['新增行无 Employment.PartTime', 1, 'button', 'Employment.PartTime'],
    ['结束行无 Employment.PartTimeEdit', 2, 'button', 'Employment.PartTimeEdit'],
    ['转移行无 Employment.PartTime', 3, 'button', 'Employment.PartTime'],
    ['转移行无 Employment.PartTimeEdit', 3, 'button', 'Employment.PartTimeEdit'],
  ] as const;
  it.each(denied)('%s → 403，不留行、revision 不变', async (_name, operation, kind, code) => {
    const w = await ptCrudWorld(testDb().db, `pt-crud-deny-${operation}`);
    const id = await w.draft();
    const recordId = operation === 1 ? undefined : await w.record(w.b);
    const body = {
      operation,
      employeeId: w.employeeId,
      partTimeRecordId: recordId,
      ...(operation === 2 ? {} : { departmentId: w.a }),
    };
    const s = await w.state(id);
    (kind === 'button' ? w.access.deniedButtons : w.access.deniedFields).add(code);
    expectError(await w.apply(id, 'add', body), 403, 'FORBIDDEN');
    await expectUnchanged(w, id, s);
  });

  it('删除行同样判行按钮与兼职按钮（旧值一侧）；目标部门不在组织范围 → 404', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-deny-side');
    const id = await w.draft();
    const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.b });
    const s = await w.state(id);
    w.access.deniedButtons.add('Employment.PartTime');
    expectError(await w.apply(id, 'delete', {}, row.id), 403, 'FORBIDDEN');
    w.access.deniedButtons.clear();
    w.access.org = only(w.a);
    expectError(await w.apply(id, 'delete', {}, row.id), 404, 'NOT_FOUND');
    expectError(
      await w.apply(id, 'add', { operation: 1, employeeId: w.employeeId, departmentId: w.b }),
      404,
      'NOT_FOUND',
    );
    await expectUnchanged(w, id, s);
  });
});

describe('AC-OA-08 兼职明细：范围外员工 / 记录与不存在同形', () => {
  it('新增行：员工在任职范围外 = 员工不存在（逐字节）', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-same-employee');
    const id = await w.draft();
    const s = await w.state(id);
    const add = (employeeId: string) => w.apply(id, 'add', { operation: 1, employeeId, departmentId: w.b });
    const missing = await add(randomUUID());
    expect(missing.status).toBe(404);
    w.access.employment = only(w.subject);
    expect(errorBytes(await add(w.employeeId))).toBe(errorBytes(missing));
    await expectUnchanged(w, id, s);
  });

  it('结束 / 转移行：员工、原兼职记录、原兼职部门范围外 = 1b 的四种 404（逐字节）', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-same-record');
    const id = await w.draft();
    const mine = await w.record(w.b);
    const other = await w.employee(`他人${uniqueSuffix()}`);
    await w.hire(other.id, { departmentId: w.a });
    const ended = await w.inTenant((tx) =>
      insertPartTimeRecord(tx, {
        tenantId: w.tenant.id,
        employeeId: w.employeeId,
        departmentId: w.b,
        endDate: '2026-10-15',
      }),
    );
    const primary = await w.inTenant(
      async (tx) => (await findCurrentRecord(tx, w.tenant.id, w.employeeId, '2026-11-01'))!.id,
    );
    const s = await w.state(id);
    const end = (recordId: string, operation = 2) =>
      w.apply(id, 'add', {
        operation,
        employeeId: w.employeeId,
        partTimeRecordId: recordId,
        ...(operation === 3 ? { departmentId: w.a } : {}),
      });
    const answers = [];
    for (const recordId of [randomUUID(), await w.record(w.b, other.id), primary, ended])
      answers.push(errorBytes(await end(recordId)));
    expect(answers[0]).toContain('404');
    w.access.employment = only(w.a); // 员工主职在范围，原兼职部门 b 不在
    for (const operation of [2, 3]) answers.push(errorBytes(await end(mine, operation)));
    w.access.employment = only(w.subject); // 员工也不在
    answers.push(errorBytes(await end(mine)));
    expect(new Set(answers).size).toBe(1);
    await expectUnchanged(w, id, s);
  });
});

describe('AC-OA-08 兼职明细增删改：第 2 轮返工回归（Sol r1 P2-1～4、P3）', () => {
  const EMPLOYMENT_CREATE = 'object.create@TenantBase.EmploymentRecord';

  it('P2-1 结束行只要任职 update + endDate 写权：整个禁止任职 create 仍可结束，新增 / 转移行 403', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-r2-end-only');
    const id = await w.draft();
    const recordId = await w.record(w.b);
    w.access.deniedOps = new Set([EMPLOYMENT_CREATE]);
    const s = await w.state(id);
    const add = { operation: 1, employeeId: w.employeeId, departmentId: w.b };
    expectError(await w.apply(id, 'add', add), 403, 'FORBIDDEN');
    const transfer = { operation: 3, employeeId: w.employeeId, partTimeRecordId: recordId, departmentId: w.a };
    expectError(await w.apply(id, 'add', transfer), 403, 'FORBIDDEN');
    await expectUnchanged(w, id, s);
    const ended = await w.apply(id, 'add', { operation: 2, employeeId: w.employeeId, partTimeRecordId: recordId });
    expect(ended.status, JSON.stringify(ended)).toBe(201);
  });

  it('P2-2 服务自绑 EditAdjustOrgDetailBtn@detail：调用方不传或换成别的按钮，缺该按钮都 403', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-r2-row-button');
    const id = await w.draft();
    const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.b });
    const s = await w.state(id);
    w.access.deniedButtons.add('EditAdjustOrgDetailBtn');
    const body = { operation: 1, employeeId: w.employeeId, departmentId: w.a };
    expectError(await w.apply(id, 'add', body), 403, 'FORBIDDEN');
    expectError(await w.apply(id, 'add', body, undefined, { rowButton: APPROVE_BUTTON }), 403, 'FORBIDDEN');
    expectError(await w.apply(id, 'patch', { endDate: '2027-01-31' }, row.id), 403, 'FORBIDDEN');
    expectError(await w.apply(id, 'delete', {}, row.id, { rowButton: APPROVE_BUTTON }), 403, 'FORBIDDEN');
    await expectUnchanged(w, id, s);
  });

  it('P2-3 positionItemId 指向本人看不到的职位明细 = 不存在（逐字节 404）', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-r2-hidden-position');
    const id = await w.draft();
    const [hidden] = await w.inTenant((tx) =>
      tx
        .insert(orgAdjustmentPositionItems)
        .values({ tenantId: w.tenant.id, adjustmentId: id, seq: 1, adjustType: 1, orgId: w.a, name: '合成职位' })
        .returning({ id: orgAdjustmentPositionItems.id }),
    );
    w.access.org = only(w.b); // 职位明细所在组织 a 出了组织范围 → 该行隐藏
    const s = await w.state(id);
    const add = (positionItemId: string) =>
      w.apply(id, 'add', { operation: 1, employeeId: w.employeeId, departmentId: w.b, positionItemId });
    const missing = await add(randomUUID());
    expectError(missing, 404, 'NOT_FOUND');
    expect(errorBytes(await add(hidden!.id))).toBe(errorBytes(missing));
    await expectUnchanged(w, id, s);
  });

  it('P2-3 旧值引用的本单新增组织因范围收缩隐藏后：改绑、删除都按不存在 404', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-r2-hidden-old');
    const id = await w.draft();
    const created = (await w.item(id, newOrg(w.a))).items[0]!.id;
    const row = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentItemId: created });
    w.access.org = only(w.b); // 新增组织挂在 a 下，a 出了组织范围 → 该组织明细隐藏
    const s = await w.state(id);
    expectError(await w.apply(id, 'patch', { departmentId: w.b }, row.id), 404, 'NOT_FOUND');
    expectError(await w.apply(id, 'delete', {}, row.id), 404, 'NOT_FOUND');
    await expectUnchanged(w, id, s);
  });

  it('P2-4 有明细写权、缺 Employment.PartTimeEdit：生效日已结束的兼职 = 不存在（逐字节 404，先于按钮 403）', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-r2-ended');
    const id = await w.draft();
    const ended = await w.inTenant((tx) =>
      insertPartTimeRecord(tx, {
        tenantId: w.tenant.id,
        employeeId: w.employeeId,
        departmentId: w.b,
        endDate: '2026-10-15',
      }),
    );
    w.access.deniedButtons.add('Employment.PartTimeEdit');
    const s = await w.state(id);
    const end = (recordId: string, operation: number) =>
      w.apply(id, 'add', {
        operation,
        employeeId: w.employeeId,
        partTimeRecordId: recordId,
        ...(operation === 3 ? { departmentId: w.a } : {}),
      });
    for (const operation of [2, 3]) {
      const missing = await end(randomUUID(), operation);
      expectError(missing, 404, 'NOT_FOUND');
      expect(errorBytes(await end(ended, operation)), `operation ${operation}`).toBe(errorBytes(missing));
    }
    await expectUnchanged(w, id, s);
  });

  it('P3 loadPartTimes 多行按 seq 返回：先加的行被改过（堆里后移）也不乱序', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-r2-order');
    const id = await w.draft();
    const added = [];
    for (const departmentId of [w.b, w.a, w.b])
      added.push(await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId }));
    for (const row of added.slice(0, 2)) {
      const patched = await w.apply(id, 'patch', { endDate: '2027-03-31' }, row.id);
      expect(patched.status, JSON.stringify(patched)).toBe(200);
    }
    const rows = await w.rows(id);
    expect(rows.map((row) => row.id)).toEqual(added.map((row) => row.id));
    expect(rows.map((row) => row.seq)).toEqual(added.map((row) => row.seq));
  });
});

describe('AC-OA-08 兼职明细增删改：第 3 轮返工回归（Sol r2 P2-4 PATCH、P3）', () => {
  it('P2-4 PATCH：已存结束行的原兼职结束日提前到生效日前、再失去 Employment.PartTimeEdit → 逐字节同不存在 404', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-r3-patch-ended');
    const id = await w.draft();
    const recordId = await w.record(w.b);
    const row = await w.added(id, { operation: 2, employeeId: w.employeeId, partTimeRecordId: recordId });
    await w.inTenant((tx) =>
      tx.execute(sql`INSERT INTO employment_part_time_terms(tenant_id, employee_id, record_id, term_no, end_date,
          source, command_id)
        VALUES (${w.tenant.id}, ${w.employeeId}, ${recordId}, 2, '2026-10-15', 'edit', ${`pt-term-${randomUUID()}`})`),
    );
    w.access.deniedButtons.add('Employment.PartTimeEdit'); // 其他写权与范围都保留
    const s = await w.state(id);
    const missing = await w.apply(id, 'add', {
      operation: 2,
      employeeId: w.employeeId,
      partTimeRecordId: randomUUID(),
    });
    expectError(missing, 404, 'NOT_FOUND');
    const patched = await w.apply(id, 'patch', { endDate: '2026-10-20' }, row.id);
    expect(errorBytes(patched)).toBe(errorBytes(missing));
    await expectUnchanged(w, id, s);
  });

  it('P3 loadPartTimes 自带 ORDER BY seq：同一连接关掉索引扫描（走堆顺序）也按新增顺序返回', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-r3-order');
    const id = await w.draft();
    const added = [];
    for (const departmentId of [w.b, w.a, w.b])
      added.push(await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId }));
    for (const row of added.slice(0, 2)) {
      const patched = await w.apply(id, 'patch', { endDate: '2027-03-31' }, row.id);
      expect(patched.status, JSON.stringify(patched)).toBe(200);
    }
    const rows = await w.inTenant(async (tx) => {
      for (const plan of ['enable_indexscan', 'enable_indexonlyscan', 'enable_bitmapscan'])
        await tx.execute(sql.raw(`SET LOCAL ${plan} = off`));
      return loadPartTimes(tx, w.tenant.id, id);
    });
    expect(rows.map((row) => row.id)).toEqual(added.map((row) => row.id));
    expect(rows.map((row) => row.seq)).toEqual(added.map((row) => row.seq));
  });
});

describe('AC-OA-08 兼职明细增删改：第 4 轮返工回归（Sol r3 P2：两侧 404 类判定先于任一侧 403）', () => {
  it('PATCH 改目标部门：任一侧任职范围外的 404 都先于兼职按钮 403（逐字节同只缺范围时的 404）', async () => {
    const w = await ptCrudWorld(testDb().db, 'pt-crud-r4-phase');
    const id = await w.draft();
    const toA = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.b });
    const toB = await w.added(id, { operation: 1, employeeId: w.employeeId, departmentId: w.a });
    w.access.employment = onlyPeople(w.a, w.employeeId); // 只留该员工与部门 a；组织对象范围仍覆盖 a、b
    const s = await w.state(id);
    const cases = [
      ['旧侧 b 出范围', toA.id, w.a],
      ['新侧 b 出范围', toB.id, w.b],
    ] as const;
    for (const [name, rowId, departmentId] of cases) {
      w.access.deniedButtons.clear();
      const scopeOnly = await w.apply(id, 'patch', { departmentId }, rowId);
      expectError(scopeOnly, 404, 'NOT_FOUND');
      expect(scopeOnly.error?.message, name).toBe('任职数据不存在');
      w.access.deniedButtons.add('Employment.PartTime');
      expect(errorBytes(await w.apply(id, 'patch', { departmentId }, rowId)), name).toBe(errorBytes(scopeOnly));
    }
    await expectUnchanged(w, id, s);
  });
});
