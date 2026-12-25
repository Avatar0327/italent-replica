import './support/exit-gate-enforced.js';
import { bootstrapTenantAdmin } from '@italent/api';
import { getUser, permissionUserPersonLinks, sql, withTenant, type Db } from '@italent/db';
import { addDays } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { launchEntryPreparations } from '../../apps/api/src/modules/onboarding/preparation-launch.js';
import { APV_TODAY, approvalWorld, TRANSFER_NODES } from './AC-APV-support.js';
import { loginEmailOf } from './AC-EMP-support.js';
import { ESIGN, lifecycleWorld, ok, taskFixture } from './AC-ESIGN-F505-s3-support.js';
import { installExitSeeds } from './AC-EXIT-support.js';
import { OF_NOW } from './AC-OF-BE14a-support.js';
import { fullSocial } from './AC-OF-BE14b2-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const today = OF_NOW.toISOString().slice(0, 10);
const future = addDays(today, 2);
type Business = { id: string; revision: number };

async function start(db: Db, tenant: string, user: string, clock: () => Date, path: string, revision: number) {
  const api = tenantApi(db, { clock });
  const template = await ok<Business>(
    await api.request('POST', ESIGN + '/templates', {
      tenant,
      user,
      ifMatch: 0,
      body: { code: uniqueSuffix(), name: '合成模板', body: '合成正文' },
    }),
    201,
  );
  const { taskId } = await ok<{ taskId: string }>(
    await api.request('POST', '/api/tenant/' + path + '/esign-tasks', {
      tenant,
      user,
      ifMatch: revision,
      body: { templateIds: [template.id] },
    }),
    201,
  );
  const fixture = taskFixture(db, tenant, user);
  const task = await fixture.read(taskId);
  expect(task.status).toBe('signing');
  return async (employee: string, expected: 'both' | 'initiator' | 'neither') => {
    expect(task.employeeSignerUserId).toBe(employee);
    expect((await fixture.read(taskId)).status).toBe(expected === 'neither' ? 'signing' : 'revoked');
    const notices = (await fixture.notices(taskId)).filter((n) => n.template.startsWith('esign_revoked_'));
    const initiator = { template: 'esign_revoked_initiator', recipient: user };
    const signer = { template: 'esign_revoked_employee', recipient: employee };
    expect(notices.map(({ template, recipient }) => ({ template, recipient }))).toEqual(
      { both: [signer, initiator], initiator: [initiator], neither: [] }[expected],
    );
  };
}

async function acceptedToday(db: Db) {
  const w = await lifecycleWorld(db, uniqueSuffix());
  const tenant = w.tenant.id;
  await installExitSeeds(db, tenant);
  const employee = await w.departedIntern('合成重聘员工');
  const [link] = await w.query<{ id: string }>(sql`SELECT user_id AS id FROM permission_user_person_links
    WHERE employee_id=${employee.id}::uuid`);
  const userId = link!.id;
  const status = async () => (await getUser(db, userId))!.status;
  expect(await status()).toBe('disabled');
  const draft = await fullSocial(
    { ...w, read: w.readOffer },
    { personalEmail: loginEmailOf(employee.id), plannedEntryDate: today },
  );
  await ok(
    await w.request('POST', '/' + draft.id + '/link-employee', {
      ifMatch: draft.revision,
      body: { employeeId: employee.id },
    }),
  );
  const offer = await w.accepted({ id: draft.id, revision: draft.revision + 1 });
  const entry = await w.entryOf(offer);
  expect(await status()).toBe('active');
  const move = async () => {
    const next = await ok<Business>(await w.entryAction(entry.id, 'postpone', { effectiveDate: future }));
    expect(await status()).toBe('disabled');
    return next;
  };
  const sync = (plannedEntryDate: string) =>
    w.editOffer(offer, { plannedEntryDate, workPlace: '合成新地点', syncPendingEntry: true });
  return { w, tenant, userId, offer, entry, status, move, sync };
}

it.each([true, false])('DEC-1498 Offer 来源撤销在重聘账号处理后判断收件人，当天=%s', async (sameDay) => {
  const db = database().db;
  const { w, tenant, userId, offer, status, move, sync } = await acceptedToday(db);
  const check = await start(db, tenant, w.user.id, () => OF_NOW, 'offers/' + offer.id, offer.revision);
  await move();
  expect(await ok(await sync(sameDay ? today : addDays(future, 1)))).toMatchObject({ entrySync: 'pushed' });
  expect(await status()).toBe(sameDay ? 'active' : 'disabled');
  await check(userId, sameDay ? 'both' : 'initiator');
});

it('DEC-1498 Offer 同步保存点遇登录名冲突，保留编辑，入职签署的两份撤销通知均不落库', async () => {
  const db = database().db;
  const { w, tenant, userId, entry, offer } = await acceptedToday(db);
  const check = await start(
    db,
    tenant,
    w.user.id,
    () => OF_NOW,
    'employment/pending-entries/' + entry.id,
    await w.businessRevision(entry.id),
  );
  const personalEmail = (await getUser(db, w.user.id))!.email;
  const result = await ok(
    await w.editOffer(offer, { personalEmail, plannedEntryDate: future, syncPendingEntry: true }),
  );
  expect(result).toMatchObject({ entrySync: 'failed', syncReason: 'EMAIL_TAKEN', plannedEntryDate: future });
  await check(userId, 'neither');
});

it.each(['改期', '行内编辑', '仍在未来'])(
  'DEC-1498 异常管理员交接后重试停用，入职来源换单的撤销通知，%s',
  async (mode) => {
    const db = database().db;
    const w = await approvalWorld(db, uniqueSuffix());
    const tenant = w.tenant.id;
    const user = w.hr.id;
    const employee = await w.employee('合成离职异常管理员');
    const departmentId = await w.org('合成部门');
    const userId = w.exceptionAdmin;
    await installExitSeeds(db, tenant);
    await bootstrapTenantAdmin(db, { tenantId: tenant, userId: user }, cmd());
    await withTenant(db, tenant, (tx) =>
      tx.insert(permissionUserPersonLinks).values({ tenantId: tenant, userId, employeeId: employee.id }),
    );
    await w.hire(employee.id, { departmentId });
    await w.publishedProcess({ nodes: [TRANSFER_NODES[0]!, TRANSFER_NODES[1]!], exceptionAdminUserId: userId });
    const path = '/api/tenant/employment/employees/' + employee.id;
    const create = async (body: object) => {
      const current = await ok<Business>(await w.request(user, 'GET', path));
      return ok<Business>(
        await w.request(user, 'POST', path + '/businesses', { ifMatch: current.revision, body }),
        201,
      );
    };
    const leave = await create({ kind: 'leave', mode: 'direct', lastWorkDate: addDays(APV_TODAY, -1), fields: {} });
    const retry = '/api/tenant/employment/exit-account/tasks/' + leave.id;
    const task = () => w.request(user, 'GET', retry).then((r) => ok<Business>(r));
    expect(await task()).toMatchObject({ status: 'blocked', reason: 'APPROVAL_EXCEPTION_ADMIN_HANDOVER_REQUIRED' });
    const entry = await create({
      kind: 'rehire',
      mode: 'direct',
      effectiveDate: addDays(APV_TODAY, 2),
      pendingEntry: true,
      fields: { departmentId },
    });
    const entryPath = 'employment/pending-entries/' + entry.id;
    const check = await start(db, tenant, user, w.clock, entryPath, entry.revision);
    await ok(
      await w.request(user, 'POST', '/api/tenant/approval/exception-admins/handover', {
        ifMatch: 0,
        body: { fromUserId: userId, toUserId: await w.member('合成接替人') },
      }),
    );
    await ok(await w.request(user, 'POST', retry + '/retry', { ifMatch: (await task()).revision, body: {} }));
    expect((await getUser(db, userId))!.status).toBe('disabled');
    const edit = mode === '行内编辑';
    const sameDay = mode !== '仍在未来';
    const effectiveDate = sameDay ? APV_TODAY : addDays(APV_TODAY, 3);
    await ok(
      await w.request(user, edit ? 'PATCH' : 'POST', '/api/tenant/' + entryPath + (edit ? '' : '/postpone'), {
        ifMatch: entry.revision,
        body: edit ? { effectiveDate, probation: false } : { effectiveDate },
      }),
    );
    expect((await getUser(db, userId))!.status).toBe(sameDay ? 'active' : 'disabled');
    await check(userId, sameDay ? 'both' : 'initiator');
  },
);

it.each(['改期', '行内编辑', 'Offer 同步', '仍在未来'])(
  'DEC-1498 已打开的准备待办按重聘后的真实账号重算并审计，%s',
  async (mode) => {
    const db = database().db;
    const { w, tenant, userId, entry, move, status, sync } = await acceptedToday(db);
    const user = w.user.id;
    const create = (path: string, body: object) =>
      w.seeder.request('POST', '/api/tenant/onboarding/' + path, { tenant, user, ifMatch: 0, body });
    const item = await ok<Business>(
      await create('preparation-items', {
        category: 'other',
        code: 'S1C3A3',
        name: '合成准备',
        fields: [{ code: 'remark', label: '办理说明', required: true }],
      }),
      201,
    );
    await ok(
      await create('preparation-rules', {
        itemId: item.id,
        name: '合成规则',
        priority: 10,
        orgIds: [w.department.id],
        startDaysBefore: 3,
        assignees: [user, userId].map((id) => ({ kind: 'member', id })),
      }),
      201,
    );
    const next = await move();
    const [stage] = await w.query<Business>(
      sql`SELECT id,revision FROM onboarding_entry_cases WHERE current_business_id=${next.id}::uuid`,
    );
    const ref = {
      caseId: stage!.id,
      caseRevision: stage!.revision,
      employeeId: entry.employeeId,
      businessId: next.id,
      businessRevision: next.revision,
    };
    const ctx = {
      tenantId: tenant,
      userId: user,
      timezone: w.tenant.timezone,
      now: OF_NOW,
      commandId: uniqueSuffix(),
      expectedRevision: 0,
    };
    const result = await withTenant(db, tenant, (tx) => launchEntryPreparations(tx, ctx, ref, 'auto', [item.id]));
    expect(result).toMatchObject([{ status: 'open' }]);
    const [task] = await w.query<Business>(
      sql`SELECT id,revision FROM onboarding_preparation_tasks WHERE case_id=${stage!.id}::uuid`,
    );
    const assignees = () =>
      w.query(sql`SELECT user_id AS id FROM onboarding_preparation_assignees
    WHERE task_id=${task!.id}::uuid AND status='open' ORDER BY user_id`);
    expect(await assignees()).toEqual([{ id: user }]);
    const sameDay = mode !== '仍在未来';
    const effectiveDate = sameDay ? today : addDays(future, 1);
    if (mode === 'Offer 同步') expect(await ok(await sync(today))).toMatchObject({ entrySync: 'pushed' });
    else if (mode === '行内编辑') await ok(await w.editEntry(next.id, { effectiveDate, probation: true }));
    else await ok(await w.entryAction(next.id, 'postpone', { effectiveDate }));
    expect(await status()).toBe(sameDay ? 'active' : 'disabled');
    const expected = sameDay ? [user, userId].sort() : [user];
    expect(await assignees()).toEqual(expected.map((id) => ({ id })));
    expect(
      await w.query(sql`SELECT status,revision FROM onboarding_preparation_tasks WHERE id=${task!.id}::uuid`),
    ).toEqual([{ status: 'open', revision: task!.revision + 1 }]);
    expect(
      await w.query(sql`SELECT before,after FROM audit_events WHERE object_id=${task!.id}
    AND action='onboarding.preparation.rebase'`),
    ).toMatchObject([
      { before: { assignees: [user], status: 'open' }, after: { assignees: expected, status: 'open' } },
    ]);
  },
);
