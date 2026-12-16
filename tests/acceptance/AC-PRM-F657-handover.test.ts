import { getUser, setUserStatus, sql, withPlatform } from '@italent/db';
import { approverSource } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { permissionAdmin, type ProcessView } from './AC-APV-support.js';
import { offerApprovalWorld, reasonOf } from './AC-OF-BE14a3-support.js';
import { BASE } from './AC-PRM-support.js';
import { rowsOf } from './support/f048.js';
import { waitForBlocked, withHeldLock } from './support/pg-interleave.js';
import { cmd } from './support/tenant-api.js';

const db = useTestDb();
const approval = '/api/tenant/approval';

async function scene(type: 'offer' | 'offer_batch') {
  const w = await offerApprovalWorld(db().db, 'f657d');
  const { api, asAdmin } = await permissionAdmin(w.apv);
  const a = await w.member('甲');
  const b = await w.member('乙');
  const path = `${approval}/processes`;
  const publish = async (exceptionAdminUserId: string) => {
    const list = await w.request(w.hr.id, 'GET', `${path}?approvalType=${type}`);
    const [p] = (await w.json<{ items: Pick<ProcessView, 'id' | 'revision'>[] }>(list)).items;
    const url = `${path}/${p!.id}`;
    const v = await w.request(w.hr.id, 'POST', `${url}/versions`, { ifMatch: p!.revision });
    const {
      revision,
      latestVersion: { name, conditions, isFallback },
    } = await w.json<ProcessView>(v, 201);
    const head = type === 'offer' ? 'offer_department_head' : 'approval_subject_first_level_org_head';
    const approvers = [approverSource(head), approverSource('initiator_direct_manager')];
    const nodes = [{ key: 'joint', kind: 'countersign', approvers, actions: { avoidSelf: true } }];
    const body = { name, conditions, isFallback, nodes, exceptionAdminUserId };
    await w.publish(await w.json(await w.request(w.hr.id, 'PUT', `${url}/draft`, { ifMatch: revision, body })));
  };
  await publish(a);
  const offer = await w.offer(w.applicant);
  const response = type === 'offer' ? await w.submitRaw(offer) : await w.batchRaw({ offerIds: [offer.id] });
  const { id } = await w.json<{ id: string }>(response, type === 'offer' ? 200 : 201);
  const blind = async (user: string) => {
    const view = await w.instance(id);
    const task = w.pending(view).find((t) => t.assigneeUserId === user)!;
    const res = await api.request('POST', `${approval}/tasks/${task.id}/approve`, {
      ...w.as(user),
      ifMatch: view.revision,
      body: {},
    });
    expect(await reasonOf(res)).toMatchObject({ status: 403, reason: 'APPROVAL_BLIND_REVIEW' });
  };
  await blind(w.head.userId);
  const handover = await w.request(w.hr.id, 'POST', `${approval}/exception-admins/handover`, {
    ifMatch: 0,
    body: { fromUserId: a, toUserId: b },
  });
  expect(await w.json(handover)).toMatchObject({ tasks: 1 });
  await publish(w.exceptionAdmin);
  await blind(w.manager.userId); // 在途实例沿用旧版，第二席仍转甲
  const view = await w.instance(id);
  const seats = w.pending(view);
  expect(view.subjectEmployeeId).toBeNull();
  expect(
    seats
      .filter((t) => t.isExceptionAdmin)
      .map((t) => t.assigneeUserId)
      .sort(),
  ).toEqual([a, b].sort());
  const disable = () => setUserStatus(w.db, { userId: a, status: 'disabled', expectedRevision: 1 }, cmd());
  const remove = () => api.request('POST', `${BASE}/users/${b}/remove`, { ...asAdmin, ifMatch: 1 });
  return { w, a, id, seats, disable, remove };
}

it.each(['offer', 'offer_batch'] as const)('AC-PRM-F657 %s 两席交错接管，无死锁且一人一票', async (type) => {
  const { w, a, id, seats, disable, remove } = await scene(type);
  if (testDbMode() === 'pg') {
    await withHeldLock(
      {
        run: (fn) => withPlatform(w.db, fn),
        take: (tx) => tx.execute(sql`SELECT id FROM users WHERE id=${a} FOR NO KEY UPDATE`),
      },
      async ({ track, release }) => {
        const first = track(disable());
        await waitForBlocked(w.db, 1);
        const second = track(remove());
        await waitForBlocked(w.db, 2);
        const waits = rowsOf<{ query: string }>(
          await w.db.execute(sql`SELECT query FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' ORDER BY query_start`),
        );
        await release();
        expect((await first).status).toBe('disabled');
        await w.json(await second);
        expect(waits[0]?.query).toMatch(/users.*for no key update/is);
        expect(waits[1]?.query).toMatch(/offer.*for update/is);
      },
    );
  } else {
    await w.json(await remove());
    await disable();
  }
  const after = await w.instance(id);
  const children = after.tasks.filter((t) => seats.some((s) => t.parentTaskId === s.id));
  expect(children.map((t) => t.status).sort()).toEqual(['merged', 'pending']);
  expect(children.every((t) => t.assigneeUserId === w.hr.id && t.isExceptionAdmin)).toBe(true);
  expect(w.pending(after)).toHaveLength(1);
});

it('AC-PRM-F657 全局停用在预锁后发现未覆盖的实例，回滚且不补锁', async () => {
  const { w, id, seats } = await scene('offer');
  const userId = await w.member('漏锁模拟');
  const change = { userId, status: 'disabled' as const, expectedRevision: 1 };
  const result = setUserStatus(w.db, change, cmd(), {
    sourceTenants: [],
    // 同事务注入漏项，正常派单已被闸挡住。
    before: async (ctx) => {
      await ctx.inTenant(w.tenant.id, (tx) =>
        tx.execute(sql`UPDATE approval_tasks SET assignee_user_id=${userId}
        WHERE tenant_id=${w.tenant.id} AND id=${seats[0]!.id}::uuid`),
      );
    },
    after: async () => {},
  });
  await expect(result).rejects.toMatchObject({ code: 'REVISION_CONFLICT' });
  expect(await getUser(w.db, userId)).toMatchObject({ status: 'active', revision: 1 });
  expect(w.pending(await w.instance(id))).toEqual(seats);
});
