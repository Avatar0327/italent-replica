import { randomUUID } from 'node:crypto';
import { eq, onboardingEntryCases, sql, withTenant, type Db } from '@italent/db';
import { MODULE_OBJECTS, PERSONNEL_OBJECT, PERSONNEL_REQUEST_OBJECT, type ObjectDefinition } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { saveDraft, submit } from '../../apps/api/src/modules/onboarding/collection-submit.js';
import { startCollection } from '../../apps/api/src/modules/onboarding/collection-tasks.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { rows } from '../../apps/api/src/modules/personnel/store.js';
import { installApprovalFallbacks } from './AC-APV-support.js';
import { withLoginEmail } from './AC-EMP-support.js';
import {
  addMember,
  BASE,
  createProfile,
  grant,
  makeGrantable,
  seedPermissionWorld,
  setObjectPermission,
} from './AC-PRM-support.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const clock = () => new Date('2026-10-01T12:00:00Z');
const PERSONNEL = '/api/tenant/personnel';
const EMPLOYMENT = '/api/tenant/employment';
const ONBOARDING = '/api/tenant/onboarding';
const nativeRegion = { nativeRegionCode: '110000' };
type Ref = { id: string; revision: number };

async function json<T = unknown>(response: Response, status = 200): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

function field(fieldCode: string, edit = false) {
  return { fieldCode, view: true, edit };
}

async function fixture(db: Db) {
  const world = await seedPermissionWorld(db);
  const { asAdmin: admin, tenant } = world;
  const api = tenantApi(db, { authorize: undefined, clock });
  const update = { create: false, update: true, delete: false };
  const identity = await createProfile(world, 'f605-r2-fixture-hr');
  async function setupObject(object: ObjectDefinition) {
    await json(
      await setObjectPermission(
        world,
        identity,
        {
          dataOperations: { ...update, create: true },
          fields: object.fields.map(({ code, system }) => field(code, !system)),
          buttons: object.buttons.map(({ code, level }) => ({ buttonCode: code, level })),
        },
        object.code,
      ),
    );
  }
  for (const object of [MODULE_OBJECTS.organization, MODULE_OBJECTS.employee, MODULE_OBJECTS.employmentRecord])
    await setupObject(object);
  await json(
    await setObjectPermission(
      world,
      identity,
      {
        dataOperations: update,
        fields: [field('nativeRegionCode', true)],
        buttons: [{ buttonCode: 'update', level: 'detail' }],
      },
      PERSONNEL_OBJECT,
    ),
  );
  await makeGrantable(world, [identity.id]);
  await json(await grant(world, admin.user, identity.id), 201);
  // 人员建档按 DEC-121 要求看全部，单独授予造数用管理员身份。
  await json(
    await world.api.request('PUT', `${BASE}/profiles/${identity.id}/data-scopes/TenantBase`, {
      ...admin,
      ifMatch: 0,
      body: { targetKind: 'app', targetCode: '', seeAll: true },
    }),
  );

  async function org(name: string) {
    const { id } = await json<Ref>(
      await api.request('POST', '/api/tenant/org/organizations', {
        ...admin,
        ifMatch: 0,
        body: { name, establishedOn: '2026-01-01', parents: { admin: { parentId: tenant.id } } },
      }),
      201,
    );
    return id;
  }

  async function employee(orgId: string, pendingEntry: boolean) {
    const person = await json<Ref>(
      await api.request('POST', EMPLOYMENT + '/employees', {
        ...admin,
        ifMatch: 0,
        body: { name: '合成档案员工', code: randomUUID() },
      }),
      201,
    );
    const business = await json<Ref & { record: { id: string } }>(
      await api.request('POST', `${EMPLOYMENT}/employees/${person.id}/businesses`, {
        ...admin,
        ifMatch: person.revision,
        body: withLoginEmail(person.id, {
          kind: 'hire',
          mode: 'direct',
          effectiveDate: pendingEntry ? '2026-10-01' : '2026-09-01',
          fields: { departmentId: orgId, employType: 'internal' },
          ...(pendingEntry ? { pendingEntry: true } : {}),
        }),
      }),
      201,
    );
    await json(
      await api.request('PATCH', `${PERSONNEL}/employees/${person.id}`, {
        ...admin,
        ifMatch: 0,
        body: nativeRegion,
      }),
    );
    return { person, business };
  }

  return { world, api, admin, tenant, update, org, employee };
}

it('AC-HA-F605-03 真实采集权限允许合法草稿及提交，拒绝注入并在缩范围后拦住重试', async () => {
  const { db } = database();
  const f = await fixture(db);
  const orgId = await f.org('合成采集组织');
  const outside = await f.org('合成范围外组织');
  const { person, business } = await f.employee(orgId, true);
  const { id: templateId } = await json<Ref>(
    await f.api.request('POST', ONBOARDING + '/collection-templates', {
      ...f.admin,
      ifMatch: 0,
      body: {
        name: '合成采集模板',
        noticeTitle: '合成采集通知',
        noticeBody: '填写合成资料',
        fields: [{ objectCode: PERSONNEL_OBJECT, fieldCode: 'name', required: true }],
      },
    }),
    201,
  );
  await json(
    await f.api.request('POST', ONBOARDING + '/collection-rules', {
      ...f.admin,
      ifMatch: 0,
      body: { name: '合成采集规则', priority: 10, templateId, orgIds: [orgId], requiresApproval: false },
    }),
    201,
  );

  const tenantId = f.tenant.id;
  const authorize = createPermissionAuthorizer(db, undefined, clock);
  const baseContext = { tenantId, timezone: f.tenant.timezone, now: clock(), authorize };
  const ref = await withTenant(db, tenantId, async (tx) => {
    const [stage] = await tx
      .select()
      .from(onboardingEntryCases)
      .where(eq(onboardingEntryCases.currentBusinessId, business.record.id));
    expect(stage).toBeDefined();
    const ref = {
      employeeId: person.id,
      caseId: stage!.id,
      businessId: business.record.id,
      caseRevision: stage!.revision,
      businessRevision: business.revision,
    };
    const start = await startCollection(
      tx,
      {
        ...baseContext,
        userId: f.admin.user,
        expectedRevision: 0,
        commandId: randomUUID(),
      },
      ref,
      'manual',
    );
    if (start.status !== 'created') throw new Error(`采集任务准备失败 ${start.status}`);
    return { ...ref, taskId: start.task.id, taskRevision: start.task.revision };
  });
  const actor = await addMember(f.world, 'f605-collection-filler');
  const identity = await createProfile(f.world, 'f605-collection-filler');
  for (const [object, fields] of [
    [MODULE_OBJECTS.employmentRecord.code, [field('departmentId')]],
    [MODULE_OBJECTS.onboardingCollection.code, [field('status')]],
    [PERSONNEL_OBJECT, [field('name', true)]],
  ] as const) {
    await json(
      await setObjectPermission(
        f.world,
        identity,
        {
          dataOperations: f.update,
          fields: [...fields],
          buttons: [],
        },
        object,
      ),
    );
  }
  await makeGrantable(f.world, [identity.id]);
  await json(await grant(f.world, actor.id, identity.id), 201);
  // 采集任务对象使用独立实体范围，目标待入职与档案仍按管理组织解析。
  await json(
    await f.world.api.request('PUT', `${BASE}/profiles/${identity.id}/data-scopes/TenantBase`, {
      ...f.admin,
      ifMatch: 0,
      body: { targetKind: 'entity', targetCode: MODULE_OBJECTS.onboardingCollection.code, seeAll: true },
    }),
  );
  const setScope = async (org: string, revision: number) =>
    json(
      await f.world.api.request('PUT', `${BASE}/scopes/${actor.id}/TenantBase`, {
        ...f.admin,
        ifMatch: revision,
        body: { kind: 'org_range', orgRanges: [{ orgId: org, includeDescendants: false }] },
      }),
    );
  await setScope(orgId, 0);

  const input = { profileRevision: 1, profile: { name: '合成采集姓名' } };
  const injected = { ...input, profile: { ...input.profile, nativeRegionCode: '440000' } };
  const { taskRevision, ...target } = ref;
  const write = (port: typeof submit, revision: number, body: typeof input, commandId = randomUUID()) =>
    withTenant(db, tenantId, (tx) =>
      port(tx, { ...baseContext, userId: actor.id, expectedRevision: revision, commandId }, target, body),
    );
  const state = () =>
    withTenant(
      db,
      tenantId,
      async (tx) =>
        rows(
          await tx.execute(sql`
    SELECT
      (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.revision) FROM personnel_employee_versions v
        WHERE v.employee_id=${person.id}::uuid) AS versions,
      (SELECT to_jsonb(t) FROM onboarding_collection_tasks t WHERE t.id=${target.taskId}::uuid) AS task,
      (SELECT jsonb_agg(to_jsonb(s) ORDER BY s.version) FROM onboarding_collection_submissions s
        WHERE s.task_id=${target.taskId}::uuid) AS submissions
  `),
        )[0]!,
    );

  const draft = await write(saveDraft, taskRevision, input);
  expect(draft).toMatchObject({ status: 'draft', revision: taskRevision + 1 });
  const before = await state();
  expect(before.versions).toMatchObject([{ revision: 1, native_region_code: '110000' }]);
  expect(before.submissions).toMatchObject([
    { kind: 'draft', created_by: actor.id, values: { profile: input.profile } },
  ]);

  const attemptDraft = randomUUID();
  const attemptSubmit = randomUUID();
  const injectDraft = () => write(saveDraft, draft.revision, injected, attemptDraft);
  const injectSubmit = () => write(submit, draft.revision, injected, attemptSubmit);
  await expect(injectDraft()).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  await expect(injectSubmit()).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  expect(await state()).toEqual(before);

  await setScope(outside, 1);
  await expect(injectDraft()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(injectSubmit()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(write(submit, draft.revision, input)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(await state()).toEqual(before);

  await setScope(orgId, 2);
  expect(await write(submit, draft.revision, input)).toMatchObject({ status: 'completed' });
  expect((await state()).versions).toMatchObject([
    { revision: 1, native_region_code: '110000' },
    { revision: 2, native_region_code: '110000', name: input.profile.name },
  ]);
});

it('AC-HA-F605-03 真实自助按钮和本人绑定允许合法申请，拒绝注入及撤权后的同键重放', async () => {
  const { db } = database();
  const f = await fixture(db);
  const { person } = await f.employee(await f.org('合成员工自助组织'), false);
  const tenantId = f.tenant.id;
  const [actor] = await withTenant(db, tenantId, async (tx) =>
    rows<{ user_id: string }>(
      await tx.execute(sql`
    SELECT user_id FROM permission_user_person_links WHERE employee_id=${person.id}::uuid
  `),
    ),
  );
  expect(actor).toBeDefined();
  await installApprovalFallbacks(db, tenantId, f.admin.user, ['personnel_change']);
  await json(
    await f.api.request('PUT', '/api/tenant/settings/personnel.self_service_fields', {
      ...f.admin,
      ifMatch: 0,
      body: { value: { education: ['school'] } },
    }),
  );
  const identity = await createProfile(f.world, 'f605-personnel-self-service');
  await json(
    await setObjectPermission(
      f.world,
      identity,
      {
        dataOperations: { create: false, update: false, delete: false },
        fields: [],
        buttons: [{ buttonCode: 'self-service-submit', level: 'list' }],
      },
      PERSONNEL_REQUEST_OBJECT,
    ),
  );
  await makeGrantable(f.world, [identity.id]);

  const input = { employeeId: person.id, subset: 'education', values: { school: '合成自助大学' } };
  const injected = { ...input, values: { ...input.values, nativeRegionCode: '440000' } };
  const legalKey = randomUUID();
  const injectedKey = randomUUID();
  const request = (body: typeof input, idempotencyKey: string) =>
    f.api.request('POST', PERSONNEL + '/change-requests', {
      tenant: tenantId,
      user: actor!.user_id,
      ifMatch: 0,
      idempotencyKey,
      body,
    });
  const granted = await json<Ref>(await grant(f.world, actor!.user_id, identity.id), 201);
  const accepted = await json(await request(input, legalKey), 201);
  expect(accepted).toMatchObject({ employeeId: person.id, status: 'pending_approval', values: input.values });

  const state = () =>
    withTenant(
      db,
      tenantId,
      async (tx) =>
        rows(
          await tx.execute(sql`
    SELECT
      (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.revision) FROM personnel_employee_versions v
        WHERE v.employee_id=${person.id}::uuid) AS versions,
      (SELECT jsonb_agg(to_jsonb(r) ORDER BY r.id) FROM personnel_change_requests r
        WHERE r.employee_id=${person.id}::uuid) AS requests,
      (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.request_id, v.version_no) FROM personnel_change_request_versions v
        WHERE v.employee_id=${person.id}::uuid) AS request_versions,
      (SELECT count(*)::int FROM command_ledger WHERE command_id=${injectedKey}) AS injected_commands
  `),
        )[0]!,
    );
  const before = await state();
  expect(before).toMatchObject({
    versions: [{ revision: 1, native_region_code: '110000' }],
    requests: [{ revision: 1, values: input.values }],
    request_versions: [{ version_no: 1, values: input.values }],
    injected_commands: 0,
  });
  expect(await json(await request(injected, injectedKey), 400)).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  expect(await state()).toEqual(before);

  await json(
    await f.world.api.request('POST', `${BASE}/grants/${granted.id}/revoke`, {
      ...f.admin,
      ifMatch: granted.revision,
    }),
  );
  expect(await json(await request(input, legalKey), 403)).toMatchObject({ error: { code: 'FORBIDDEN' } });
  expect(await json(await request(injected, injectedKey), 400)).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
  expect(await state()).toEqual(before);
});
