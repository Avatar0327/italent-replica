/**
 * AC-TRF-68（F-036 S5′ 第 2 轮 P2-4，设计 §6.6、§6.9）：向后更新目标的上限（1000）按“已落地的独立业务 + 在途候选”合计。
 * 超限与区间内记录超限同一口径：记 REBUILD_REQUIRED（truncated: true），审批照常完成，零写入——不是裸的 PAYLOAD_TOO_LARGE
 * 让审批整体失败。在途候选由真实草稿批量复制出 999 条（保留约束，同员工同周期）。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { publicReceipt, traceOf } from './AC-TRF-68-receipt-support.js';
import { operatorScene, ruleFailure } from './AC-TRF-73-support.js';

const database = useTestDb();

/** 业务 ID 排序的两端（uuid 按字节比较）：隐藏候选放在最前 / 最后，固定它与“前 1001 条”截断边界的相对位置。 */
const FIRST_ID = '00000000-0000-4000-8000-000000000000';
const LAST_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

/**
 * 复制真实草稿的最新载荷版本与最新状态事件 `count` 份（独立业务 ID，其余列原样保留）。
 * `ids` 指定各份的业务 ID（排序位置）；`departmentId` 把副本的部门改成另一个部门（受限角色看不到的候选）。
 */
async function cloneDraft(
  db: ReturnType<typeof database>['db'],
  tenantId: string,
  draftId: string,
  count: number,
  options: { ids?: readonly string[]; departmentId?: string } = {},
) {
  const copies = JSON.stringify(
    Array.from({ length: count }, (_, n) => ({
      b: options.ids?.[n] ?? randomUUID(),
      p: randomUUID(),
      e: randomUUID(),
      n: n + (options.ids ? 500000 : 0),
    })),
  );
  const department = options.departmentId ? sql`, 'department_id', ${options.departmentId}::uuid` : sql``;
  const rows = sql`jsonb_to_recordset(${copies}::jsonb) AS c(b uuid, p uuid, e uuid, n int)`;
  await withTenant(db, tenantId, async (tx) => {
    const insert = (table: string, source: ReturnType<typeof sql>, replacements: ReturnType<typeof sql>) =>
      tx.execute(sql`INSERT INTO ${sql.identifier(table)}
        SELECT (jsonb_populate_record(NULL::${sql.identifier(table)}, to_jsonb(s) || ${replacements})).*
        FROM (${source}) s CROSS JOIN ${rows}`);
    await insert(
      'employment_business_objects',
      sql`SELECT * FROM employment_business_objects WHERE tenant_id=${tenantId} AND id=${draftId}::uuid`,
      sql`jsonb_build_object('id', c.b)`,
    );
    await insert(
      'employment_payload_versions',
      sql`SELECT * FROM employment_payload_versions WHERE tenant_id=${tenantId} AND business_id=${draftId}::uuid
        ORDER BY version_no DESC LIMIT 1`,
      sql`jsonb_build_object('id', c.p, 'business_id', c.b${department})`,
    );
    await insert(
      'employment_state_events',
      sql`SELECT * FROM employment_state_events WHERE tenant_id=${tenantId} AND business_id=${draftId}::uuid
        ORDER BY event_no DESC LIMIT 1`,
      sql`jsonb_build_object('id', c.e, 'business_id', c.b, 'payload_version_id', c.p,
        'event_seq', 1000000 + c.n)`,
    );
  });
}

it('AC-TRF-68 已落地 1 + 在途 1000 超过上限 1000：审批完成，记 REBUILD_REQUIRED（truncated），零写入', async () => {
  const db = database().db;
  const x = await operatorScene(db, 'f036-s5p-68-limit-over', true, false, true, true);
  await cloneDraft(db, x.w.tenant.id, x.inflight.id!, 999);
  const before = await x.state();
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  expect(await x.business()).toMatchObject({
    status: 'approved',
    record: null,
    activation: { status: 'failed', failureCount: 1, failureReason: 'REBUILD_REQUIRED' },
  });
  expect(await x.failures()).toEqual([
    { trigger: 'approval', reason: 'REBUILD_REQUIRED', detail: expect.objectContaining({ truncated: true }) },
  ]);
  expect(await x.state()).toEqual(before);
  expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.from });
  expect(await x.audits()).toEqual([]);
});

type Scene = Awaited<ReturnType<typeof operatorScene>>;
const FIELD = 'REBUILD_FIELD_WRITE_DENIED';
const scene = (label: string) => operatorScene(database().db, label, true, false, true, true);

/**
 * 受限操作人的公开回执：审批同意（入口放行、命令内按受限权限复核）→ HR 在同样受限的权限下重试。
 * 取 HR 重试的响应体、申请详情里的失败状态（受限角色经读取入口读到的）、目标是否零写入。
 * 两侧夹具（未超 / 超上限）这些值必须逐字相同，所以各处只用字面量断言（review r4 P3）。
 */
async function receiptOf(x: Scene, restrictBy: (x: Scene) => void, readerScope: readonly string[]) {
  const before = await x.state();
  restrictBy(x);
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  restrictBy(x);
  const retried = await x.retry();
  const retriedBody = (await retried.json()) as { status: string; activation: unknown };
  x.restrict(readerScope, { currentEmployment: false, entry: true });
  const detail = await x.read(`/businesses/${x.application.id}`);
  return {
    retryStatus: retried.status,
    retry: { status: retriedBody.status, activation: retriedBody.activation },
    detailStatus: detail.status,
    detailActivation: ((await detail.json()) as { activation: unknown }).activation,
    failures: await x.failures(),
    unchanged: JSON.stringify(await x.state()) === JSON.stringify(before),
    inflight: (await x.w.business(x.inflight.id!)).fields.departmentId === x.from,
    audits: await x.audits(),
  };
}

const failedActivation = { status: 'failed', failureCount: 2, failureReason: 'RULE_REJECTED' };
const rejected = (code: string) => ({
  retryStatus: 200,
  retry: { status: 'approved', activation: expect.objectContaining(failedActivation) },
  detailStatus: 200,
  detailActivation: expect.objectContaining(failedActivation),
  failures: [ruleFailure(code), ruleFailure(code, 'retry')],
  unchanged: true,
  inflight: true,
  audits: [],
});

// DEC-1158（review r3 P2-1 的第二版）：受限角色范围外且值命中的在途草稿不是目标，不论合计是否超过上限，
// 公开回执都与“没有这些草稿”逐字一致（L 照常生效），也不会因为范围外草稿的数量变成 REBUILD_REQUIRED。
// 临界值取真实边界：已落地 1 + 在途 (1 + 998) = 1000（未超），再多一条 = 1001（超）。
it.each([
  ['1000（未超上限）', 998],
  ['1001（超上限）', 999],
])(
  'AC-TRF-68 受限角色范围外命中草稿：合计 %s，全部回执与没有这些草稿逐字一致，目标零写入',
  async (_side, clones) => {
    const db = database().db;
    const bare = await operatorScene(db, `f640-r3-limit-bare-${clones}`, true, false, 'none', true);
    const bareReceipt = await publicReceipt(bare, `f640-r3-limit-bare-${clones}`);
    const x = await scene(`f640-r3-limit-pair-${clones}`);
    await cloneDraft(db, x.w.tenant.id, x.inflight.id!, clones);
    const trace = await traceOf(db, x, x.inflight.id!);
    expect(await publicReceipt(x, `f640-r3-limit-pair-${clones}`)).toEqual(bareReceipt);
    expect(await x.business()).toMatchObject({ status: 'effective', activation: null });
    expect(await x.failures()).toEqual([]);
    expect((await x.w.business(x.inflight.id!)).fields.departmentId).toBe(x.from);
    expect(await traceOf(db, x, x.inflight.id!)).toEqual(trace);
  },
  240_000,
);

// F-640 ①：授权样本补字段写权。范围都可见、只缺部门字段写权：上限两侧回执相同，不能因超限变成 REBUILD_REQUIRED。
it.each([
  ['1000（未超上限）', 998],
  ['1001（超上限）', 999],
])('AC-TRF-68 仅缺字段写权：合计 %s，同一权限失败回执，目标零写入（F-640 ①）', async (_side, clones) => {
  const db = database().db;
  const x = await scene(`f036-f640-1-field-${clones}`);
  await cloneDraft(db, x.w.tenant.id, x.inflight.id!, clones);
  const restrictBy = (s: Scene) => s.restrict([s.from, s.to], { writePlace: false, deniedField: 'departmentId' });
  expect(await receiptOf(x, restrictBy, [x.from, x.to])).toEqual(rejected(FIELD));
});

// F-640 ①→第 2 轮 P2-1：隐藏候选不是目标，排在哪里都不改变回执。1000 个可见目标 + 已落地 1 + 在途 1 已超上限，
// 这时隐藏的不命中草稿无论排在候选最前还是最后，回执都是同一个超限回执（REBUILD_REQUIRED，truncated），而不是权限失败。
it.each([
  ['排在最前（样本内）', FIRST_ID],
  ['排在最后（超出前 1001 条的样本）', LAST_ID],
])(
  'AC-TRF-68 超限且有隐藏候选%s：超限回执不受隐藏草稿影响，目标零写入（F-640 第 2 轮 P2-1）',
  async (_position, hiddenId) => {
    const db = database().db;
    const x = await scene(`f036-f640-1-hidden-${hiddenId.slice(0, 2)}`);
    await cloneDraft(db, x.w.tenant.id, x.inflight.id!, 1000);
    await cloneDraft(db, x.w.tenant.id, x.inflight.id!, 1, {
      ids: [hiddenId],
      departmentId: await x.w.org('隐藏部门'),
    });
    // 只按部门收窄（不含“员工当前所在组织”那一项），隐藏部门里的候选才真的不可见。
    const restrictBy = (s: Scene) => s.restrict([s.from, s.to], { currentEmployment: false });
    const receipt = await receiptOf(x, restrictBy, [x.from, x.to]);
    const truncated = (trigger: 'approval' | 'retry') => ({
      trigger,
      reason: 'REBUILD_REQUIRED',
      detail: expect.objectContaining({ truncated: true }),
    });
    expect(receipt).toMatchObject({
      retryStatus: 200,
      failures: [truncated('approval'), truncated('retry')],
      unchanged: true,
      inflight: true,
      audits: [],
    });
  },
  120_000,
);

// 已确认有权的操作人（范围、字段写权都具备）：超限仍记 REBUILD_REQUIRED（truncated），HR 重试同口径，零写入。
it('AC-TRF-68 有权操作人超限：HR 重试同样记 REBUILD_REQUIRED（truncated: true），零写入', async () => {
  const db = database().db;
  const x = await scene('f036-f640-1-authorized');
  await cloneDraft(db, x.w.tenant.id, x.inflight.id!, 999);
  const before = await x.state();
  x.restrict([x.from, x.to]);
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  x.restrict([x.from, x.to]);
  expect((await x.retry()).status).toBe(200);
  expect(await x.failures()).toEqual([
    { trigger: 'approval', reason: 'REBUILD_REQUIRED', detail: expect.objectContaining({ truncated: true }) },
    { trigger: 'retry', reason: 'REBUILD_REQUIRED', detail: expect.objectContaining({ truncated: true }) },
  ]);
  expect(await x.state()).toEqual(before);
});

// F-640 第 2 轮 P2-1：上限按“实际被值匹配并通过授权的目标”计。不命中的隐藏草稿不是目标：HR 对 1000 个可见、可写目标
// 本来就能正常落地；只多一张部门在范围外且不命中的草稿（候选总数 1001），公开结果必须仍是正常生效，
// 不能因为这张草稿记 RULE_REJECTED 或 REBUILD_REQUIRED，隐藏草稿零写入。
it('AC-TRF-68 1000 个可见目标 + 一张范围外且不命中的草稿：仍正常生效，不因隐藏草稿改变回执（F-640 第 2 轮 P2-1）', async () => {
  const db = database().db;
  const x = await scene('f640-r2-1-hidden');
  await cloneDraft(db, x.w.tenant.id, x.inflight.id!, 998); // 已落地 1 + 在途 1 + 998 = 1000，全部可见、可写
  const hiddenId = '00000000-0000-4000-8000-000000000001';
  // 部门是隐藏部门，不等于 L 的变动前值：值匹配不命中，不是目标；候选总数变成 1001。
  const hiddenDepartment = await x.w.org('隐藏部门');
  await cloneDraft(db, x.w.tenant.id, x.inflight.id!, 1, { ids: [hiddenId], departmentId: hiddenDepartment });
  x.restrict([x.from, x.to], { currentEmployment: false });
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  expect(await x.failures()).toEqual([]);
  expect(await x.business()).toMatchObject({ status: 'effective', activation: null });
  expect((await x.w.business(hiddenId)).fields.departmentId, '隐藏草稿零写入').toBe(hiddenDepartment);
  const versions = await withTenant(db, x.w.tenant.id, async (tx) =>
    resultRows<{ n: number }>(
      await tx.execute(
        sql`SELECT count(*)::int AS n FROM employment_payload_versions WHERE business_id=${hiddenId}::uuid`,
      ),
    ),
  );
  expect(versions[0]!.n).toBe(1);
}, 240_000);

// F-640 第 2 轮 P2-2：超限分支与正常规划共用“实际目标的写前部门、写后部门、实际写字段”。
// ① 只缺备注写权：备注不在传播清单里，不会写到目标上，不能因此误记 REBUILD_FIELD_WRITE_DENIED。
it('AC-TRF-68 超限且仅缺备注写权：备注不传播，仍是超限回执 REBUILD_REQUIRED（truncated），不误拒有权 HR', async () => {
  const db = database().db;
  const x = await scene('f640-r2-2-remarks');
  await cloneDraft(db, x.w.tenant.id, x.inflight.id!, 999);
  const before = await x.state();
  const restrictBy = (s: Scene) => s.restrict([s.from, s.to], { writePlace: false, deniedField: 'remarks' });
  restrictBy(x);
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  expect(await x.failures()).toEqual([
    { trigger: 'approval', reason: 'REBUILD_REQUIRED', detail: expect.objectContaining({ truncated: true }) },
  ]);
  expect(await x.state()).toEqual(before);
}, 120_000);

// ② 写后部门不可见：只看得到候选当前所在部门（调出部门），看不到改后的部门（调入部门）。写前或写后任一部门不可见，
// 候选都不是目标（DEC-1158）：上限两侧回执相同，L 照常生效，在途草稿没被移走。
it.each([
  ['1000（未超上限）', 998],
  ['1001（超上限）', 999],
])(
  'AC-TRF-68 写后部门不在范围内：合计 %s，候选不是目标，L 照常生效，目标零写入（F-640 第 2 轮 P2-2、DEC-1158）',
  async (_side, clones) => {
    const db = database().db;
    const x = await scene(`f640-r2-2-after-${clones}`);
    await cloneDraft(db, x.w.tenant.id, x.inflight.id!, clones);
    x.restrict([x.from], { currentEmployment: false });
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    expect(await x.failures()).toEqual([]);
    expect(await x.business()).toMatchObject({ status: 'effective', activation: null });
    expect((await x.w.business(x.inflight.id!)).fields.departmentId).toBe(x.from);
  },
  240_000,
);
