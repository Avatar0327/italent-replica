/**
 * F-657 第 5 轮（DEC-1287）：被驳回批量单的两份子项分别单独审批后，失效 A × 全局停用甲（真 PG 交错）。
 * 失效 A 持批量单头、A 后锁员工 E，再经作废批量审批锁子项 B；全局停用先锁 B 再等 E。若失效到作废审批时才补锁 B，
 * 两边互等成 40P01。现锁序：失效取得批量单头后先按 ID 锁齐批量单全部子项，再锁员工，与全局停用同序。
 */
import { setUserStatus, sql, withTenant } from '@italent/db';
import { approverSource } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { permissionAdmin, type ProcessView } from './AC-APV-support.js';
import { offerApprovalWorld, reasonOf } from './AC-OF-BE14a3-support.js';
import { rowsOf } from './support/f048.js';
import { waitForBlocked, withHeldLock } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const db = useTestDb();
const OFFERS = '/api/tenant/offers';
const APPROVAL = '/api/tenant/approval';

/** 改发会签流程（部门负责人、直属上级盲审无法操作），异常管理员甲持有之后新发起实例的待办。 */
async function routeToExceptionAdmin(w: Awaited<ReturnType<typeof offerApprovalWorld>>, admin: string) {
  const processes = `${APPROVAL}/processes?approvalType=offer`;
  const [process] = (
    await w.json<{ items: Pick<ProcessView, 'id' | 'revision'>[] }>(await w.request(w.hr.id, 'GET', processes))
  ).items;
  const url = `${APPROVAL}/processes/${process!.id}`;
  const draft = await w.json<ProcessView>(
    await w.request(w.hr.id, 'POST', `${url}/versions`, { ifMatch: process!.revision }),
    201,
  );
  const { name, conditions, isFallback } = draft.latestVersion;
  const approvers = [approverSource('offer_department_head'), approverSource('initiator_direct_manager')];
  const nodes = [{ key: 'joint', kind: 'countersign', approvers, actions: { avoidSelf: true } }];
  const body = { name, conditions, isFallback, nodes, exceptionAdminUserId: admin };
  await w.publish(await w.json(await w.request(w.hr.id, 'PUT', `${url}/draft`, { ifMatch: draft.revision, body })));
}

/**
 * 批量单（A、B）被驳回后仍在途；A 单独审批通过、发送、接受，同步待入职员工 E（关联账号甲）；B 单独重新发起，
 * 异常管理员甲持有 B 的待办。
 */
async function scene() {
  const w = await offerApprovalWorld(db().db, 'f657-siblings');
  const as = w.applicant.userId;
  await w.json(
    await w.request(w.hr.id, 'PUT', '/api/tenant/settings/offer.send_requires_approval', {
      ifMatch: 0,
      body: { value: { social: true, campus: false, intern: false } },
    }),
  );
  // 同步待入职需要真实生效的职级（同 AC-PRM-F657-offer-invalidate）。
  const post = async (url: string, body: object, actor = w.hr.id) =>
    w.json<{ id: string }>(await w.request(actor, 'POST', url, { ifMatch: 0, body }), 201);
  const startDate = '2020-01-01';
  const type = await post('/api/tenant/job/level-types', {
    name: '交错职级体系',
    code: `LT${uniqueSuffix()}`,
    startDate,
  });
  await w.grantHrJobUnit();
  const levelBody = { name: '交错职级', code: `JL${uniqueSuffix()}`, level: 5, levelTypeId: type.id, startDate };
  const level = await post('/api/tenant/job/levels', levelBody);
  const create = async (name: string) =>
    post(
      OFFERS,
      {
        entry: 'offer',
        channelName: '内推',
        name,
        personalEmail: `of3-${uniqueSuffix()}@example.com`,
        departmentId: w.department,
        plannedEntryDate: '2026-11-01',
        levelId: level.id,
        directManagerId: w.manager.employeeId,
        hrbpId: w.head.employeeId,
        costCenter: 'CC-001',
        contractCompanyId: w.company,
        salaryAfterRegular: 10000,
      },
      as,
    );
  const [a, b] = [await create('子项候选人A'), await create('子项候选人B')];
  const batch = await w.json<{ id: string }>(await w.batchRaw({ offerIds: [a.id, b.id] }), 201);
  await w.decide(await w.instance(batch.id), w.manager, 'reject');
  expect((await w.instance(batch.id)).status).toBe('returned');

  await w.json(await w.submitRaw(await w.get(a.id)));
  await w.decide(await w.instance(a.id), w.head, 'approve');
  const step = async (path: string, body: object) =>
    w.json(await w.request(as, 'POST', `${OFFERS}/${a.id}/${path}`, { ifMatch: (await w.get(a.id)).revision, body }));
  await step('send', {});
  await step('transfer', { target: 'accepted', acceptTime: '2026-10-17' });
  const synced = await w.get(a.id);
  const entry = `/api/tenant/employment/records/${synced.pendingEntryBusinessId}?asOf=2026-12-31`;
  const { employeeId } = await w.json<{ employeeId: string }>(await w.request(as, 'GET', entry));

  const admin = await w.member('甲');
  await routeToExceptionAdmin(w, admin);
  await w.json(await w.submitRaw(await w.get(b.id)));
  const pending = (await w.instanceOfAll(b.id, as)).find((instance) => instance.status === 'running')!;
  const seat = w.pending(pending).find((task) => task.assigneeUserId === w.head.userId)!;
  const { api } = await permissionAdmin(w.apv);
  const approve = { ...w.as(w.head.userId), ifMatch: pending.revision, body: {} };
  const blind = await api.request('POST', `${APPROVAL}/tasks/${seat.id}/approve`, approve);
  expect(await reasonOf(blind)).toMatchObject({ status: 403, reason: 'APPROVAL_BLIND_REVIEW' });
  // 同邮箱同步时候选人复用甲的账号并绑定 E（sync.ts provisionEmployeeUser）；这里把该绑定改指甲。
  await withTenant(w.db, w.tenant.id, async (tx) => {
    await tx.execute(sql`DELETE FROM permission_user_person_links WHERE tenant_id=${w.tenant.id}
      AND (employee_id=${employeeId}::uuid OR user_id=${admin}::uuid)`);
    await tx.execute(sql`INSERT INTO permission_user_person_links(tenant_id, user_id, employee_id)
      VALUES (${w.tenant.id}, ${admin}::uuid, ${employeeId}::uuid)`);
  });
  const running = (await w.instanceOfAll(b.id, as)).find((instance) => instance.status === 'running')!;
  expect(w.pending(running).some((t) => t.assigneeUserId === admin && t.isExceptionAdmin)).toBe(true);
  expect((await w.instance(batch.id)).status).toBe('returned');
  const disable = () => setUserStatus(w.db, { userId: admin, status: 'disabled', expectedRevision: 1 }, cmd());
  return { w, a: await w.get(a.id), b: b.id, batch: batch.id, employeeId, disable };
}

it.runIf(testDbMode() === 'pg')(
  'AC-PRM-F657 被驳回批量单的不同子项：失效 A × 全局停用甲，先锁齐子项再锁员工，无死锁',
  async () => {
    const { w, a, b, batch, employeeId, disable } = await scene();
    const deadlocks = async () =>
      Number(
        rowsOf<{ n: string }>(
          await w.db.execute(sql`SELECT deadlocks AS n FROM pg_stat_database WHERE datname=current_database()`),
        )[0]!.n,
      );
    const before = await deadlocks();
    const hold = {
      run: <R>(fn: Parameters<typeof withTenant<R>>[2]) => withTenant(w.db, w.tenant.id, fn),
      take: (tx: Parameters<Parameters<typeof withTenant>[2]>[0]) =>
        tx.execute(sql`SELECT id FROM employment_employees WHERE id=${employeeId}::uuid FOR NO KEY UPDATE`),
    };
    await withHeldLock(hold, async ({ track, release }) => {
      const invalidation = track(w.invalidateRaw(a));
      await waitForBlocked(w.db, 1);
      const deactivation = track(disable());
      await waitForBlocked(w.db, 2);
      await release();
      const response = await invalidation;
      expect(response.status, await response.clone().text()).toBe(200);
      // 甲仍持 B 的异常待办：按规则要求先交接，而不是 40P01。
      await expect(deactivation).rejects.toMatchObject({
        status: 409,
        details: { reason: 'APPROVAL_EXCEPTION_ADMIN_HANDOVER_REQUIRED' },
      });
    });
    expect(await deadlocks()).toBe(before);
    // 失效作废了原批量单；B 仍在自己的单独审批里，甲的待办保留。
    expect((await w.instance(batch)).status).toBe('cancelled');
    expect((await w.get(b)).approvalStatus).toBe('approving');
  },
);
