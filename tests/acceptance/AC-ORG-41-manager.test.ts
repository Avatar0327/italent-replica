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
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { installApprovalFallbacks } from './AC-APV-support.js';
import { orgPeopleWorld, resultRows } from './AC-ORG-people-support.js';
import { trustedRebuildActor } from './AC-TRF-activation-support.js';
import { uniqueSuffix } from './support/unique.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb();
interface OriginRow {
  kind: string;
  rule: string | null;
  ref: string | null;
  value: unknown;
  recordId: string | null;
  sourceBusinessId: string | null;
  sourceVersionNo: number | null;
  sourceRecordId: string | null;
  matchBefore: unknown;
  reason: string | null;
}
const FORM = 'TenantBase.TransferMultiFormView';
const ACTUAL = '2026-10-10';

async function managerScene(label: string, zhaoHiredOn?: string) {
  const db = database().db;
  const w = await orgPeopleWorld(db, label);
  const origin = await w.org('原部门');
  const a = await w.org('部门 A');
  const market = await w.org('市场部');
  const lounge = await w.org('后勤');
  const [zhou, li, zhao] = [
    await w.hire('老周', { departmentId: lounge.id }),
    await w.hire('老李', { departmentId: lounge.id }),
    await w.hire('老赵', { departmentId: lounge.id }, zhaoHiredOn),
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
  /** 来源行的全部业务列（按写入先后）：锚点断言按精确增量对比，不只看最后一条。 */
  const originsOf = (id: string, field: string) =>
    withTenant(db, w.tenant.id, async (tx) =>
      resultRows<OriginRow>(
        await tx.execute(sql`SELECT origin_kind AS kind, derivation_rule AS rule, reference_id AS ref, value,
            record_id AS "recordId", source_business_id AS "sourceBusinessId", source_version_no AS "sourceVersionNo",
            source_record_id AS "sourceRecordId", match_before AS "matchBefore", reason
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

type Scene = Awaited<ReturnType<typeof managerScene>>;

/** O 上经理的来源行：只追加不改写——动作前的行逐行不变，返回动作新增的行（精确增量，不只看最后一条）。 */
async function addedAnchors(s: Scene, action: () => Promise<unknown>) {
  const before = await s.originsOf(s.o.id, 'preset:directManagerId');
  await action();
  const after = await s.originsOf(s.o.id, 'preset:directManagerId');
  expect(after.slice(0, before.length)).toEqual(before);
  return after.slice(before.length);
}

/** 重建新写的派生锚点：规则、引用（市场部）、值、记录归属齐全；不是任何业务的向后更新，也没有变动前匹配值。 */
const derived = (s: Scene, value: string): OriginRow => ({
  kind: 'derive',
  rule: 'department-manager',
  ref: s.market.id,
  value,
  recordId: s.o.id,
  sourceBusinessId: null,
  sourceVersionNo: null,
  sourceRecordId: null,
  matchBefore: null,
  reason: null,
});

describe('AC-ORG-41 经理成对夹具（S5′，DEC-945 U8 甲）', () => {
  it('前提：O 上按部门带出的经理来自真实入口（T0 的向后更新登记 derive-edit），落地前 O 是部门 A / 老周', async () => {
    const s = await managerScene(`f036-s5p-mgr-pre-${uniqueSuffix()}`);
    expect((await s.read(s.o.id)).fields).toMatchObject({ departmentId: s.a.id, directManagerId: s.zhou.id });
    // 基线没有 #4 的 derive 写入口，以 T0 的 #6 derive-edit 作锚点（§6.5.3，DEC-1134）：T0 写的那条值是老周、引用部门 A。
    const t0Anchor = (await s.originsOf(s.o.id, 'preset:directManagerId')).find(
      (row) => row.sourceBusinessId === s.t0.id && row.kind === 'derive-edit',
    );
    expect(t0Anchor).toEqual({
      kind: 'derive-edit',
      rule: 'department-manager',
      ref: s.a.id,
      value: s.zhou.id,
      recordId: s.o.id,
      sourceBusinessId: s.t0.id,
      sourceVersionNo: 1,
      sourceRecordId: null,
      matchBefore: null,
      reason: null,
    });
    expect((await s.read(s.b.id)).fields).toMatchObject({ departmentId: s.a.id, directManagerId: s.zhou.id });
  });

  it('夹具一：负责人改成老赵在 L 落地之前（生效日晚于 O、不晚于 a）：O 的经理是老赵，B 的经理是 L 的值老李', async () => {
    const s = await managerScene(`f036-s5p-mgr-one-${uniqueSuffix()}`);
    await s.handOver();
    const added = await addedAnchors(s, async () => expect(await s.land()).toMatchObject({ failed: [], errors: [] }));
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
    // 恰好新增一条派生锚点，落在 O 上。
    expect(added).toEqual([derived(s, s.zhao.id)]);
  });

  it('夹具二：负责人改成老赵在 L 落地之后：O 的经理仍是落地时的老李，同样追加 derive 锚点', async () => {
    const s = await managerScene(`f036-s5p-mgr-two-${uniqueSuffix()}`);
    const added = await addedAnchors(s, async () => expect(await s.land()).toMatchObject({ failed: [], errors: [] }));
    // 落地之后改负责人不再触发重建：不新增锚点，老赵不会补写。
    expect(await addedAnchors(s, s.handOver)).toEqual([]);
    expect((await s.read(s.late.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
    expect((await s.read(s.b.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
    expect((await s.read(s.o.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
    expect(added).toEqual([derived(s, s.li.id)]);
  });

  it('老赵在 O 生效日未在职（10-09 入职）：O 保留原经理老周，零新增锚点；B 仍取 L 的值', async () => {
    const s = await managerScene(`f036-s5p-mgr-absent-${uniqueSuffix()}`, '2026-10-09');
    await s.handOver();
    const added = await addedAnchors(s, async () => expect(await s.land()).toMatchObject({ failed: [], errors: [] }));
    expect(added).toEqual([]);
    expect((await s.read(s.o.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.zhou.id });
    expect((await s.read(s.b.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
  });
});

describe('AC-ORG-41 经理成对夹具：第二笔迟到在两轮之间改配置之后落地（S6′）', () => {
  it('夹具二的两轮之间负责人改成老赵：第二轮不重读配置，O 的经理、载荷版本数、来源行数与第一轮之后一致', async () => {
    const s = await managerScene(`f036-s6p-mgr-rounds-${uniqueSuffix()}`);
    // 第二笔迟到 L2（计划日 10-04）：与部门、经理无关的申请单，批准前不是前驱（§6.3），批准入口落地。
    await installApprovalFallbacks(database().db, s.w.tenant.id, s.w.user.id);
    s.w.setNow('2026-10-06T01:00:00Z');
    const draft = await s.w.business(
      s.person.id,
      { kind: 'transfer', mode: 'application', effectiveDate: '2026-10-04', fields: { place: '第二笔地点' } },
      (await s.w.getEmployee(s.person.id)).revision,
    );
    const submitted = await s.w.request('POST', `/businesses/${draft.id}/submit`, {
      ifMatch: draft.revision,
      body: {},
    });
    expect(submitted.status, await submitted.clone().text()).toBe(200);
    const footprint = async () =>
      withTenant(database().db, s.w.tenant.id, async (tx) =>
        resultRows<{ versions: string }>(
          await tx.execute(sql`SELECT count(*) AS versions FROM employment_payload_versions
            WHERE tenant_id=${s.w.tenant.id} AND business_id=${s.o.id}`),
        ).map(({ versions }) => Number(versions)),
      );
    // 第一轮：定时任务落地 L，O 的经理按此刻配置取老李。
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });
    const first = { rows: await s.originsOf(s.o.id, 'preset:directManagerId'), versions: await footprint() };
    expect((await s.read(s.o.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
    // 两轮之间：市场部负责人改成老赵（10-09 生效，早于第二轮执行时刻）。
    await s.handOver();
    const service = await import('../../apps/api/src/modules/employment/transitions.js');
    const current = (await (await s.w.request('GET', `/businesses/${draft.id}`)).json()) as { revision: number };
    const approved = await service.runEmploymentTransition(
      database().db,
      {
        tenantId: s.w.tenant.id,
        userId: s.w.user.id,
        timezone: s.w.tenant.timezone,
        now: new Date(`${ACTUAL}T02:00:00Z`),
        commandId: randomUUID(),
        expectedRevision: current.revision,
      },
      { id: draft.id, action: 'approve', approvalRebuildActor: async () => trustedRebuildActor },
    );
    expect(approved.status).toBe(200);
    // 第二轮确实发生：L2 真的批准并落地（跳过这一步的实现会停在 in_review / approved），工作地是它自己的值。
    const landed = (await (await s.w.request('GET', `/businesses/${draft.id}`)).json()) as {
      status: string;
      fields: Record<string, unknown>;
    };
    expect(landed.status).toBe('effective');
    expect(landed.fields).toMatchObject({ place: '第二笔地点', departmentId: s.market.id, directManagerId: s.li.id });
    // 第二轮：O 的部门没变，经理保持第一轮的老李，不取老赵；不新增来源行与载荷版本。
    expect((await s.read(s.o.id)).fields).toMatchObject({ departmentId: s.market.id, directManagerId: s.li.id });
    expect(await s.originsOf(s.o.id, 'preset:directManagerId')).toEqual(first.rows);
    expect(await footprint()).toEqual(first.versions);
  });
});
