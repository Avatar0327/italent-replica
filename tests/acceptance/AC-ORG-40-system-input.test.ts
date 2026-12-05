/**
 * AC-ORG-40（F-036 S3′）：F-006 自己改写的直线经理（system-input）与直接方式 / HR 补录的人工值，在迟到重建后保持。
 * 取自 F-007 本体 PR 删除的 manager-rebase-r4、forward-intent-r6、application-intent-r7，按 §7.2 换入口重写：
 * 组织调整申请入口已关闭（ORG_ADJUSTMENT_KIND_RESERVED），用直接方式（hr-input）与 PATCH /records/:id（hr-record）承接。
 * 写入都发生在后续记录生成之前或改历史记录，不登记向后传播命令（条件 e）。
 */
import { runEmploymentActivations } from '@italent/api';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { versions } from './AC-JOB-sequence-support.js';
import { orgPeopleWorld, resultRows } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const run = (tenantId: string, date = '2026-10-10') =>
  runEmploymentActivations(database().db, cmd(), { tenantId }, { clock: () => new Date(`${date}T01:00:00Z`) });

it.each(['F-006', 'F-006→F-007'] as const)(
  'AC-ORG-40 F-006 改写的直线经理（system-input）在迟到重建后保持，其余继承值随前驱变化（%s）',
  async (entry) => {
    const db = database().db;
    const w = await orgPeopleWorld(db, `f036-s3p-system-input-${uniqueSuffix()}`);
    const org = await w.org('部门');
    const post = await w.job('posts', '职务');
    const parent = await w.job('positions', '新上级职位', { orgId: org.id, postId: post.id });
    const position = await w.job('positions', '员工职位', { orgId: org.id, postId: post.id });
    const manager = await w.hire('经理 M', { departmentId: org.id, positionId: parent.id });
    const person = await w.hire('员工', {
      departmentId: org.id,
      positionId: position.id,
      place: '原工作地点',
      directManagerId: null,
    });
    const transfer = await w.business(
      person.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { place: '调动工作地点' } },
      person.revision,
    );
    const changed = await w.call('PATCH', `job/positions/${position.id}`, {
      ifMatch: position.revision,
      body: {
        parents: { admin: { parentId: parent.id } },
        effectiveDate: '2026-10-09',
        adjustEmployeeDirectManager: true,
      },
    });
    expect(changed.status, await changed.clone().text()).toBe(200);
    if (entry === 'F-006→F-007') {
      const renamed = await w.patchOrg(org, { name: '部门改名', effectiveDate: '2026-10-09', addEmployment: true });
      expect(renamed.status, await renamed.clone().text()).toBe(200);
    }
    const adjustments = (await w.records(person.id, '2026-10-09')).filter((r) => r.kind === 'org_adjustment');
    expect(adjustments).toHaveLength(entry === 'F-006→F-007' ? 2 : 1);
    // 创建时：经理是 F-006 改写的值，工作地复制调动记录。
    for (const record of adjustments)
      expect(record.fields).toMatchObject({ directManagerId: manager.id, place: '调动工作地点' });
    const firstVersions = () =>
      withTenant(db, w.tenant.id, async (tx) =>
        resultRows(
          await tx.execute(sql`SELECT p.id, p.direct_manager_id, p.place
            FROM employment_payload_versions p
            JOIN employment_records r ON r.tenant_id=p.tenant_id AND r.id=p.business_id
            WHERE p.tenant_id=${w.tenant.id} AND p.employee_id=${person.id}::uuid AND p.version_no=1
              AND r.kind='org_adjustment' ORDER BY p.id`),
        ),
      );
    const before = await firstVersions();
    expect((await run(w.tenant.id)).runs[0]).toMatchObject({ failed: [], errors: [] });
    const rebuilt = (await w.records(person.id, '2026-10-09')).filter((r) => r.kind === 'org_adjustment');
    expect(rebuilt.map((r) => r.id)).toEqual(adjustments.map((r) => r.id));
    // 经理是 system-input：保持；工作地随最终前驱（入职记录）回到“原工作地点”。
    for (const record of rebuilt)
      expect.soft(record.fields).toMatchObject({ directManagerId: manager.id, place: '原工作地点' });
    expect((await w.records(person.id, '2026-10-10')).find((r) => r.isCurrent)).toMatchObject({
      id: transfer.id,
      effectiveDate: '2026-10-10',
      fields: { place: '调动工作地点' },
    });
    expect(await firstVersions()).toEqual(before);
    const after = await versions(db, w.tenant.id, person.id);
    for (const record of adjustments) expect(after.find((p) => p.businessId === record.id)?.count).toBe(2);
    expect((await run(w.tenant.id, '2026-10-10')).runs[0]).toMatchObject({ failed: [], errors: [] });
    expect(await versions(db, w.tenant.id, person.id)).toEqual(after);
  },
);

it('AC-ORG-40 来源的人工序列（hr-record）与目标的显式序列（hr-input）在迟到重建后各自保持，其余值随前驱', async () => {
  const db = database().db;
  const w = await orgPeopleWorld(db, `f036-s3p-forward-intent-${uniqueSuffix()}`);
  const org = await w.org('显式部门');
  const a = await w.job('sequences', '入职 S_A');
  const b = await w.job('sequences', '迟到 S_B');
  const x = await w.job('sequences', '人工 S_X');
  const person = await w.hire('员工', { departmentId: org.id, sequenceId: a.id, place: '原地点' });
  const transfer = await w.business(
    person.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { sequenceId: b.id, place: '迟到地点' } },
    person.revision,
  );
  const create = async (date: string, fields: Record<string, string>) =>
    w.business(
      person.id,
      { kind: 'org_adjustment', mode: 'direct', effectiveDate: date, fields },
      (await w.getEmployee(person.id)).revision,
    );
  const editRecord = async (id: string, fields: Record<string, string>) => {
    const loaded = await w.request('GET', `/businesses/${id}`);
    const { revision } = (await loaded.json()) as { revision: number };
    const edited = await w.request('PATCH', `/records/${id}`, { ifMatch: revision, body: { fields } });
    expect(edited.status, await edited.clone().text()).toBe(200);
  };
  // 写入顺序：来源（HR 改成人工 X）先于目标生成，来源的改动不命中任何目标，不登记向后传播命令。
  const source = await create('2026-10-08', { remarks: '来源继承序列' });
  await editRecord(source.id, { sequenceId: x.id });
  const target = await create('2026-10-09', { sequenceId: b.id, remarks: '目标显式 S_B' });
  expect((await w.record(target.id, '2026-10-09')).fields.sequenceId).toBe(b.id);
  expect((await run(w.tenant.id)).runs[0]).toMatchObject({ failed: [], errors: [] });
  const records = await w.records(person.id, '2026-10-10');
  expect(records.map((record) => record.id)).toEqual([person.recordId, source.id, target.id, transfer.id]);
  expect(records.find((r) => r.id === source.id)?.fields).toMatchObject({ sequenceId: x.id, place: '原地点' });
  expect(records.find((r) => r.id === target.id)?.fields).toMatchObject({ sequenceId: b.id, place: '原地点' });
  expect(records.find((r) => r.isCurrent)).toMatchObject({
    id: transfer.id,
    effectiveDate: '2026-10-10',
    fields: { sequenceId: b.id, place: '迟到地点' },
  });
  const beforeRetry = await versions(db, w.tenant.id, person.id);
  expect((await run(w.tenant.id)).runs[0]).toMatchObject({ failed: [], errors: [] });
  expect(await versions(db, w.tenant.id, person.id)).toEqual(beforeRetry);
});

it.each([
  { entry: 'direct', chain: false },
  { entry: 'direct', chain: true },
  { entry: 'supplement', chain: false },
  { entry: 'supplement', chain: true },
] as const)('AC-ORG-40 申请最终值是重建输入：$entry / 后接F-007=$chain', async ({ entry, chain }) => {
  const db = database().db;
  const w = await orgPeopleWorld(db, `f036-s3p-application-intent-${uniqueSuffix()}`);
  const org = await w.org('申请部门');
  const person = await w.hire('申请员工', { departmentId: org.id, place: '原地点' });
  const transfer = await w.business(
    person.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { remarks: '仅改备注的迟到调动' } },
    person.revision,
  );
  // 直接方式首版就填“最终 B”（hr-input）；补录方式先建“初稿 A”再由 HR 补录改成“最终 B”（hr-record）。
  const adjustment = await w.business(
    person.id,
    {
      kind: 'org_adjustment',
      mode: 'direct',
      effectiveDate: '2026-10-09',
      fields: { place: entry === 'direct' ? '最终 B' : '初稿 A' },
    },
    (await w.getEmployee(person.id)).revision,
  );
  if (entry === 'supplement') {
    const loaded = await w.request('GET', `/businesses/${adjustment.id}`);
    const { revision } = (await loaded.json()) as { revision: number };
    const edited = await w.request('PATCH', `/records/${adjustment.id}`, {
      ifMatch: revision,
      body: { fields: { place: '最终 B' } },
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
  }
  const ids = [adjustment.id];
  if (chain) {
    const before = new Set((await w.records(person.id, '2026-10-09')).map((r) => r.id));
    const renamed = await w.patchOrg(org, { name: '申请部门改名', effectiveDate: '2026-10-09', addEmployment: true });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    const added = (await w.records(person.id, '2026-10-09')).filter((r) => !before.has(r.id));
    expect(added).toHaveLength(1);
    expect(added[0]!.fields.place).toBe('最终 B');
    ids.push(added[0]!.id);
  }
  expect((await run(w.tenant.id)).runs[0]).toMatchObject({ failed: [], errors: [] });
  const rebuilt = await w.records(person.id, '2026-10-09');
  for (const id of ids)
    expect.soft(rebuilt.find((r) => r.id === id)?.fields, `组织调整 ${id}`).toMatchObject({
      place: '最终 B',
      departmentId: org.id,
      remarks: null,
    });
  expect((await w.records(person.id, '2026-10-10')).find((r) => r.isCurrent)).toMatchObject({
    id: transfer.id,
    effectiveDate: '2026-10-10',
    // L 落在组织调整之后，工作地跟随它的前驱（组织调整的最终值）。
    fields: { remarks: '仅改备注的迟到调动', place: '最终 B' },
  });
});
