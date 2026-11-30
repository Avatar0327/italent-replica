/** BE-16 16a-3b 准备办理验收夹具：全放行授权、可调时钟、办理人账号、通知读取。 */
import { approvalNotifications, eq, grantMembership, sql, withTenant } from '@italent/db';
import { expect } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { addHire, hireBody, entryWorld } from './AC-EN-BE2a-support.js';
import { newUser } from './support/platform-api.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';
import type { Db } from '@italent/db';

export const BASE = '/api/tenant/onboarding';
export const ITEM_FIELDS = [{ code: 'remark', label: '办理说明', required: true }];

export async function json<T = { id: string; revision: number; status: string }>(res: Response, status = 200) {
  expect(res.status, await res.clone().text()).toBe(status);
  return (await res.json()) as T;
}

export async function prepWorld(db: Db, label: string, start = '2026-10-01T12:00:00Z') {
  const w = await entryWorld(db, label);
  const tenant = w.session.tenant.id;
  const user = w.session.user.id;
  const clock = { now: new Date(start) };
  const allow: Authorizer = () => true;
  registerScopeProvider(allow, {
    authorize: async () => true,
    scope: async () => ({ all: true, hasDataPermission: true, orgIds: [], personIds: [] }),
    fields: async () => new Set(['id', 'revision', 'status', 'itemId', 'ruleId', 'assignees', 'dueOn', 'result']),
  });
  const api = tenantApi(db, { authorize: allow, clock: () => clock.now });
  const as =
    (actor: string) =>
    (method: string, path: string, options: Record<string, unknown> = {}) =>
      api.request(method, BASE + path, { tenant, user: actor, ...options });
  const admin = as(user);
  const member = async (name: string) => {
    const created = await newUser(db, name);
    await grantMembership(db, { tenantId: tenant, userId: created.id, expectedRevision: 0 }, cmd());
    return { id: created.id, request: as(created.id) };
  };
  const poll = async () => {
    const errors: unknown[] = [];
    await startEmploymentActivationScheduler(db, { clock: () => clock.now, onError: (e) => errors.push(e) }).stop();
    expect(errors).toEqual([]);
  };
  const configure = async (assignees: object[], extra: { item?: object; rule?: object } = {}) => {
    const code = 'ZZ_BE16_' + uniqueSuffix().toUpperCase();
    const item = await json<{ id: string }>(
      await admin('POST', '/preparation-items', {
        ifMatch: 0,
        body: { category: 'other', code, name: code, fields: ITEM_FIELDS, ...extra.item },
      }),
      201,
    );
    const rule = await json<{ id: string; revision: number }>(
      await admin('POST', '/preparation-rules', {
        ifMatch: 0,
        body: {
          itemId: item.id,
          name: code + '_RULE',
          priority: 10,
          orgIds: [w.org.id],
          startDaysBefore: 3,
          remindDaysBefore: 2,
          assignees,
          ...extra.rule,
        },
      }),
      201,
    );
    return { item, rule };
  };
  const pending = async (name: string, effectiveDate: string, code?: string) => {
    const employee = await w.session.employee(name, code);
    const res = await addHire(w.session, employee, hireBody(w.org.id, effectiveDate, { pendingEntry: true }));
    const created = await json<{ id: string; revision: number; record: { id: string } }>(res, 201);
    return { employee, recordId: created.record.id, businessRevision: created.revision };
  };
  const tasks = () =>
    withTenant(db, tenant, async (tx) =>
      rowsOf<{ id: string; status: string; revision: number; itemId: string; nextRemindOn: string | null }>(
        await tx.execute(sql`SELECT id, status, revision, item_id AS "itemId", next_remind_on::text AS "nextRemindOn"
          FROM onboarding_preparation_tasks WHERE tenant_id=${tenant} ORDER BY created_at, id`),
      ),
    );
  const notices = () =>
    withTenant(db, tenant, (tx) =>
      tx.select().from(approvalNotifications).where(eq(approvalNotifications.businessType, 'onboarding_preparation')),
    );
  return { ...w, db, api, allow, tenant, user, clock, as, admin, member, poll, configure, pending, tasks, notices };
}
export type PrepWorld = Awaited<ReturnType<typeof prepWorld>>;
