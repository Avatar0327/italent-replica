/**
 * F-036 S5′ 迟到触发值匹配向后更新的共用场景（AC-TRF-67 / 68 / 69、AC-ORG-44）。
 * 销售部（老王）→ 市场部（老李）的迟到调动 L：计划日 10-05、10-01 提交，10-12 由定时任务落地；
 * 区间内的独立业务、在途申请都由真实入口建立。
 */
import { runEmploymentActivations } from '@italent/api';
import { sql, withTenant, type Db } from '@italent/db';
import { expect } from 'vitest';
import { orgPeopleWorld, resultRows } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';

export const MULTI_FORM = 'TenantBase.TransferMultiFormView';
export const ACTUAL = '2026-10-12';

/** 向后更新与超编警告写入的 outbox 事件（meta 随事件保存）。 */
export const lateEvents = (db: Db, tenantId: string, like: string) =>
  withTenant(db, tenantId, async (tx) =>
    resultRows<{ eventType: string; objectId: string; payload: { meta?: Record<string, unknown> } }>(
      await tx.execute(sql`SELECT event_type AS "eventType", object_id AS "objectId", payload
        FROM employment_outbox WHERE tenant_id=${tenantId} AND event_type LIKE ${like} ORDER BY created_at, id`),
    ),
  );

export type LateWorld = Awaited<ReturnType<typeof orgPeopleWorld>>;

/** 业务（记录）当前的修订号：PATCH /records/:id 的 If-Match 取它（记录读模型不带修订号）。 */
export async function businessRevision(w: LateWorld, id: string): Promise<number> {
  const loaded = await w.request('GET', `/businesses/${id}`);
  expect(loaded.status, await loaded.clone().text()).toBe(200);
  return ((await loaded.json()) as { revision: number }).revision;
}

export async function lateScene(db: Db, label: string, options: { jobs?: boolean | 'post-only' } = {}) {
  const w = await orgPeopleWorld(db, label);
  const [sales, market, rd, lounge] = [
    await w.org('销售部'),
    await w.org('市场部'),
    await w.org('研发部'),
    await w.org('后勤'),
  ];
  const [wang, li, zhao] = [
    await w.hire('老王', { departmentId: lounge.id }),
    await w.hire('老李', { departmentId: lounge.id }),
    await w.hire('老赵', { departmentId: lounge.id }),
  ];
  for (const [org, head] of [
    [sales, wang],
    [market, li],
    [rd, zhao],
  ] as const) {
    const changed = await w.patchOrg(org, { personInChargeId: head.id, effectiveDate: '2026-10-01' });
    expect(changed.status, await changed.clone().text()).toBe(200);
  }
  // jobs：职务 + 两个职位（P 属销售部、Q 属市场部），员工原任职挂在 P 上（本人调动 A/P → B/Q 场景）。
  const jobs = options.jobs
    ? await (async () => {
        const [seqA, seqB, seqC] = [
          await w.job('sequences', '序列 A'),
          await w.job('sequences', '序列 B'),
          await w.job('sequences', '序列 C'),
        ];
        const post = await w.job('posts', '职务', { sequenceId: seqA.id });
        const postY = await w.job('posts', '职务 Y', { sequenceId: seqB.id });
        return {
          post: post.id,
          postY: postY.id,
          seqA: seqA.id,
          seqB: seqB.id,
          seqC: seqC.id,
          p: (await w.job('positions', '职位 P', { orgId: sales.id, postId: post.id })).id,
          q: (await w.job('positions', '职位 Q', { orgId: market.id, postId: post.id })).id,
        };
      })()
    : undefined;
  const person = await w.hire('员工', {
    departmentId: sales.id,
    directManagerId: wang.id,
    place: '原地点',
    ...(jobs ? { postId: jobs.post, ...(options.jobs === 'post-only' ? {} : { positionId: jobs.p }) } : {}),
  });
  const revision = async () => (await w.getEmployee(person.id)).revision;
  /** 在 `at` 当天（租户时钟）提交一笔直接调动；默认带出部门负责人（多表单）。 */
  const transfer = async (
    effectiveDate: string,
    fields: Record<string, unknown>,
    formId: string | undefined = undefined,
    clock = effectiveDate,
  ) => {
    w.setNow(`${clock}T01:00:00Z`);
    return w.business(
      person.id,
      { kind: 'transfer', mode: 'direct', effectiveDate, fields, ...(formId ? { formId } : {}) },
      await revision(),
    );
  };
  /** L：计划日 10-05，提交时钟 10-01（未来生效，等定时任务）。 */
  const lateTransfer = async (fields: Record<string, unknown> = { departmentId: market.id }) => {
    w.setNow('2026-10-01T01:00:00Z');
    return w.business(
      person.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields, formId: MULTI_FORM },
      await revision(),
    );
  };
  const land = async (at = ACTUAL) =>
    (await runEmploymentActivations(db, cmd(), { tenantId: w.tenant.id }, { clock: () => new Date(`${at}T01:00:00Z`) }))
      .runs[0]!;
  const fieldsOf = async (id: string) => (await w.record(id, '2026-10-15')).fields;
  const events = (like: string) => lateEvents(db, w.tenant.id, like);
  return {
    w,
    jobs,
    sales,
    market,
    rd,
    wang,
    li,
    zhao,
    person,
    revision,
    transfer,
    lateTransfer,
    land,
    fieldsOf,
    events,
  };
}

export type LateScene = Awaited<ReturnType<typeof lateScene>>;
