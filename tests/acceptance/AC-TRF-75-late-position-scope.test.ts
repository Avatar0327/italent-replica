/**
 * AC-TRF-75（F-036 S5′ 合并审查 m1 P2，DEC-1016 / DEC-975，设计 §6.6）：
 * 本人调动 L 的职位覆盖因部门适用性在落地时回落为空后，传播命令的参与字段按折叠后的有效来源计算，
 * 目标规划与传播台账共用同一份变更集；回落的旧覆盖不再带着职位进入传播。
 *
 * 场景：员工原任职与 L 都在部门 A、职位均为 P，L 建单显式填入 P；L 审批前 P 改属范围外部门 B（生效日在 L 计划日与实际
 * 执行日之间），L 迟到落地时职位回落为空。同一员工在 B 另有一张在途草稿 D（日期、状态、部门固定），只切换 D 的职位：
 * 取 P（等于 L 的变动前值）或 B 内的另一职位 Q。仅有 A 范围的操作者审批并重试 L：
 * 两种 D 必须得到同一结果（L 生效、D 零写入），重试回执不能反映范围外草稿的职位是否为 P。
 */
import type { Db } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { BASE, ok, selfWorld, snapshotOf } from './AC-TRF-F036S4-support.js';
import { orgScope, revocable } from './support/revocable-rights.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const OWN = '/api/tenant/self-service/transfer';
const PLANNED = '2026-10-05';
const MOVED = '2026-10-07';
const LAND_AT = '2026-10-10T02:00:00Z';

async function scene(db: Db, label: string, draftPosition: 'same-as-before' | 'other') {
  const s = await selfWorld(db, label);
  const { w } = s;
  const outside = await w.org('合成范围外部门');
  const post = await s.jobs.post();
  const position = await s.jobs.position(post);
  const other = await s.jobs.position(post, outside);
  const person = await s.employee('合成员工', { positionId: position, postId: post });
  await person.positionEdit(true);

  // L：本人调动，同部门，显式填入原职位（员工输入覆盖）。
  const profile = await w.json<{ employee: { revision: number } }>(
    await s.api.request('GET', '/api/tenant/self-service/profile', w.as(person.userId)),
  );
  const own = await w.json<{ id: string }>(
    await s.api.request('POST', OWN, {
      ...w.as(person.userId),
      ifMatch: profile.employee.revision,
      idempotencyKey: `m1-own-${label}`,
      body: { effectiveDate: PLANNED, fields: { departmentId: s.source, positionId: position } },
    }),
    201,
  );
  const instance = await w.instanceOf(own.id, person.userId);

  // 职位改属范围外部门 B：L 在计划日仍适用，实际执行日（10-10）不再适用。
  const jobPath = `/api/tenant/job/positions/${position}`;
  const job = await w.json<{ revision: number }>(await w.request(w.hr.id, 'GET', jobPath));
  await ok(
    await w.request(w.hr.id, 'PATCH', jobPath, {
      ifMatch: job.revision,
      body: { orgId: outside, effectiveDate: MOVED },
    }),
  );

  // 范围外草稿 D：日期、状态、部门固定，只有职位在 P 与 Q 之间切换。
  const draft = await w.application(
    person.employeeId,
    { departmentId: outside, positionId: draftPosition === 'other' ? other : position },
    { effectiveDate: '2026-10-08' },
  );
  const before = await snapshotOf(s, draft.id);

  // 操作者只有 A 的范围；入口放行，命令内按收窄后的任职范围复核。
  const { rights, authorize } = revocable();
  const api = tenantApi(db, { authorize, clock: w.clock });
  // 范围按记录自己的部门判（不按员工当前所在组织），B 部门的草稿落在范围之外。
  rights.objectScopes = {
    [MODULE_OBJECTS.employmentRecord.code]: {
      ...orgScope(w.tenant.id, '2026-10-10', s.source),
      terms: [{ dimension: 'organization', orgIds: [s.source], personIds: [] }],
    },
  };

  w.setNow(LAND_AT);
  const approve = () =>
    api.request('POST', `/api/tenant/approval/tasks/${w.pending(instance)[0]!.id}/approve`, {
      ...w.as(s.reviewer.userId),
      ifMatch: instance.revision,
      body: {},
    });
  const retry = async () =>
    api.request('POST', `${BASE}/businesses/${own.id}/activation/retry`, {
      ...w.as(w.hr.id),
      ifMatch: (await w.business(own.id)).revision,
      body: {},
    });
  return { s, own, draft, before, approve, retry };
}

describe('AC-TRF-75 本人调动职位回落后，传播参与字段按折叠后的有效来源', () => {
  it.each(['same-as-before', 'other'] as const)(
    '范围外草稿职位为 %s：审批并重试后 L 生效、草稿零写入，两种结果一致',
    async (draftPosition) => {
      const x = await scene(database().db, `m1-late-position-${draftPosition}`, draftPosition);
      const { w } = x.s;
      const approved = await x.approve();
      expect(approved.status, await approved.clone().text()).toBe(200);
      // 草稿职位等于 L 的变动前值时，旧实现按回落前的职位覆盖生成 P → 空 的传播命令，命中范围外草稿而被拒；
      // 另一职位不命中，L 直接生效。无论哪种，重试后都必须是同一个结果。
      if ((await w.business(x.own.id)).status !== 'effective') await ok(await x.retry());
      expect(await w.business(x.own.id)).toMatchObject({
        status: 'effective',
        record: { fields: { departmentId: x.s.source, positionId: null } },
      });
      expect(await snapshotOf(x.s, x.draft.id)).toEqual(x.before);
    },
  );
});
