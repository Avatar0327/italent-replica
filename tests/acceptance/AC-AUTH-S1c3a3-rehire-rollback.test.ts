import './support/exit-gate-enforced.js';
import { getUser, sql, type Db } from '@italent/db';
import { addDays } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { afterEach, expect, it, vi } from 'vitest';
import { entrySourceEvents } from '../../apps/api/src/modules/employment/entry-source-events.js';
import * as binding from '../../apps/api/src/modules/permission/user-provisioning.js';
import * as worker from '../../apps/api/src/modules/employment/exit-account-worker.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { ok } from './AC-ESIGN-F505-s3-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
afterEach(() => {
  vi.restoreAllMocks();
});

type Entry = { id: string; revision: number };

async function pending(db: Db, today: string, occupied = false, cancelled = false) {
  const x = await downstreamWorld(db, uniqueSuffix(), today);
  const userId = await x.applicantAccount(x.employee.id);
  await x.directLeave(addDays(today, -2), { exitTypeCode: 'voluntary' });
  await x.runScheduler(addDays(today, -1) + 'T01:00:00Z');
  x.setNow(today + 'T01:00:00Z');
  const employee = await x.session.getEmployee(x.employee.id);
  const effectiveDate = addDays(today, 10);
  let entry = await ok<Entry>(
    await x.session.request('POST', '/employees/' + employee.id + '/businesses', {
      ifMatch: employee.revision,
      body: { kind: 'rehire', mode: 'direct', effectiveDate, pendingEntry: true, fields: { departmentId: x.from.id } },
    }),
    201,
  );
  const path = '/pending-entries/' + entry.id;
  if (cancelled)
    entry = await ok<Entry>(await x.session.request('POST', path + '/cancel', { ifMatch: entry.revision, body: {} }));
  const email = occupied ? (await getUser(db, x.session.user.id))!.email : `changed-${uniqueSuffix()}@example.com`;
  if (!email) throw new Error('占用登录名的夹具账号缺少邮箱');
  await x.sqlRows(sql`
    INSERT INTO personnel_employee_versions(tenant_id, employee_id, revision, command_id, created_by, name, email)
    SELECT e.tenant_id,e.id,coalesce(max(v.revision),0)+1,'contact',${x.session.user.id}::uuid,e.name,${email}
    FROM employment_employees e LEFT JOIN personnel_employee_versions v
    ON v.tenant_id=e.tenant_id AND v.employee_id=e.id WHERE e.id=${employee.id}::uuid
    GROUP BY e.tenant_id,e.id,e.name`);
  const snapshot = async () => ({
    user: await getUser(db, userId),
    tasks: await x.sqlRows(sql`SELECT * FROM exit_account_tasks WHERE employee_id=${employee.id}::uuid`),
    timeline: await x.timeline(),
    business: await x.business(entry.id),
    stage: await x.sqlRows(sql`SELECT * FROM onboarding_entry_cases WHERE employee_id=${employee.id}::uuid`),
  });
  const before = await snapshot();
  expect(before.user?.status).toBe('disabled');
  expect(before.tasks).toMatchObject([{ status: 'disabled', restore_requested: !cancelled }]);
  const postpone = () =>
    x.session.request('POST', path + '/postpone', { ifMatch: entry.revision, body: { effectiveDate: today } });
  const edit = (date: string, employType?: string) =>
    x.session.request('PATCH', path, {
      ifMatch: entry.revision,
      body: { effectiveDate: date, probation: false, employType },
    });
  return { snapshot, before, postpone, edit, email, effectiveDate, entry };
}
const today = '2026-10-06';

it.each(['提交失败', '登录名占用'])('DEC-1498 改期整单回滚：%s', async (reason) => {
  const { db } = database();
  const occupied = reason === '登录名占用';
  const f = await pending(db, today, occupied);
  const drain = vi.spyOn(worker, 'drainExitAccounts');
  const enable = vi.spyOn(binding, 'enableRehireAccount');
  if (!occupied) {
    await db.execute(sql`CREATE FUNCTION fail_rehire_commit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'synthetic commit failure' USING ERRCODE='53100'; END $$`);
    await db.execute(sql`CREATE CONSTRAINT TRIGGER fail_rehire AFTER INSERT ON command_ledger
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_rehire_commit()`);
  }
  try {
    const response = await f.postpone();
    if (occupied) expect(await ok(response, 409)).toMatchObject({ error: { details: { reason: 'EMAIL_TAKEN' } } });
    else {
      expect([500, 503]).toContain(response.status);
      expect(enable).toHaveBeenCalledOnce();
      expect(await enable.mock.results[0]!.value).toEqual(expect.any(Number));
    }
    expect(drain).not.toHaveBeenCalled();
    expect(await f.snapshot()).toEqual(f.before);
  } finally {
    if (!occupied) {
      await db.execute(sql`DROP TRIGGER fail_rehire ON command_ledger`);
      await db.execute(sql`DROP FUNCTION fail_rehire_commit()`);
    }
  }
});

it.each(['只改日期', '只改雇佣关系', '已取消只改日期', '改期到当天'])(
  'DEC-1498 换单账号只处理一次：%s',
  async (mode) => {
    const f = await pending(database().db, today, false, mode === '已取消只改日期');
    const deleted = vi.spyOn(entrySourceEvents, 'emit');
    const rename = vi.spyOn(binding, 'changeRehireLoginEmail');
    const drain = vi.spyOn(worker, 'drainExitAccounts');
    const hire = mode === '改期到当天';
    const edit = () => (mode === '只改雇佣关系' ? f.edit(f.effectiveDate, 'intern') : f.edit(addDays(today, 12)));
    const response = await (hire ? f.postpone() : edit());
    const next = await ok<Entry>(response);
    expect(next.id).not.toBe(f.entry.id);
    const after = await f.snapshot();
    if (mode === '已取消只改日期') {
      expect(rename).not.toHaveBeenCalled();
      expect(drain).not.toHaveBeenCalled();
      expect(after.user).toEqual(f.before.user);
      expect(after.tasks).toEqual(f.before.tasks);
    } else {
      expect(deleted).toHaveBeenCalledOnce();
      expect(deleted).toHaveBeenCalledBefore(rename);
      expect(rename).toHaveBeenCalledOnce();
      expect(drain).toHaveBeenCalledOnce();
      expect(after.user).toMatchObject({ email: f.email.toLowerCase(), status: hire ? 'active' : 'disabled' });
      expect(after.tasks).toMatchObject([{ status: hire ? 'restored' : 'disabled', restore_requested: !hire }]);
    }
  },
);
