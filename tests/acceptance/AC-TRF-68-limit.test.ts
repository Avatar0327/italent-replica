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
const SCOPE = 'LINKED_RECORD_OUT_OF_SCOPE';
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

// review r3 P2-1（DEC-1016）、r4 P3：候选上限不得在目标授权之前改变公开回执——受限角色在上限两侧都得到同一权限回执。
// 临界值取真实边界：已落地 1 + 在途 (1 + 998) = 1000（未超），再多一条 = 1001（超）。
it.each([
  ['1000（未超上限）', 998],
  ['1001（超上限）', 999],
])('AC-TRF-68 受限角色看不到在途候选：合计 %s，审批与 HR 重试回执、受限详情一致，目标零写入', async (_side, clones) => {
  const db = database().db;
  const x = await scene(`f036-s5p-68-limit-restricted-${clones}`);
  await cloneDraft(db, x.w.tenant.id, x.inflight.id!, clones);
  expect(await receiptOf(x, (s) => s.restrict([s.to]), [x.to])).toEqual(rejected(SCOPE));
});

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

// F-640 ①：样本覆盖整个候选集。隐藏候选（部门在受限范围之外）排在前 1001 条之内或之外，回执不能不同。
it.each([
  ['排在最前（样本内）', FIRST_ID],
  ['排在最后（超出前 1001 条的样本）', LAST_ID],
])('AC-TRF-68 超限且有隐藏候选%s：同一权限失败回执，目标零写入（F-640 ①）', async (_position, hiddenId) => {
  const db = database().db;
  const x = await scene(`f036-f640-1-hidden-${hiddenId.slice(0, 2)}`);
  await cloneDraft(db, x.w.tenant.id, x.inflight.id!, 1000);
  await cloneDraft(db, x.w.tenant.id, x.inflight.id!, 1, { ids: [hiddenId], departmentId: await x.w.org('隐藏部门') });
  // 只按部门收窄（不含“员工当前所在组织”那一项），隐藏部门里的候选才真的不可见。
  const restrictBy = (s: Scene) => s.restrict([s.from, s.to], { currentEmployment: false });
  expect(await receiptOf(x, restrictBy, [x.from, x.to])).toEqual(rejected(SCOPE));
});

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
