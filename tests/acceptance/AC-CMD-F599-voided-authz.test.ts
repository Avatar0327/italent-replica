/**
 * F-599（DEC-956、DEC-385③）：ESIGN 源签署任务 / 融入任务池 / 融入方案的作废回执与 16a-3b P2-2 同口径——
 * 存储故障留下作废台账行后，经权限 API 持久化撤权，再用生产授权器按原键回查，一律 404 且正文与“键不存在”逐字相同。
 * 撤权前同一账号回查仍如实得到“未执行”，前端据此解锁重提（对照，保证登记授权没有把合法回查一并挡掉）。
 */
import { randomUUID } from 'node:crypto';
import { bootstrapTenantAdmin } from '@italent/api';
import { and, commandLedger, eq, grantMembership, permissionAdmins, withTenant, type Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { objectCatalog } from '../../apps/api/src/modules/permission/catalog.js';
import { provisionTenant } from '../../apps/api/src/modules/platform/provisioning.js';
import { BASE as PERMISSION, createProfile, grant, makeGrantable, setObjectPermission } from './AC-PRM-support.js';
import type { PermissionWorld } from './AC-PRM-support.js';
import { SOURCE_OBJECT, resultWorld, startPath } from './AC-CMD-F553-support.js';
import { SCENES, START } from './AC-ESIGN-F505-s2-support.js';
import { failWith500, withLedgerFault } from './support/f537-rollback.js';
import { newUser, seedOperator } from './support/platform-api.js';
import { cmd, tenantApi, type RequestOptions } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const BE16 = '/api/tenant/onboarding/integration';
const resultOf = (key: string) => `/api/tenant/commands/${key}/result`;
const clock = new Date('2026-11-21T08:00:00Z');

async function json<T>(response: Response, status: number): Promise<T> {
  const text = await response.text();
  expect(response.status, text).toBe(status);
  return JSON.parse(text) as T;
}

/** 某对象的整套权限：全部字段可看可编辑、全部按钮、三类数据操作。 */
function fullPermission(objectCode: string) {
  const definition = objectCatalog.get(objectCode)!;
  return {
    dataOperations: { create: true, update: true, delete: true },
    fields: definition.fields.map(({ code, system }) => ({ fieldCode: code, view: true, edit: !system })),
    buttons: definition.buttons.map(({ code, level }) => ({ buttonCode: code, level })),
  };
}

/** 持久化的权限世界：管理员经真实权限 API 给操作人授身份、设数据范围，之后同样经 API 撤销。 */
async function permissionWorld(db: Db, tenantId: string, admin: { id: string }, provisioned = false) {
  const as = { user: admin.id, tenant: tenantId };
  const api = tenantApi(db, { authorize: undefined, clock: () => clock });
  // 开通租户时第一管理员已落记录；只有手工搭建的租户才需要补开通
  const adminRecord = provisioned
    ? (
        await json<{ items: { id: string; userId: string }[] }>(
          await api.request('GET', `${PERMISSION}/admins`, as),
          200,
        )
      ).items.find((item) => item.userId === admin.id)!
    : await bootstrapTenantAdmin(db, { tenantId, userId: admin.id }, cmd());
  const world = { db, admin, adminRecord, api, asAdmin: as, tenant: { id: tenantId } } as unknown as PermissionWorld;
  const scopes = new Map<string, number>();
  return {
    /** 给用户授一个带 objectCodes 全权限的自建身份，返回授权记录供撤销。 */
    async grantObjects(userId: string, objectCodes: string[]) {
      const profile = await createProfile(world, `ZZ_F599_${uniqueSuffix()}`);
      for (const code of objectCodes) {
        const set = await setObjectPermission(world, profile, fullPermission(code), code);
        expect(set.status, await set.clone().text()).toBe(200);
      }
      await makeGrantable(world, [profile.id]);
      const granted = await json<{ id: string; revision: number }>(await grant(world, userId, profile.id), 201);
      return granted;
    },
    async revokeGrant(granted: { id: string; revision: number }) {
      const response = await api.request('POST', `${PERMISSION}/grants/${granted.id}/revoke`, {
        ...as,
        ifMatch: granted.revision,
      });
      expect(response.status, await response.clone().text()).toBe(200);
    },
    /** 把用户在 TenantBase 的数据范围设成指定组织（不含下级）；空数组即撤销全部范围。 */
    async setScope(userId: string, orgIds: string[]) {
      const response = await api.request('PUT', `${PERMISSION}/scopes/${userId}/TenantBase`, {
        ...as,
        ifMatch: scopes.get(userId) ?? 0,
        body: { kind: 'org_range', orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: false })) },
      });
      const saved = await json<{ revision: number }>(response, 200);
      scopes.set(userId, saved.revision);
    },
    /** 租户管理员身份没有撤销接口：直接把记录置为已撤销，授权器按库内现状判定（配置对象只认管理员身份）。 */
    async revokeAdmin(userId: string) {
      await withTenant(db, tenantId, (tx) =>
        tx
          .update(permissionAdmins)
          .set({ status: 'revoked' })
          .where(and(eq(permissionAdmins.userId, userId), eq(permissionAdmins.tenantId, tenantId))),
      );
    },
    async makeAdmin(userId: string) {
      const response = await api.request('POST', `${PERMISSION}/admins`, {
        ...as,
        body: { userId, role: 'tenant_admin', grantableAdminRoles: [], grantableProfileIds: [] },
      });
      expect(response.status, await response.clone().text()).toBe(201);
    },
  };
}

/** 原键回查：404，且 HTTP 原始正文（两次 Response.text()）与“从未存在的键”逐字相同，不含命令类型、回滚状态与时间。 */
async function expectHiddenLikeMissing(api: ReturnType<typeof tenantApi>, as: RequestOptions, key: string) {
  const [hiddenResponse, missingResponse] = [
    await api.request('GET', resultOf(key), as),
    await api.request('GET', resultOf(randomUUID()), as),
  ];
  const [hidden, missing] = [await hiddenResponse.text(), await missingResponse.text()];
  expect(hiddenResponse.status, hidden).toBe(404);
  expect(missingResponse.status, missing).toBe(404);
  expect(hidden).toBe(missing);
  for (const leaked of ['not_executed', 'commandType', 'completedAt', 'httpStatus', 'rollback'])
    expect(hidden).not.toContain(leaked);
}

type Ledger = Record<string, unknown>;
type Variant = readonly [label: string, mutate: (body: Ledger) => Ledger];
const setTo = (field: string, value: unknown): Variant => [
  `${field}=${JSON.stringify(value)}`,
  (body) => ({ ...body, [field]: value }),
];
const missingField = (field: string): Variant => [
  `缺 ${field}`,
  (body) => Object.fromEntries(Object.entries(body).filter(([name]) => name !== field)),
];
/** 作废行登记了复核字段但值非法：台账被写坏（5xx 回滚后的异常台账）时必须失败即关闭，而不是当作“没登记”。 */
const ILLEGAL_REF: readonly Variant[] = [
  setTo('ref', null),
  setTo('ref', 7),
  setTo('ref', {}),
  setTo('ref', []),
  setTo('ref', ''),
  setTo('ref', 'not-a-uuid'),
];
const ILLEGAL_ORG_IDS: readonly Variant[] = [
  setTo('orgIds', null),
  setTo('orgIds', 'not-an-array'),
  setTo('orgIds', 7),
  setTo('orgIds', {}),
  setTo('orgIds', []),
  setTo('orgIds', [7]),
  setTo('orgIds', [randomUUID(), null]),
];

async function ledgerRow(db: Db, tenantId: string, key: string) {
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .select()
      .from(commandLedger)
      .where(and(eq(commandLedger.tenantId, tenantId), eq(commandLedger.commandId, key))),
  );
  return row!;
}

/**
 * 台账表对租户角色只开放 INSERT，故“异常台账”用复制原作废行、改坏复核字段另插一行来构造（新命令 ID、同发起人与命令类型）；
 * 用仍然有权的账号按这个新键回查：必须 404 且正文与不存在的键逐字相同。
 * 原键不动，改坏之后仍得 200 未执行（保证拦下的是“值非法”，不是把合法回查一并挡掉）。
 */
async function expectFailClosed(
  target: { db: Db; tenantId: string; key: string; api: ReturnType<typeof tenantApi>; as: RequestOptions },
  [, mutate]: Variant,
) {
  const original = await ledgerRow(target.db, target.tenantId, target.key);
  const broken = randomUUID();
  await withTenant(target.db, target.tenantId, (tx) =>
    tx
      .insert(commandLedger)
      .values({ ...original, commandId: broken, responseBody: mutate(original.responseBody as Ledger) }),
  );
  await expectHiddenLikeMissing(target.api, target.as, broken);
  await expectNotExecuted(target.api, target.as, target.key);
}

async function expectNotExecuted(api: ReturnType<typeof tenantApi>, as: RequestOptions, key: string) {
  const body = await json<object>(await api.request('GET', resultOf(key), as), 200);
  expect(body).toMatchObject({ status: 'not_executed', commandType: expect.any(String) });
}

/** 故障请求先留下作废行，再让同一账号经权限 API 持久化获得来源编辑权与数据范围，返回生产授权器的回查入口。 */
async function esignVoided(scene: (typeof SCENES)[number]) {
  const w = await resultWorld(database().db, scene);
  // 首次任务过期后才能再发起；故障请求走真实路由，台账写入后抛 5xx，业务与台账回滚、只留作废行
  const later = new Date(START.getTime() + 90 * 86_400_000);
  const faulty = tenantApi(withLedgerFault(w.db, failWith500), { clock: () => later });
  const key = randomUUID();
  const failed = await faulty.request('POST', startPath(scene, w.sourceId), {
    ...w.as,
    ifMatch: w.asContext.expectedRevision,
    idempotencyKey: key,
    body: { templateIds: [w.templateId] },
  });
  expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);

  const admin = await newUser(w.db, 'ZZ_F599_ESIGN_ADMIN');
  await grantMembership(w.db, { tenantId: w.tenantId, userId: admin.id, expectedRevision: 0 }, cmd());
  const permissions = await permissionWorld(w.db, w.tenantId, admin);
  const granted = await permissions.grantObjects(w.userId, [SOURCE_OBJECT[scene]]);
  await permissions.setScope(w.userId, [w.department.id]);
  // 入职记录 11-01 才生效；回查按租户当日取“当前在管人员”，所以钟点取过期后的 later，来源才落在数据范围内
  const api = tenantApi(w.db, { authorize: undefined, clock: () => later });
  return { w, key, api, permissions, granted };
}

describe.each(SCENES)('AC-CMD-F599 ESIGN 源签署任务作废回执（%s）', (scene) => {
  it('撤销来源编辑权身份授权后原键回查 404；撤权前同一账号仍得未执行', async () => {
    const { w, key, api, permissions, granted } = await esignVoided(scene);
    await expectNotExecuted(api, w.as, key);
    await permissions.revokeGrant(granted);
    await expectHiddenLikeMissing(api, w.as, key);
  });
});

describe.each(SCENES)('AC-CMD-F599 ESIGN 源签署任务异常台账失败即关闭（%s）', (scene) => {
  let target: Parameters<typeof expectFailClosed>[0];
  beforeAll(async () => {
    const { w, key, api } = await esignVoided(scene);
    target = { db: w.db, tenantId: w.tenantId, key, api, as: w.as };
    await expectNotExecuted(api, w.as, key);
  });
  it.each([...ILLEGAL_REF, missingField('ref'), setTo('orgIds', null), setTo('orgIds', 7)])(
    '作废行 %s：账号仍有权也一律 404',
    (...variant) => expectFailClosed(target, variant),
  );
});

async function configFixture(db: Db) {
  const ops = await seedOperator(db, 'ZZ_F599_OPS');
  const admin = await newUser(db, 'ZZ_F599_ADMIN');
  const home = await provisionTenant(
    db,
    {
      code: `ZZ_F599_${uniqueSuffix()}`,
      name: 'ZZ_F599',
      firstAdminUserId: admin.id,
      exceptionAdminUserId: admin.id,
    },
    cmd(ops.id),
    clock,
  );
  const tenantId = home.tenant.id;
  const adminAs = { user: admin.id, tenant: tenantId };
  const permissions = await permissionWorld(db, tenantId, admin, true);
  const operator = await newUser(db, 'ZZ_F599_OPERATOR');
  await grantMembership(db, { tenantId, userId: operator.id, expectedRevision: 0 }, cmd(ops.id));
  await permissions.makeAdmin(operator.id);
  const as = { user: operator.id, tenant: tenantId };
  const real = tenantApi(db, { authorize: undefined, clock: () => clock });
  // withLedgerFault 的故障只触发一次，每次故障请求都要新建
  const faulty = () => tenantApi(withLedgerFault(db, failWith500), { authorize: undefined, clock: () => clock });
  const fixtureApi = tenantApi(db, { clock: () => clock });
  const org = async (label: string) => {
    const response = await fixtureApi.request('POST', '/api/tenant/org/organizations', {
      ...adminAs,
      ifMatch: 0,
      body: { name: label, establishedOn: '2026-01-01', parents: { admin: { parentId: tenantId } } },
    });
    return (await json<{ id: string }>(response, 201)).id;
  };
  const send = (api: typeof real, method: string, path: string, options: RequestOptions = {}) =>
    api.request(method, path, { ...as, ...options });
  /** 夹具数据一律由租户第一管理员建，不占用被撤权的操作人。 */
  const sendAsAdmin = (method: string, path: string, options: RequestOptions = {}) =>
    real.request(method, path, { ...adminAs, ...options });
  return { as, real, faulty, send, sendAsAdmin, org, permissions, operator };
}

const poolBody = (code: string) => ({
  code,
  name: 'ZZ_F599_任务',
  category: 'probation_assessment',
  action: { type: 'assessment', assessmentType: 'probation', name: 'ZZ_F599_考核' },
});

describe('AC-CMD-F599 融入任务池作废回执', () => {
  const path = `${BE16}/task-pool`;
  it.each([
    ['POST 创建', 'POST'],
    ['PATCH 编辑', 'PATCH'],
    ['DELETE 删除', 'DELETE'],
  ] as const)('%s：撤销任务池写权限后原键回查 404；撤权前同一账号仍得未执行', async (_label, method) => {
    const w = await configFixture(database().db);
    const created = async () => {
      const response = await w.sendAsAdmin('POST', path, { ifMatch: 0, body: poolBody(`ZZ_F599_${uniqueSuffix()}`) });
      return (await json<{ id: string }>(response, 201)).id;
    };
    const key = randomUUID();
    const target = method === 'POST' ? undefined : await created();
    const failed = await w.send(w.faulty(), method, target ? `${path}/${target}` : path, {
      ifMatch: method === 'POST' ? 0 : 1,
      idempotencyKey: key,
      ...(method === 'POST' ? { body: poolBody(`ZZ_F599_${uniqueSuffix()}`) } : {}),
      ...(method === 'PATCH' ? { body: { name: 'ZZ_F599_改名' } } : {}),
    });
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    await expectNotExecuted(w.real, w.as, key);
    await w.permissions.revokeAdmin(w.operator.id);
    await expectHiddenLikeMissing(w.real, w.as, key);
  });
});

describe('AC-CMD-F599 融入任务池异常台账失败即关闭', () => {
  const path = `${BE16}/task-pool`;
  const targets = new Map<string, Parameters<typeof expectFailClosed>[0]>();
  beforeAll(async () => {
    const w = await configFixture(database().db);
    const { db } = database();
    for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
      const key = randomUUID();
      const created =
        method === 'POST'
          ? undefined
          : await w.sendAsAdmin('POST', path, { ifMatch: 0, body: poolBody(`ZZ_F599_${uniqueSuffix()}`) });
      const id = created ? (await json<{ id: string }>(created, 201)).id : undefined;
      const failed = await w.send(w.faulty(), method, id ? `${path}/${id}` : path, {
        ifMatch: method === 'POST' ? 0 : 1,
        idempotencyKey: key,
        ...(method === 'POST' ? { body: poolBody(`ZZ_F599_${uniqueSuffix()}`) } : {}),
        ...(method === 'PATCH' ? { body: { name: 'ZZ_F599_改名' } } : {}),
      });
      expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
      await expectNotExecuted(w.real, w.as, key);
      targets.set(method, { db, tenantId: w.as.tenant, key, api: w.real, as: w.as });
    }
  });
  it.each(
    ['POST', 'PATCH', 'DELETE'].flatMap((method) => [
      [method, setTo('ref', 7)],
      [method, setTo('orgIds', null)],
    ]),
  )('%s 作废行 %#：登记了复核字段但值非法，账号仍有权也一律 404', async (method, variant) =>
    expectFailClosed(targets.get(method as string)!, variant as Variant),
  );
});

describe('AC-CMD-F599 融入方案作废回执', () => {
  let w: Awaited<ReturnType<typeof configFixture>>;
  let orgA: string;
  let orgB: string;
  let poolId: string;
  beforeAll(async () => {
    w = await configFixture(database().db);
    orgA = await w.org('ZZ_F599_组织甲');
    orgB = await w.org('ZZ_F599_组织乙');
    const pool = await w.sendAsAdmin('POST', `${BE16}/task-pool`, { ifMatch: 0, body: poolBody('ZZ_F599_POOL') });
    poolId = (await json<{ id: string }>(pool, 201)).id;
  });
  const path = `${BE16}/schemes`;
  let priority = 2100;
  const body = (orgIds = [orgA]) => ({
    name: { 'zh-CN': 'ZZ_F599_方案' },
    priority: priority++,
    orgIds,
    stages: [
      {
        name: 'ZZ_F599_第二周',
        start: { unit: 'week', ordinal: 2 },
        due: { unit: 'week', ordinal: 3 },
        tasks: [
          {
            poolTaskId: poolId,
            start: { unit: 'week', ordinal: 2 },
            due: { unit: 'day', ordinal: 14 },
            assignee: { type: 'employee' },
            employeeVisible: true,
            reminder: { mode: 'inherit' },
          },
        ],
      },
    ],
  });
  const created = async (orgIds = [orgA]) => {
    const response = await w.sendAsAdmin('POST', path, { ifMatch: 0, body: body(orgIds) });
    return json<{ id: string }>(response, 201);
  };
  /** 每个用例用独立操作人，范围与授权互不影响。 */
  async function operatorWorld() {
    const { db } = database();
    const user = await newUser(db, 'ZZ_F599_SCHEME_OPERATOR');
    const tenantId = w.as.tenant;
    await grantMembership(db, { tenantId, userId: user.id, expectedRevision: 0 }, cmd());
    await w.permissions.makeAdmin(user.id);
    await w.permissions.setScope(user.id, [orgA, orgB]);
    const as = { user: user.id, tenant: tenantId };
    const send = (api: typeof w.real, method: string, target: string, options: RequestOptions = {}) =>
      api.request(method, target, { ...as, ...options });
    return { as, user, send };
  }

  it('POST 创建：撤销方案写权限后原键回查 404；撤权前同一账号仍得未执行', async () => {
    const o = await operatorWorld();
    const key = randomUUID();
    const failed = await o.send(w.faulty(), 'POST', path, { ifMatch: 0, idempotencyKey: key, body: body() });
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    await expectNotExecuted(w.real, o.as, key);
    await w.permissions.revokeAdmin(o.user.id);
    await expectHiddenLikeMissing(w.real, o.as, key);
  });

  it('PATCH 编辑：撤销方案写权限后原键回查 404；撤权前同一账号仍得未执行', async () => {
    const o = await operatorWorld();
    const { id } = await created();
    const key = randomUUID();
    const failed = await o.send(w.faulty(), 'PATCH', `${path}/${id}`, {
      ifMatch: 1,
      idempotencyKey: key,
      body: { name: { 'zh-CN': 'ZZ_F599_改名' } },
    });
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    await expectNotExecuted(w.real, o.as, key);
    await w.permissions.revokeAdmin(o.user.id);
    await expectHiddenLikeMissing(w.real, o.as, key);
  });

  it('DELETE 删除：配置范围撤到不含方案所在组织后原键回查 404；撤权前同一账号仍得未执行', async () => {
    const o = await operatorWorld();
    const { id } = await created();
    const key = randomUUID();
    const failed = await o.send(w.faulty(), 'DELETE', `${path}/${id}`, { ifMatch: 1, idempotencyKey: key });
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    await expectNotExecuted(w.real, o.as, key);
    await w.permissions.setScope(o.as.user, [orgB]);
    await expectHiddenLikeMissing(w.real, o.as, key);
  });

  it('POST 创建（P2-1）：目标组织被移出配置范围后原键回查 404，对象引用为空也复核请求的目标组织', async () => {
    const o = await operatorWorld();
    const key = randomUUID();
    const failed = await o.send(w.faulty(), 'POST', path, {
      ifMatch: 0,
      idempotencyKey: key,
      body: body([orgA, orgB]),
    });
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    await expectNotExecuted(w.real, o.as, key);
    await w.permissions.setScope(o.as.user, [orgA]);
    await expectHiddenLikeMissing(w.real, o.as, key);
  });

  it('PATCH 改组织（P2-1）：请求的新目标组织被移出配置范围后原键回查 404；方案本身仍在范围内', async () => {
    const o = await operatorWorld();
    const { id } = await created();
    const key = randomUUID();
    const failed = await o.send(w.faulty(), 'PATCH', `${path}/${id}`, {
      ifMatch: 1,
      idempotencyKey: key,
      body: { orgIds: [orgA, orgB] },
    });
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    await expectNotExecuted(w.real, o.as, key);
    await w.permissions.setScope(o.as.user, [orgA]);
    await expectHiddenLikeMissing(w.real, o.as, key);
  });

  describe('异常台账失败即关闭', () => {
    const targets = new Map<string, Parameters<typeof expectFailClosed>[0]>();
    beforeAll(async () => {
      const o = await operatorWorld();
      const { db } = database();
      const plan = {
        POST: async () => ({ method: 'POST', target: path, ifMatch: 0, body: body([orgA, orgB]) }),
        PATCH_ORGS: async () => ({
          method: 'PATCH',
          target: `${path}/${(await created()).id}`,
          ifMatch: 1,
          body: { orgIds: [orgA, orgB] },
        }),
        PATCH_PLAIN: async () => ({
          method: 'PATCH',
          target: `${path}/${(await created()).id}`,
          ifMatch: 1,
          body: { name: { 'zh-CN': 'ZZ_F599_改名' } },
        }),
        DELETE: async () => ({ method: 'DELETE', target: `${path}/${(await created()).id}`, ifMatch: 1 }),
      };
      for (const [name, prepare] of Object.entries(plan)) {
        const { method, target, ifMatch, ...rest } = await prepare();
        const key = randomUUID();
        const failed = await o.send(w.faulty(), method, target, { ifMatch, idempotencyKey: key, ...rest });
        expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
        await expectNotExecuted(w.real, o.as, key);
        targets.set(name, { db, tenantId: o.as.tenant, key, api: w.real, as: o.as });
      }
    });
    it.each([...ILLEGAL_ORG_IDS, missingField('orgIds')])('POST 创建，作废行 %s：一律 404', (...variant) =>
      expectFailClosed(targets.get('POST')!, variant),
    );
    it.each(ILLEGAL_ORG_IDS)('PATCH 改组织，作废行 %s：一律 404', (...variant) =>
      expectFailClosed(targets.get('PATCH_ORGS')!, variant),
    );
    it.each([...ILLEGAL_REF, missingField('ref')])('PATCH 未改组织，作废行 %s：一律 404', (...variant) =>
      expectFailClosed(targets.get('PATCH_PLAIN')!, variant),
    );
    it.each([...ILLEGAL_REF, missingField('ref')])('DELETE，作废行 %s：一律 404', (...variant) =>
      expectFailClosed(targets.get('DELETE')!, variant),
    );
    it('合法省略 orgIds 的 PATCH / DELETE 仍走方案点查：方案在范围内 200 未执行', async () => {
      for (const name of ['PATCH_PLAIN', 'DELETE']) {
        const { api, as, key } = targets.get(name)!;
        expect(JSON.stringify((await ledgerRow(database().db, as.tenant as string, key)).responseBody)).not.toContain(
          'orgIds',
        );
        await expectNotExecuted(api, as, key);
      }
    });
  });
});
