/**
 * AC-ORG-41（F-036 S5′，DEC-945 U8 的经理成对夹具）：迟到调动 L 调入市场部，区间内的独立业务 B 被值匹配换成市场部，
 * B 之后的组织调整 O 重建后部门第一次变成市场部，O 上按部门带出的经理按“重建当刻”（本次落地的实际执行日）的配置取。
 * 市场部负责人原是老李，HR 改成老赵并选择“不调整员工的直线经理”（组织负责人变更不联动员工经理）：
 * 夹具一改在 L 落地之前、夹具二改在 L 落地之后；L 由定时任务落地（真实入口）。
 *
 * O 上经理的派生来源行由真实入口写出：更早的调动 T0（多表单、自动带出经理）在 10-03 生效，
 * 向后更新把已存在的 O 的部门、经理一并换成 T0 的值，并按 §4.4.2 #6 登记 `derive-edit (department-manager, 部门 A)`。
 */
import { runEmploymentActivations } from '@italent/api';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { orgPeopleWorld, resultRows } from './AC-ORG-people-support.js';
import { uniqueSuffix } from './support/unique.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb();
const FORM = 'TenantBase.TransferMultiFormView';
const ACTUAL = '2026-10-10';

async function managerScene(label: string) {
  const db = database().db;
  const w = await orgPeopleWorld(db, label);
  const origin = await w.org('原部门');
  const a = await w.org('部门 A');
  const market = await w.org('市场部');
  const lounge = await w.org('后勤');
  const [zhou, li, zhao] = [
    await w.hire('老周', { departmentId: lounge.id }),
    await w.hire('老李', { departmentId: lounge.id }),
    await w.hire('老赵', { departmentId: lounge.id }),
  ];
  const headA = await w.patchOrg(a, { personInChargeId: zhou.id, effectiveDate: '2026-10-01' });
  expect(headA.status, await headA.clone().text()).toBe(200);
  const headM = await w.patchOrg(market, { personInChargeId: li.id, effectiveDate: '2026-10-01' });
  expect(headM.status, await headM.clone().text()).toBe(200);
  const marketHead = (await headM.json()) as { id: string; revision: number };

  const person = await w.hire('调动员工', { departmentId: origin.id });
  const revision = async () => (await w.getEmployee(person.id)).revision;
  // O（10-07）：改名联动生成的组织调整，此时复制的是 H（原部门、没有经理）。
  const renamed = await w.patchOrg(origin, { name: '原部门改名', effectiveDate: '2026-10-07', addEmployment: true });
  expect(renamed.status, await renamed.clone().text()).toBe(200);
  const o = (await w.employmentRecords(person.id, '2026-10-12')).find((r) => r.kind === 'org_adjustment')!;
  // T0（10-03）：调入部门 A，经理带出老周；向后更新把 O 一并换成 A / 老周并登记 derive-edit。
  w.setNow('2026-10-03T01:00:00Z');
  const t0 = await w.business(
    person.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-03', formId: FORM, fields: { departmentId: a.id } },
    await revision(),
  );
  // L：计划日 10-05 的调动，调入市场部，经理按部门带出（老李）；定时任务 10-10 才执行。
  const late = await w.business(
    person.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-05',
      formId: FORM,
      fields: { departmentId: market.id },
    },
    await revision(),
  );
  // B（10-06）：独立业务，部门仍写 A、改工作地，经理按 A 带出老周，部门、经理都等于 L 的变动前值。
  w.setNow('2026-10-06T01:00:00Z');
  const b = await w.business(
    person.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-06',
      formId: FORM,
      fields: { departmentId: a.id, place: 'B 地点' },
    },
    await revision(),
  );
  const read = (id: string) => w.record(id, '2026-10-12');
  const originsOf = (id: string, field: string) =>
    withTenant(db, w.tenant.id, async (tx) =>
      resultRows<{ kind: string; rule: string | null; ref: string | null; value: unknown }>(
        await tx.execute(sql`SELECT origin_kind AS kind, derivation_rule AS rule, reference_id AS ref, value
          FROM employment_field_origins WHERE tenant_id=${w.tenant.id} AND business_id=${id} AND field_code=${field}
          ORDER BY seq`),
      ),
    );
  /** HR 把市场部负责人改成老赵（生效日 10-09，晚于 O 的 10-07、不晚于 a=10-10）；组织变更不联动员工经理。 */
  const handOver = async () => {
    const changed = await w.patchOrg(marketHead, { personInChargeId: zhao.id, effectiveDate: '2026-10-09' });
    expect(changed.status, await changed.clone().text()).toBe(200);
  };
  const land = async () =>
    (
      await runEmploymentActivations(
        db,
        cmd(),
        { tenantId: w.tenant.id },
        { clock: () => new Date(`${ACTUAL}T01:00:00Z`) },
      )
    ).runs[0]!;
  return { w, market, a, zhou, li, zhao, person, late, o, t0, b, read, originsOf, handOver, land };
}

describe('AC-ORG-41 经理成对夹具（S5′，DEC-945 U8 甲）', () => {
  it('前提：O 上按部门带出的经理来自真实入口（T0 的向后更新登记 derive-edit），落地前 O 是部门 A / 老周', async () => {
    const s = await managerScene(`f036-s5p-mgr-pre-${uniqueSuffix()}`);
    expect((await s.read(s.o.id)).fields).toMatchObject({ departmentId: s.a.id, directManagerId: s.zhou.id });
    expect((await s.originsOf(s.o.id, 'preset:directManagerId')).at(-1)).toEqual({
      kind: 'derive-edit',
      rule: 'department-manager',
      ref: s.a.id,
      value: s.zhou.id,
    });
    expect((await s.read(s.b.id)).fields).toMatchObject({ departmentId: s.a.id, directManagerId: s.zhou.id });
  });

  it('夹具一：负责人改成老赵在 L 落地之前（生效日晚于 O、不晚于 a）：O 的经理是老赵，B 的经理是 L 的值老李', async () => {
    const s = await managerScene(`f036-s5p-mgr-one-${uniqueSuffix()}`);
    await s.handOver();
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });
    expect((await s.read(s.late.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
    // B：值匹配把部门、经理换成 L 的值；不重新按部门带出（带出会得到老赵）。
    expect((await s.read(s.b.id)).fields).toMatchObject({
      departmentId: s.market.id,
      directManagerId: s.li.id,
      place: 'B 地点',
    });
    // O：部门第一次变成市场部，经理按重建当刻（a=10-10）的配置取老赵，而不是 O 生效日（10-07）当天的老李。
    for (const [field, value] of [
      ['departmentId', s.market.id],
      ['directManagerId', s.zhao.id],
    ] as const)
      expect.soft((await s.read(s.o.id)).fields[field], field).toBe(value);
    expect((await s.originsOf(s.o.id, 'preset:directManagerId')).at(-1)).toEqual({
      kind: 'derive',
      rule: 'department-manager',
      ref: s.market.id,
      value: s.zhao.id,
    });
  });

  it('夹具二：负责人改成老赵在 L 落地之后：O 的经理仍是落地时的老李，同样追加 derive 锚点', async () => {
    const s = await managerScene(`f036-s5p-mgr-two-${uniqueSuffix()}`);
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });
    await s.handOver();
    expect((await s.read(s.late.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
    expect((await s.read(s.b.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
    expect((await s.read(s.o.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
    expect((await s.originsOf(s.o.id, 'preset:directManagerId')).at(-1)).toEqual({
      kind: 'derive',
      rule: 'department-manager',
      ref: s.market.id,
      value: s.li.id,
    });
  });
});
