import { randomUUID } from 'node:crypto';
import {
  and,
  approvalNotifications,
  auditEvents,
  commandLedger,
  employmentBusinessObjects,
  eq,
  onboardingEntryCases,
  onboardingMaterialItems,
  permissionUserPersonLinks,
  sql,
  withTenant,
} from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { png, sha256 } from './AC-ATT-support.js';
import { withLoginEmail } from './AC-EMP-support.js';
import { addPending, entryAction, entryWorld, hireBody } from './AC-EN-BE2a-support.js';
import { tenantApi, type RequestOptions } from './support/tenant-api.js';

const testDb = useTestDb();
const settings = MODULE_OBJECTS.employmentSettings.code;
const record = MODULE_OBJECTS.employmentRecord.code;
const material = MODULE_OBJECTS.onboardingMaterial.code;
const now = new Date('2026-10-01T12:00:00Z');

async function world(label: string, timezone = 'Asia/Shanghai') {
  const { db } = testDb();
  const w = await entryWorld(db, label, { timezone });
  const tenant = w.session.tenant.id;
  const user = w.session.user.id;
  const rights = {
    admin: true,
    edit: true,
    material: true,
    attachmentWrite: true,
    materialButton: true,
    settingsOrgs: [w.org.id],
    entryOrgs: [w.org.id],
    materialOrgs: [w.org.id],
    entryFields: new Set(['id', 'materialStatus']),
    materialFields: new Set(['id', 'definitionId', 'status', 'required', 'allowSupplement', 'revision']),
  };
  const authorize: Authorizer = ({ action, resource, fields }) => {
    if (action === 'admin.other_settings' || action === 'tenant.employment.configuration.write') return rights.admin;
    if (resource === settings)
      return (
        (action === 'object.view' || action === 'object.create' || (action === 'object.update' && rights.edit)) &&
        fields?.includes('materialRules') === true
      );
    if (action === 'object.button') return rights.materialButton;
    if (resource === record) return action === 'object.view' || action === 'object.update';
    return (
      resource === material &&
      rights.material &&
      (action === 'object.view' ||
        (action === 'object.update' && (!fields?.includes('attachmentId') || rights.attachmentWrite)))
    );
  };
  registerScopeProvider(authorize, {
    authorize: async (request) => authorize(request),
    scope: async ({ objectCode }) => {
      const orgIds =
        objectCode === settings
          ? rights.settingsOrgs
          : objectCode === material
            ? rights.materialOrgs
            : rights.entryOrgs;
      return {
        all: false,
        hasDataPermission: orgIds.length > 0,
        orgIds,
        personIds: [],
        terms: [{ dimension: 'organization', orgIds, personIds: [] }],
      };
    },
    fields: async (_tenant, _user, code) =>
      code === settings ? new Set(['materialRules']) : code === material ? rights.materialFields : rights.entryFields,
  });
  const api = tenantApi(db, { authorize, clock: () => now });
  const request = (method: string, path: string, options: RequestOptions = {}) =>
    api.request(method, '/api/tenant' + path, { tenant, user, ...options });
  const rules = '/onboarding/material-rules';
  const list = (id: string) => request('GET', `/onboarding/entries/${id}/materials`);
  const entries = (query = '') => request('GET', '/employment/pending-entries?view=all' + query);
  return { ...w, tenant, rights, request, rules, list, entries };
}

async function json<T>(res: Response, status: number): Promise<T> {
  expect(res.status, await res.clone().text()).toBe(status);
  return (await res.json()) as T;
}

type Receipt = { id: string; revision: number; status: string };
type Rule = Receipt & { items: { id: string; name: string; required: boolean; allowSupplement: boolean }[] };
type Submission = { id: string; version: number; receivedAt: string | null; attachments: { id: string }[] };
type Item = Receipt & {
  definitionId: string;
  required: boolean;
  allowSupplement: boolean;
  submissions?: Submission[];
};
const definition = (name: string, required: boolean) => ({ name, required, allowSupplement: true });

async function workFixture(label: string, timezone?: string, remindDays?: number) {
  const w = await world(label, timezone);
  w.rights.materialFields.add('attachmentId');
  w.rights.materialFields.add('submittedAt');
  w.rights.materialFields.add('receivedAt');
  await json(
    await w.request('POST', w.rules, {
      ifMatch: 0,
      body: {
        name: 'ZZ_BE16_WORK_RULE',
        orgIds: [w.org.id],
        priority: 10,
        ...(remindDays === undefined ? {} : { remindAfterHire: true, remindDays }),
        items: [definition('ZZ_BE16_CERT', true), { ...definition('ZZ_BE16_ID', true), allowSupplement: false }],
      },
    }),
    201,
  );
  const entry = await addPending(w, '2026-09-29');
  const base = `/onboarding/entries/${entry.recordId}/materials`;
  const items = async (businessId = entry.recordId) =>
    (await json<{ items: Item[] }>(await w.list(businessId), 200)).items;
  return { ...w, entry, base, items };
}

async function upload(w: Awaited<ReturnType<typeof workFixture>>, item: Item, filename: string) {
  const bytes = png();
  const path = `${w.base}/${item.id}/attachments`;
  const registered = await json<Receipt>(
    await w.request('POST', path, {
      ifMatch: item.revision,
      body: { filename, contentType: 'image/png', byteSize: bytes.length, sha256: sha256(bytes) },
    }),
    201,
  );
  return json<Receipt>(
    await w.request('POST', `${path}/${registered.id}/upload`, {
      ifMatch: registered.revision,
      body: { base64: bytes.toString('base64') },
    }),
    200,
  );
}

it('AC-EN-BE16-07 办理状态由实际收件驱动，不接受未知附件', async () => {
  const w = await workFixture('ZZ_BE16_MATERIAL_STATE');
  const [item] = await w.items();
  await w.request('POST', `${w.base}/${item!.id}/submit`, {
    ifMatch: item!.revision,
    body: { attachmentIds: [randomUUID()] },
  });
  expect((await w.items())[0]).toMatchObject({ status: 'pending', revision: item!.revision });
  const response = await w.request('POST', `${w.base}/${item!.id}/submit`, {
    ifMatch: item!.revision,
    body: { attachmentIds: [] },
  });
  expect((await w.items())[0], await response.text()).toMatchObject({
    status: 'submitted',
    revision: item!.revision + 1,
  });
});

it('AC-EN-BE16-08 真实登记上传、绑定再验权、接收重放与补交保留历史', async () => {
  const w = await workFixture('ZZ_BE16_MATERIAL_FILES');
  const [first, second] = await w.items();
  const item = first!;
  const other = second!;
  const path = `${w.base}/${item.id}`;
  const file = await upload(w, item, 'ZZ_BE16_FIRST.png');
  const orphan = `${path}/submissions/${randomUUID()}/attachments/${file.id}/content`;
  await json(await w.request('GET', orphan), 404);
  await json(
    await w.request('POST', `${w.base}/${other.id}/submit`, {
      ifMatch: other.revision,
      body: { attachmentIds: [file.id] },
    }),
    400,
  );
  const submit = async (revision: number, attachmentId: string) =>
    json<Receipt>(
      await w.request('POST', `${path}/submit`, { ifMatch: revision, body: { attachmentIds: [attachmentId] } }),
      200,
    );
  const submitted = await submit(item.revision, file.id);
  const [submission] = (await w.items())[0]!.submissions!;
  expect(submission).toMatchObject({ version: 1, receivedAt: null, attachments: [{ id: file.id }] });
  const download = `${path}/submissions/${submission!.id}/attachments/${file.id}/content`;
  const bytes = await w.request('GET', download);
  expect(bytes.status, await bytes.clone().text()).toBe(200);
  expect(Buffer.from(await bytes.arrayBuffer())).toEqual(png());
  w.rights.materialFields.delete('attachmentId');
  await json(await w.request('GET', download), 404);
  expect((await w.items())[0]).not.toHaveProperty('submissions');
  w.rights.materialFields.add('attachmentId');
  w.rights.materialOrgs = [];
  await json(await w.request('GET', download), 404);
  w.rights.materialOrgs = [w.org.id];
  const outside = await world('ZZ_BE16_FOREIGN_FILE');
  await json(await outside.request('GET', download), 404);
  await json(
    await outside.request('POST', `${path}/receive`, { ifMatch: submitted.revision, body: { version: 1 } }),
    404,
  );

  const idempotencyKey = randomUUID();
  const receive = () =>
    w.request('POST', `${path}/receive`, { ifMatch: submitted.revision, idempotencyKey, body: { version: 1 } });
  const received = await json<Receipt>(await receive(), 200);
  expect(await json(await receive(), 200)).toEqual(received);
  const audit = await withTenant(w.db, w.tenant, (tx) =>
    tx
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.tenantId, w.tenant),
          eq(auditEvents.objectId, item.id),
          eq(auditEvents.commandId, idempotencyKey),
        ),
      ),
  );
  expect(audit).toHaveLength(1);
  w.rights.materialButton = false;
  await json(await receive(), 403);
  await json(await w.request('GET', `/commands/${idempotencyKey}/result`), 404);
  w.rights.materialButton = true;
  const replacement = await upload(w, (await w.items())[0]!, 'ZZ_BE16_SECOND.png');
  await submit(received.revision, replacement.id);
  expect((await w.items())[0]).toMatchObject({
    status: 'submitted',
    submissions: [
      { version: 1, receivedAt: expect.any(String), attachments: [{ id: file.id }] },
      { version: 2, receivedAt: null, attachments: [{ id: replacement.id }] },
    ],
  });
  expect((await w.request('GET', download)).status).toBe(200);
});

it('AC-EN-BE16-08 生产轮询按两个租户的本地窗口聚合去重，离职或到期不再催办', async () => {
  const east = await workFixture('ZZ_BE16_REMIND_EAST', 'Asia/Shanghai', 4);
  const west = await workFixture('ZZ_BE16_REMIND_WEST', 'America/Chicago', 3);
  for (const w of [east, west]) {
    const result = await entryAction(w, w.entry.recordId, 'complete', { probation: false });
    expect(result.status, await result.clone().text()).toBe(200);
    const linked = await withTenant(w.db, w.tenant, (tx) =>
      tx.select().from(permissionUserPersonLinks).where(eq(permissionUserPersonLinks.employeeId, w.entry.employee.id)),
    );
    if (!linked.length)
      await withTenant(w.db, w.tenant, (tx) =>
        tx
          .insert(permissionUserPersonLinks)
          .values({ tenantId: w.tenant, userId: w.session.user.id, employeeId: w.entry.employee.id }),
      );
  }
  const notices = (w: typeof east) =>
    withTenant(w.db, w.tenant, (tx) =>
      tx
        .select()
        .from(approvalNotifications)
        .where(
          and(
            eq(approvalNotifications.tenantId, w.tenant),
            eq(approvalNotifications.businessType, 'onboarding_material'),
          ),
        ),
    );
  const poll = async (at: string) => {
    const errors: unknown[] = [];
    await startEmploymentActivationScheduler(east.db, {
      clock: () => new Date(at),
      onError: (error) => errors.push(error),
    }).stop();
    expect(errors).toEqual([]);
  };
  await poll('2026-09-30T21:59:00Z');
  expect(await notices(east)).toHaveLength(0);
  expect(await notices(west)).toHaveLength(0);
  await poll('2026-09-30T22:00:00Z');
  expect(await notices(east)).toHaveLength(1);
  expect(await notices(west)).toHaveLength(0);
  await poll('2026-09-30T22:55:00Z');
  await poll('2026-10-01T11:00:00Z');
  await poll('2026-10-01T11:55:00Z');
  expect(await notices(east)).toHaveLength(1);
  expect(await notices(west)).toHaveLength(1);
  east.session.setNow('2026-10-01T17:00:00Z');
  const employed = await east.session.getEmployee(east.entry.employee.id);
  await east.session.business(
    east.entry.employee.id,
    { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-01' },
    employed.revision,
  );
  await poll('2026-10-01T22:00:00Z');
  await poll('2026-10-02T11:00:00Z');
  expect(await notices(east)).toHaveLength(1);
  expect(await notices(west)).toHaveLength(1);
});

it('AC-EN-BE16-07 按 DEC-983 归档并在命令重放时重新检查编辑权和组织范围', async () => {
  const w = await world('ZZ_BE16_MATERIAL_CONFIG');
  const body = { name: 'ZZ_BE16_RULE', orgIds: [w.org.id], priority: 10, items: [definition('ZZ_BE16_ITEM', true)] };
  w.rights.admin = false;
  await json(await w.request('POST', w.rules, { ifMatch: 0, body }), 403);
  w.rights.admin = true;
  await json(await w.request('POST', w.rules, { ifMatch: 0, body: { ...body, remindAfterHire: true } }), 400);
  await json(await w.request('POST', w.rules, { ifMatch: 0, body: { ...body, orgIds: [randomUUID()] } }), 404);
  const created = await json<Receipt>(await w.request('POST', w.rules, { ifMatch: 0, body }), 201);
  await json(await w.request('POST', w.rules, { ifMatch: 0, body }), 409);
  const path = w.rules + '/' + created.id;
  const orgIds = w.rights.settingsOrgs;
  w.rights.settingsOrgs = [];
  expect(await json(await w.request('GET', w.rules), 200)).toEqual({ items: [] });
  await json(await w.request('GET', path), 404);
  await json(await w.request('PATCH', path, { ifMatch: 1, body: { name: 'ZZ_BE16_HIDDEN' } }), 404);
  w.rights.settingsOrgs = orgIds;
  const saved = await json<Receipt>(
    await w.request('PATCH', path, { ifMatch: 1, body: { name: 'ZZ_BE16_UPDATED' } }),
    200,
  );
  await json(await w.request('DELETE', path, { ifMatch: 1 }), 409);
  const commandId = randomUUID();
  const archive = { ifMatch: saved.revision, idempotencyKey: commandId };
  expect((await w.request('DELETE', path, archive)).status).toBe(204);
  expect((await w.request('DELETE', path, archive)).status).toBe(204);
  w.rights.edit = false;
  await json(await w.request('DELETE', path, archive), 403);
  w.rights.edit = true;
  w.rights.settingsOrgs = [];
  await json(await w.request('DELETE', path, archive), 404);
  w.rights.settingsOrgs = orgIds;
  await json(await w.request('GET', path), 404);
  const audit = await withTenant(w.db, w.tenant, (tx) =>
    tx.select().from(auditEvents).where(eq(auditEvents.commandId, commandId)),
  );
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({ action: 'onboarding.materialRules.archive', objectId: created.id });
});

it('AC-EN-BE16-07 同一阶段清单取优先规则、冻结定义并投影六态，范围和字段独立裁剪', async () => {
  const w = await world('ZZ_BE16_MATERIAL_LIST');
  const pending = (name: string) => addPending(w, '2026-10-10', name);
  const none = await pending('ZZ_BE16_NO_MATERIALS');
  const base = { name: 'ZZ_BE16_RULE', orgIds: [w.org.id], priority: 20 };
  const optional = await json<Receipt>(
    await w.request('POST', w.rules, { ifMatch: 0, body: { ...base, items: [definition('ZZ_BE16_OPT', false)] } }),
    201,
  );
  const optionalEntry = await pending('ZZ_BE16_NO_REQUIRED');
  const required = await json<Receipt>(
    await w.request('POST', w.rules, {
      ifMatch: 0,
      body: { ...base, priority: 10, items: [definition('ZZ_BE16_FIRST', true), definition('ZZ_BE16_SECOND', true)] },
    }),
    201,
  );
  const target = await pending('ZZ_BE16_REQUIRED');
  const path = w.rules + '/' + required.id;
  const config = await json<Rule>(await w.request('GET', path), 200);
  const status = async (id: string) => {
    const { items } = await json<{ items: { id: string; materialStatus?: string }[] }>(await w.entries(), 200);
    return items.find((item) => item.id === id)?.materialStatus;
  };
  expect(await status(none.recordId)).toBe('no_materials');
  expect(await status(optionalEntry.recordId)).toBe('no_required');
  expect(await status(target.recordId)).toBe('pending');
  const { items } = await json<{ items: Item[] }>(await w.list(target.recordId), 200);
  expect(items).toHaveLength(2);
  expect(items).toEqual(
    config.items.map(({ id }) =>
      expect.objectContaining({ definitionId: id, status: 'pending', required: true, allowSupplement: true }),
    ),
  );

  // 材料办理由 16a-4b 交付。这里经租户事务造真实投影状态。
  async function setStatus(id: string, next: 'submitted' | 'received') {
    await withTenant(w.db, w.tenant, (tx) =>
      tx
        .update(onboardingMaterialItems)
        .set({ status: next, submittedAt: now, receivedAt: next === 'received' ? now : null })
        .where(and(eq(onboardingMaterialItems.tenantId, w.tenant), eq(onboardingMaterialItems.id, id))),
    );
  }
  await setStatus(items[0]!.id, 'submitted');
  expect(await status(target.recordId)).toBe('partial');
  await setStatus(items[1]!.id, 'submitted');
  expect(await status(target.recordId)).toBe('submitted');
  await setStatus(items[0]!.id, 'received');
  await setStatus(items[1]!.id, 'received');
  expect(await status(target.recordId)).toBe('received');
  const filtered = await json<{ items: { id: string }[] }>(
    await w.entries('&materialStatus=received&sortBy=materialStatus&pageSize=1'),
    200,
  );
  expect(filtered.items.map(({ id }) => id)).toEqual([target.recordId]);
  await json(
    await w.request('PATCH', path, {
      ifMatch: config.revision,
      body: { items: config.items.map((item) => ({ ...item, required: false, allowSupplement: false })) },
    }),
    200,
  );
  expect(await status(target.recordId)).toBe('received');
  expect((await w.request('DELETE', w.rules + '/' + optional.id, { ifMatch: 1 })).status).toBe(204);
  expect(await status(optionalEntry.recordId)).toBe('no_required');
  expect((await entryAction(w, target.recordId, 'postpone', { effectiveDate: '2026-10-20' })).status).toBe(200);
  await json(await w.list(target.recordId), 404);
  const { items: moved } = await json<{ items: { id: string; materialStatus?: string }[] }>(await w.entries(), 200);
  const newId = moved.find((item) => item.materialStatus === 'received')!.id;
  expect((await json<{ items: Item[] }>(await w.list(newId), 200)).items.map((item) => item.id)).toEqual(
    items.map((item) => item.id),
  );
  w.rights.materialFields.delete('required');
  const trimmed = await json<{ items: Item[] }>(await w.list(newId), 200);
  expect(trimmed.items[0]).not.toHaveProperty('required');
  expect(await status(newId)).toBeUndefined();
  await json(await w.entries('&materialStatus=received'), 403);
  w.rights.materialFields.add('required');
  w.rights.materialOrgs = [];
  await json(await w.list(newId), 404);
  expect(await status(newId)).toBeUndefined();
  w.rights.materialOrgs = [w.org.id];
  w.rights.entryOrgs = [];
  await json(await w.list(newId), 404);
  expect(await json(await w.list(newId), 404)).toEqual(await json(await w.list(randomUUID()), 404));
  w.rights.entryOrgs = [w.org.id];
  const outside = await world('ZZ_BE16_OTHER_TENANT');
  await json(await outside.list(newId), 404);
  const foreignRows = await withTenant(w.db, outside.tenant, (tx) =>
    tx.execute(sql`SELECT id FROM onboarding_material_items WHERE id = ${items[0]!.id}`),
  );
  expect(Array.isArray(foreignRows) ? foreignRows : (foreignRows as { rows: unknown[] }).rows).toEqual([]);
  w.rights.material = false;
  await json(await w.list(newId), 403);
  expect(await status(newId)).toBeUndefined();
});

it('AC-EN-BE16-07 P2-1 组织调整造成规则冲突时原子拒绝，修正规则后可用原命令重试', async () => {
  const w = await world('ZZ_BE16_MATERIAL_AMBIGUOUS');
  const moved = await w.session.org('ZZ_BE16_MOVED_ORG', { establishedOn: '2026-01-01' });
  w.rights.settingsOrgs.push(moved.id);
  w.rights.entryOrgs.push(moved.id);
  w.rights.materialOrgs.push(moved.id);
  const saveRule = async (orgId: string, name: string, required: boolean) =>
    json<Receipt>(
      await w.request('POST', w.rules, {
        ifMatch: 0,
        body: { name, orgIds: [orgId], priority: 10, items: [definition(name, required)] },
      }),
      201,
    );
  await saveRule(w.org.id, 'ZZ_BE16_ROOT_MATERIAL', true);
  const movedRule = await saveRule(moved.id, 'ZZ_BE16_MOVED_MATERIAL', false);
  const orgApi = tenantApi(w.db, { clock: () => now });
  await json(
    await orgApi.request('PATCH', `/api/tenant/org/organizations/${moved.id}`, {
      tenant: w.tenant,
      user: w.session.user.id,
      ifMatch: moved.revision,
      body: { effectiveDate: '2026-10-01', parents: { admin: { parentId: w.org.id } }, addEmployment: false },
    }),
    200,
  );

  const employee = await w.session.employee('ZZ_BE16_AMBIGUOUS_ENTRY');
  const idempotencyKey = randomUUID();
  const create = () =>
    w.session.request('POST', `/employees/${employee.id}/businesses`, {
      idempotencyKey,
      ifMatch: employee.revision,
      body: withLoginEmail(employee.id, hireBody(moved.id, '2026-10-10', { pendingEntry: true })),
    });
  const rejected = await create();
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({
    error: { code: 'CONFLICT', details: { reason: 'MATERIAL_RULE_AMBIGUOUS' } },
  });
  await withTenant(w.db, w.tenant, async (tx) => {
    expect(
      await tx.select().from(employmentBusinessObjects).where(eq(employmentBusinessObjects.employeeId, employee.id)),
    ).toEqual([]);
    expect(
      await tx.select().from(onboardingEntryCases).where(eq(onboardingEntryCases.employeeId, employee.id)),
    ).toEqual([]);
    expect(await tx.select().from(commandLedger).where(eq(commandLedger.commandId, idempotencyKey))).toEqual([]);
  });
  await json(
    await w.request('PATCH', w.rules + '/' + movedRule.id, {
      ifMatch: movedRule.revision,
      body: { priority: 20 },
    }),
    200,
  );
  const created = await json<{ id: string }>(await create(), 201);
  expect(await json(await create(), 201)).toMatchObject({ id: created.id });
  expect(await json(await w.list(created.id), 200)).toEqual({
    items: [expect.objectContaining({ required: true, status: 'pending' })],
  });
});

it('AC-EN-BE16-07 P2-2 局部配置管理员无法探测隐藏规则优先级，全局冲突仍受约束', async () => {
  const w = await world('ZZ_BE16_HIDDEN_MATERIAL_RULE');
  const other = await w.session.org('ZZ_BE16_HIDDEN_ORG', { establishedOn: '2026-01-01' });
  w.rights.settingsOrgs.push(other.id);
  const local = {
    name: 'ZZ_BE16_LOCAL_RULE',
    orgIds: [w.org.id],
    items: [definition('ZZ_BE16_LOCAL_DEFINITION', true)],
  };
  const hidden = await json<Receipt>(
    await w.request('POST', w.rules, {
      ifMatch: 0,
      body: { ...local, name: 'ZZ_BE16_HIDDEN_RULE', orgIds: [w.org.id, other.id], priority: 10 },
    }),
    201,
  );
  w.rights.settingsOrgs = [w.org.id];
  expect(await json(await w.request('GET', w.rules), 200)).toEqual({ items: [] });
  const missing = await json(await w.request('GET', w.rules + '/' + hidden.id), 404);
  const create = (priority: number) => w.request('POST', w.rules, { ifMatch: 0, body: { ...local, priority } });
  for (const priority of [10, 20]) {
    expect(await json(await create(priority), 404)).toEqual(missing);
  }
  expect(await json(await w.request('GET', w.rules), 200)).toEqual({ items: [] });

  const draft = await json<Receipt>(
    await w.request('POST', w.rules, {
      ifMatch: 0,
      body: { ...local, priority: 20, enabled: false },
    }),
    201,
  );
  const enable = (priority: number) =>
    w.request('PATCH', w.rules + '/' + draft.id, {
      ifMatch: draft.revision,
      body: { enabled: true, priority },
    });
  for (const priority of [10, 20]) {
    expect(await json(await enable(priority), 404)).toEqual(missing);
  }
  w.rights.settingsOrgs.push(other.id);
  expect(await json(await enable(10), 409)).toMatchObject({
    error: { code: 'CONFLICT', details: { reason: 'MATERIAL_RULE_PRIORITY_CONFLICT' } },
  });
  await json(await enable(20), 200);
});

it('AC-EN-BE16-07 P2-3 HR 按材料定义引用权读取冻结名称，撤权同时裁剪引用与名称', async () => {
  const w = await world('ZZ_BE16_MATERIAL_NAME_SNAPSHOT');
  const frozenName = 'ZZ_BE16_FROZEN_MATERIAL_NAME';
  const rule = await json<Receipt>(
    await w.request('POST', w.rules, {
      ifMatch: 0,
      body: {
        name: 'ZZ_BE16_NAME_RULE',
        orgIds: [w.org.id],
        priority: 10,
        items: [definition(frozenName, true)],
      },
    }),
    201,
  );
  const { recordId } = await addPending(w, '2026-10-10', 'ZZ_BE16_FROZEN_NAME_ENTRY');
  const path = w.rules + '/' + rule.id;
  const config = await json<Rule>(await w.request('GET', path), 200);
  const edited = await json<Receipt>(
    await w.request('PATCH', path, {
      ifMatch: config.revision,
      body: { items: [{ ...config.items[0], name: 'ZZ_BE16_RENAMED_MATERIAL' }] },
    }),
    200,
  );
  expect((await w.request('DELETE', path, { ifMatch: edited.revision })).status).toBe(204);
  w.rights.admin = false;
  await json(await w.request('GET', path), 403);
  const listed = await json<{ items: (Item & { definitionName?: string })[] }>(await w.list(recordId), 200);
  expect(listed.items.map(({ definitionName }) => definitionName)).toEqual([frozenName]);
  expect(listed.items[0]?.definitionId).toBe(config.items[0]?.id);

  w.rights.materialFields.delete('definitionId');
  const restricted = await json<{ items: Record<string, unknown>[] }>(await w.list(recordId), 200);
  expect(restricted.items).toEqual([expect.objectContaining({ status: 'pending' })]);
  expect(restricted.items[0]).not.toHaveProperty('definitionId');
  expect(restricted.items[0]).not.toHaveProperty('definitionName');
});
