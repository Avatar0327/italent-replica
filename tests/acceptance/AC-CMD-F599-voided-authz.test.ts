/**
 * F-599（DEC-956、DEC-385③）：ESIGN 源签署任务 / 融入任务池 / 融入方案的作废回执与 16a-3b P2-2 同口径——
 * 存储故障留下作废台账行后，撤销写权限 / 受托范围，按原键回查一律 404，不披露命令类型、回滚状态与时间。
 * 有权时仍如实返回“未执行”，前端据此解锁重提（对照用例，保证登记授权没有把合法回查一并挡掉）。
 */
import { randomUUID } from 'node:crypto';
import type { Db } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { registerScopeProvider } from '../../apps/api/src/modules/permission/module-access.js';
import { provisionTenant } from '../../apps/api/src/modules/platform/provisioning.js';
import { SOURCE_OBJECT, resultWorld, startPath } from './AC-CMD-F553-support.js';
import { SCENES, START } from './AC-ESIGN-F505-s2-support.js';
import { controlledApi } from './AC-LNK-support.js';
import { failWith500, withLedgerFault } from './support/f537-rollback.js';
import { newUser, seedOperator } from './support/platform-api.js';
import { cmd, tenantApi, type RequestOptions } from './support/tenant-api.js';

const database = useTestDb();
const WRITE_ALIAS = 'tenant.employment.configuration.write';
const BASE = '/api/tenant/onboarding/integration';
const resultOf = (key: string) => `/api/tenant/commands/${key}/result`;
const clock = new Date('2026-11-21T08:00:00Z');

/** 撤权后的回查：404 信封，且正文不含任何可识别的命令信息。 */
async function expectNotFoundHidden(response: Response, ...leaks: (string | undefined)[]) {
  const text = await response.text();
  expect(response.status, text).toBe(404);
  for (const leaked of ['not_executed', 'commandType', 'completedAt', 'httpStatus', ...leaks].filter(Boolean))
    expect(text).not.toContain(leaked as string);
}

async function expectNotExecuted(response: Response) {
  const text = await response.clone().text();
  expect(response.status, text).toBe(200);
  expect(await response.json()).toMatchObject({ status: 'not_executed', commandType: expect.any(String) });
}

describe.each(SCENES)('AC-CMD-F599 ESIGN 源签署任务作废回执（%s）', (scene) => {
  it('撤销来源编辑权后原键回查 404；有权时仍返回未执行', async () => {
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
    const at = (grants: Parameters<typeof w.call>[0] = {}) => queryAt(w, key, grants);
    await expectNotExecuted(await at());
    const denied = await at({
      deny: ({ resource, action }) => resource === SOURCE_OBJECT[scene] && action === 'object.update',
    });
    await expectNotFoundHidden(denied, w.sourceId);
  });
});

/** 与 F-553 的 w.call 同法，但回查的是本测试自己的原键。 */
async function queryAt(
  w: Awaited<ReturnType<typeof resultWorld>>,
  key: string,
  grants: Parameters<Awaited<ReturnType<typeof resultWorld>>['call']>[0],
) {
  return controlledApi(w.db, w.tenantId, w.userId, grants ?? {}, START.toISOString())('GET', resultOf(key));
}

async function fixture(db: Db) {
  const ops = await seedOperator(db, 'ZZ_F599_OPS');
  const admin = await newUser(db, 'ZZ_F599_ADMIN');
  const home = await provisionTenant(
    db,
    { code: `ZZ_F599_${randomUUID()}`, name: 'ZZ_F599', firstAdminUserId: admin.id, exceptionAdminUserId: admin.id },
    cmd(ops.id),
    clock,
  );
  const tenantId = home.tenant.id;
  const as = { user: admin.id, tenant: tenantId };
  const real = tenantApi(db, { authorize: undefined, clock: () => clock });
  // withLedgerFault 的故障只触发一次，每次故障请求都要新建
  const faulty = () => tenantApi(withLedgerFault(db, failWith500), { authorize: undefined, clock: () => clock });
  const fixtureApi = tenantApi(db, { clock: () => clock });
  const send = (api: typeof real, method: string, path: string, options: RequestOptions = {}) =>
    api.request(method, path, { ...as, ...options });
  const org = async (label: string) => {
    const response = await fixtureApi.request('POST', '/api/tenant/org/organizations', {
      ...as,
      ifMatch: 0,
      body: { name: label, establishedOn: '2026-01-01', parents: { admin: { parentId: tenantId } } },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  };
  /** 受限回查：撤写权限别名，或把方案范围收窄到别的组织。 */
  const restricted = (options: { denyWrite?: boolean; orgIds?: string[] }) => {
    const authorize: Authorizer = (request) => !(options.denyWrite && request.action === WRITE_ALIAS);
    registerScopeProvider(authorize, {
      authorize: async (request) => authorize(request),
      fields: async () => new Set(['integrationSchemes', 'integrationTaskPool']),
      scope: async () => ({
        all: !options.orgIds,
        orgIds: options.orgIds ?? [],
        personIds: [],
        hasDataPermission: true,
      }),
    });
    return tenantApi(db, { authorize, clock: () => clock });
  };
  return { as, real, faulty, send, org, restricted };
}

const poolBody = (code: string) => ({
  code,
  name: 'ZZ_F599_任务',
  category: 'probation_assessment',
  action: { type: 'assessment', assessmentType: 'probation', name: 'ZZ_F599_考核' },
});

describe('AC-CMD-F599 融入任务池作废回执', () => {
  let w: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => {
    w = await fixture(database().db);
  });
  const path = `${BASE}/task-pool`;
  const created = async (code: string) => {
    const response = await w.send(w.real, 'POST', path, { ifMatch: 0, body: poolBody(code) });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string };
  };

  it.each([
    ['POST 创建', 'POST'],
    ['PATCH 编辑', 'PATCH'],
    ['DELETE 删除', 'DELETE'],
  ] as const)('%s：撤销任务池写权限后原键回查 404；有权时仍返回未执行', async (_label, method) => {
    const key = randomUUID();
    const target = method === 'POST' ? undefined : (await created(`ZZ_F599_${randomUUID()}`)).id;
    const failed = await w.send(w.faulty(), method, target ? `${path}/${target}` : path, {
      ifMatch: method === 'POST' ? 0 : 1,
      idempotencyKey: key,
      ...(method === 'POST' ? { body: poolBody(`ZZ_F599_${randomUUID()}`) } : {}),
      ...(method === 'PATCH' ? { body: { name: 'ZZ_F599_改名' } } : {}),
    });
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    await expectNotExecuted(await w.send(w.real, 'GET', resultOf(key)));
    await expectNotFoundHidden(await w.send(w.restricted({ denyWrite: true }), 'GET', resultOf(key)), target);
  });
});

describe('AC-CMD-F599 融入方案作废回执', () => {
  let w: Awaited<ReturnType<typeof fixture>>;
  let orgA: string;
  let orgB: string;
  let poolId: string;
  beforeAll(async () => {
    w = await fixture(database().db);
    orgA = await w.org('ZZ_F599_组织甲');
    orgB = await w.org('ZZ_F599_组织乙');
    const pool = await w.send(w.real, 'POST', `${BASE}/task-pool`, { ifMatch: 0, body: poolBody('ZZ_F599_POOL') });
    poolId = ((await pool.json()) as { id: string }).id;
  });
  const path = `${BASE}/schemes`;
  let priority = 2100;
  const body = () => ({
    name: { 'zh-CN': 'ZZ_F599_方案' },
    priority: priority++,
    orgIds: [orgA],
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
  const created = async () => {
    const response = await w.send(w.real, 'POST', path, { ifMatch: 0, body: body() });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string };
  };

  it('POST 创建：撤销方案写权限后原键回查 404；有权时仍返回未执行', async () => {
    const key = randomUUID();
    const failed = await w.send(w.faulty(), 'POST', path, { ifMatch: 0, idempotencyKey: key, body: body() });
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    await expectNotExecuted(await w.send(w.real, 'GET', resultOf(key)));
    await expectNotFoundHidden(await w.send(w.restricted({ denyWrite: true }), 'GET', resultOf(key)));
  });

  it.each(['PATCH', 'DELETE'] as const)('%s：撤销写权限或方案所在组织范围后原键回查 404', async (method) => {
    const { id } = await created();
    const key = randomUUID();
    const failed = await w.send(w.faulty(), method, `${path}/${id}`, {
      ifMatch: 1,
      idempotencyKey: key,
      ...(method === 'PATCH' ? { body: { name: { 'zh-CN': 'ZZ_F599_改名' } } } : {}),
    });
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    await expectNotExecuted(await w.send(w.real, 'GET', resultOf(key)));
    await expectNotFoundHidden(await w.send(w.restricted({ denyWrite: true }), 'GET', resultOf(key)), id);
    // 配置范围改到别的组织：方案已不在可管理范围内，与不存在一样
    await expectNotFoundHidden(await w.send(w.restricted({ orgIds: [orgB] }), 'GET', resultOf(key)), id);
  });
});
