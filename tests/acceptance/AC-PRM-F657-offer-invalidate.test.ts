/**
 * F-657 第 4 轮：全局停用 × 招聘专员失效同一份 Offer（真 PG 交错）。失效先持 Offer 行再锁关联员工 E；
 * 全局停用若先锁甲关联的 E 再等 Offer 行，两边互等成 40P01。现锁序“批量单头 → Offer → 关联员工”。
 */
import { setUserStatus, sql, withTenant } from '@italent/db';
import { approverSource } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { permissionAdmin, type ProcessView } from './AC-APV-support.js';
import { offerApprovalWorld, reasonOf, type OfferView } from './AC-OF-BE14a3-support.js';
import { rowsOf } from './support/f048.js';
import { waitForBlocked, withHeldLock } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const db = useTestDb();
const OFFERS = '/api/tenant/offers';
const APPROVAL = '/api/tenant/approval';

/** 已同步待入职的社招 Offer 改必审字段后重新审批（原单保留待入职关联）；异常管理员甲持有新实例的待办并绑定员工 E。 */
async function scene() {
  const w = await offerApprovalWorld(db().db, 'f657-invalidate');
  const as = w.applicant.userId;
  const setting = async (key: string, value: unknown) =>
    w.json(await w.request(w.hr.id, 'PUT', `/api/tenant/settings/${key}`, { ifMatch: 0, body: { value } }));
  await setting('offer.send_requires_approval', { social: true, campus: false, intern: false });
  await setting('offer.review_fields', { social: ['salaryAfterRegular'], campus: [], intern: [] });
  await setting('offer.linkage', { entryCancelRejects: true, reapprovalAllowed: true });
  const post = async (url: string, body: object, actor = w.hr.id) =>
    w.json<{ id: string }>(await w.request(actor, 'POST', url, { ifMatch: 0, body }), 201);
  const startDate = '2020-01-01';
  const type = await post('/api/tenant/job/level-types', {
    name: '交错职级体系',
    code: `LT${uniqueSuffix()}`,
    startDate,
  });
  await w.grantHrJobUnit();
  const code = `JL${uniqueSuffix()}`;
  const level = await post('/api/tenant/job/levels', {
    name: '交错职级',
    code,
    level: 5,
    levelTypeId: type.id,
    startDate,
  });
  const created = await post(
    OFFERS,
    {
      entry: 'offer',
      channelName: '内推',
      name: '失效交错候选人',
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
  await w.json(await w.submitRaw((await w.get(created.id)) as OfferView));
  await w.decide(await w.instance(created.id), w.head, 'approve');
  const step = async (path: string, body: object) =>
    w.json(
      await w.request(as, 'POST', `${OFFERS}/${created.id}/${path}`, {
        ifMatch: (await w.get(created.id)).revision,
        body,
      }),
    );
  await step('send', {});
  await step('transfer', { target: 'accepted', acceptTime: '2026-10-17' });
  const synced = await w.get(created.id);
  const entry = `/api/tenant/employment/records/${synced.pendingEntryBusinessId}?asOf=2026-12-31`;
  const { employeeId } = await w.json<{ employeeId: string }>(await w.request(as, 'GET', entry));
  // 通过后改发会签流程（部门负责人、直属上级）：两人对 Offer 盲审无法操作，异常管理员甲持有重新审批实例的待办。
  const a = await w.member('甲');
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
  const body = { name, conditions, isFallback, nodes, exceptionAdminUserId: a };
  await w.publish(await w.json(await w.request(w.hr.id, 'PUT', `${url}/draft`, { ifMatch: draft.revision, body })));
  const edit = { ifMatch: synced.revision, body: { salaryAfterRegular: 14000 } };
  const offer = await w.json<OfferView>(await w.request(as, 'PUT', `${OFFERS}/${created.id}`, edit));
  const running = (await w.instanceOfAll(offer.id, as)).find((instance) => instance.status === 'running')!;
  const seat = w.pending(running).find((task) => task.assigneeUserId === w.head.userId)!;
  const { api } = await permissionAdmin(w.apv);
  const approve = { ...w.as(w.head.userId), ifMatch: running.revision, body: {} };
  const blind = await api.request('POST', `${APPROVAL}/tasks/${seat.id}/approve`, approve);
  expect(await reasonOf(blind)).toMatchObject({ status: 403, reason: 'APPROVAL_BLIND_REVIEW' });
  // 同邮箱同步时候选人复用甲的账号并绑定 E（sync.ts provisionEmployeeUser）；这里把该绑定改指甲。
  await withTenant(w.db, w.tenant.id, async (tx) => {
    await tx.execute(sql`DELETE FROM permission_user_person_links WHERE tenant_id=${w.tenant.id}
      AND (employee_id=${employeeId}::uuid OR user_id=${a}::uuid)`);
    await tx.execute(sql`INSERT INTO permission_user_person_links(tenant_id, user_id, employee_id)
      VALUES (${w.tenant.id}, ${a}::uuid, ${employeeId}::uuid)`);
  });
  const view = (await w.instanceOfAll(offer.id, as)).find((instance) => instance.status === 'running')!;
  expect(w.pending(view).some((t) => t.assigneeUserId === a && t.isExceptionAdmin)).toBe(true);
  const disable = () => setUserStatus(w.db, { userId: a, status: 'disabled', expectedRevision: 1 }, cmd());
  return { w, offer, disable };
}

it.runIf(testDbMode() === 'pg')('AC-PRM-F657 全局停用 × Offer 失效交错：等 Offer 行时不持员工锁，无死锁', async () => {
  const { w, offer, disable } = await scene();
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
      tx.execute(sql`SELECT id FROM offers WHERE id=${offer.id}::uuid FOR UPDATE`),
  };
  await withHeldLock(hold, async ({ track, release }) => {
    const invalidation = track(w.invalidateRaw(offer));
    await waitForBlocked(w.db, 1);
    const deactivation = track(disable());
    await waitForBlocked(w.db, 2);
    await release();
    expect((await invalidation).status).toBe(200);
    // 甲仍是现行异常管理员：按规则要求先交接，而不是 40P01。
    await expect(deactivation).rejects.toMatchObject({
      status: 409,
      details: { reason: 'APPROVAL_EXCEPTION_ADMIN_HANDOVER_REQUIRED' },
    });
  });
  expect(await deadlocks()).toBe(before);
});
