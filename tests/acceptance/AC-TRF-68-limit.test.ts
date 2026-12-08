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

/** 复制真实草稿的最新载荷版本与最新状态事件 `count` 份（独立业务 ID，其余列原样保留）。 */
async function cloneDraft(db: ReturnType<typeof database>['db'], tenantId: string, draftId: string, count: number) {
  const copies = JSON.stringify(
    Array.from({ length: count }, (_, n) => ({ b: randomUUID(), p: randomUUID(), e: randomUUID(), n })),
  );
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
      sql`jsonb_build_object('id', c.p, 'business_id', c.b)`,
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

// review r3 P2-1（DEC-1016）：候选上限不得在目标授权之前改变公开回执——受限角色在上限两侧都得到同一权限回执。
it.each([
  ['未超上限', 0],
  ['超上限（已落地 1 + 在途 1000）', 999],
])(
  'AC-TRF-68 受限角色看不到在途候选：%s，审批与 HR 重试回执一致（RULE_REJECTED），目标零写入',
  async (_side, clones) => {
    const db = database().db;
    const x = await operatorScene(db, `f036-s5p-68-limit-restricted-${clones}`, true, false, true, true);
    if (clones) await cloneDraft(db, x.w.tenant.id, x.inflight.id!, clones);
    const before = await x.state();
    x.restrict([x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    x.restrict([x.to]);
    expect((await x.retry()).status).toBe(200);
    expect(await x.business()).toMatchObject({
      status: 'approved',
      record: null,
      activation: { status: 'failed', failureCount: 2, failureReason: 'RULE_REJECTED' },
    });
    expect(await x.failures()).toEqual([
      ruleFailure('LINKED_RECORD_OUT_OF_SCOPE'),
      ruleFailure('LINKED_RECORD_OUT_OF_SCOPE', 'retry'),
    ]);
    expect(await x.state()).toEqual(before);
    expect((await x.w.business(x.inflight.id!)).fields).toMatchObject({ departmentId: x.from });
    expect(await x.audits()).toEqual([]);
  },
);
