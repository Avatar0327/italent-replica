import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { type Db, employmentCycles, eq, onboardingIntegrationTasks, withTenant } from '@italent/db';
import type { IntegrationMatchFacts } from '../../../apps/api/src/modules/onboarding/integration-schemes-input.js';
import { registerScopeProvider } from '../../../apps/api/src/modules/permission/module-access.js';
import { employmentSession } from '../AC-EMP-support.js';
import { hireBody } from '../AC-EN-BE2a-support.js';
import { tenantApi } from './tenant-api.js';
import { uniqueSuffix } from './unique.js';

/** BE-16 16b-2 融入计划 / 视图验收夹具：两个方案、可按组织起员工与计划、受限授权器（第 2 轮从主用例文件抽出）。 */
// 可信端口按需加载：路由与权限用例不依赖端口，旧实现下按断言失败而不是模块缺失失败。
export const ports = () => import('../../../apps/api/src/modules/onboarding/integration-plans.js');
export const now = new Date('2026-11-21T08:00:00Z');
export const entry = '2026-11-18';
export const base = '/api/tenant/onboarding/integration';
export const EMPLOYMENT = 'TenantBase.EmploymentRecord';
export const PLAN = 'TenantBase.OnboardingIntegration';
/** 融入对象全部字段编码（标准 HR 身份同口径）：受限授权器未指定字段时按全量查看。 */
export const PLAN_FIELDS = [
  'assignees',
  'completedAt',
  'createdAt',
  'createdBy',
  'cycleId',
  'description',
  'dueOn',
  'formValues',
  'id',
  'name',
  'previousVersionId',
  'revision',
  'schemeId',
  'startOn',
  'status',
  'tenantId',
  'updatedAt',
  'versionId',
  'versionNo',
];
export const day = (ordinal: number) => ({ unit: 'day', ordinal }) as const;

export type World = Awaited<ReturnType<typeof world>>;

/** 方案甲：三个任务——已逾期、即将到期（提醒 3 天）、尚未开始；方案乙：单任务。 */
export async function world(database: () => { db: Db }, label: string, timezone = 'UTC') {
  const { db } = database();
  const s = await employmentSession(db, label, { timezone });
  s.setNow(now.toISOString());
  const tenantId = s.tenant.id;
  const as = { user: s.user.id, tenant: tenantId };
  const api = tenantApi(db, { clock: () => now });
  const post = async (path: string, body: unknown) => {
    const response = await api.request('POST', `${base}${path}`, { ...as, ifMatch: 0, body });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as { id: string; revision: number };
  };
  const pool = async (code: string, assessmentType: 'probation' | 'regularization') =>
    (
      await post('/task-pool', {
        code: `ZZ_BE16_${code}_${uniqueSuffix()}`,
        name: `ZZ_BE16_${code}`,
        category: 'probation_assessment',
        action: { type: 'assessment', assessmentType, name: `ZZ_BE16_${code}` },
      })
    ).id;
  const orgA = (await s.org('ZZ_BE16_部门甲', { establishedOn: '2026-01-01' })).id;
  const orgB = (await s.org('ZZ_BE16_部门乙', { establishedOn: '2026-01-01' })).id;
  const task = (poolTaskId: string, start: number, due: number) => ({
    poolTaskId,
    start: day(start),
    due: day(due),
    assignee: { type: 'employee' },
    employeeVisible: true,
    reminder: { mode: 'inherit' },
  });
  const [p1, p2, p3] = [
    await pool('逾期', 'probation'),
    await pool('临期', 'regularization'),
    await pool('待开', 'probation'),
  ];
  const stage = (tasks: unknown[]) => [{ name: 'ZZ_BE16_第一阶段', start: day(1), due: day(30), tasks }];
  const schemeA = await post('/schemes', {
    name: { 'zh-CN': 'ZZ_BE16_方案甲' },
    orgIds: [orgA],
    reminder: { mode: 'on', days: 3 },
    stages: stage([task(p1, 1, 1), task(p2, 1, 5), task(p3, 10, 20)]),
  });
  const schemeB = await post('/schemes', {
    name: { 'zh-CN': 'ZZ_BE16_方案乙' },
    orgIds: [orgB],
    stages: stage([task(p1, 1, 5)]),
  });

  /** 建员工并办理入职（默认已到生效日），返回人员与任职周期。 */
  async function hire(name: string, orgId: string, effectiveDate = entry, extra: Record<string, unknown> = {}) {
    const employee = await s.employee(name);
    await s.business(employee.id, hireBody(orgId, effectiveDate, extra), employee.revision);
    const cycleId = await withTenant(db, tenantId, async (tx) => {
      const [cycle] = await tx.select().from(employmentCycles).where(eq(employmentCycles.employeeId, employee.id));
      return cycle!.id;
    });
    return { employeeId: employee.id, cycleId };
  }
  const staff = async (name: string, orgId: string) => (await hire(name, orgId)).cycleId;
  /** 对已有员工办理后续任职业务（调动、实习转正等），按员工当前 revision 提交。 */
  async function business(employeeId: string, body: Record<string, unknown>) {
    return s.business(employeeId, body, (await s.getEmployee(employeeId)).revision);
  }
  let revision = 0;
  const ctx = (expectedRevision = 0) => ({
    tenantId,
    userId: s.user.id,
    timezone,
    expectedRevision,
    commandId: randomUUID(),
    now: new Date(now.getTime() + ++revision),
  });
  const facts = (orgId: string): IntegrationMatchFacts => ({ orgId });
  const run = <T>(fn: Parameters<typeof withTenant<T>>[2]) => withTenant(db, tenantId, fn);
  const start = (
    staffId: string,
    orgId: string,
    extra: { origin?: 'manual' | 'auto'; startKey?: string; sourceBusinessId?: string } = {},
  ) =>
    run(async (tx) =>
      (await ports()).startIntegrationPlan(tx, ctx(), { staffId, facts: facts(orgId), origin: 'manual', ...extra }),
    );
  const get = async (path: string, client = api) => client.request('GET', `${base}${path}`, as);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- 响应体按用例各自断言形状
  const json = async <T = Record<string, any>>(response: Response) => {
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as T;
  };
  const taskRows = (planId: string) =>
    run((tx) => tx.select().from(onboardingIntegrationTasks).where(eq(onboardingIntegrationTasks.planId, planId)));
  return {
    db,
    s,
    as,
    api,
    tenantId,
    orgA,
    orgB,
    schemeA,
    schemeB,
    staff,
    hire,
    business,
    ctx,
    run,
    start,
    get,
    json,
    taskRows,
  };
}

/** 按对象分别配置数据范围与可见字段的授权器（模拟标准角色之外的受限用户）。 */
export function restrictedAuthorizer(config: {
  employment: string[] | 'all';
  plan: string[] | 'all';
  fields?: string[];
}) {
  const authorizer = () => true;
  const scopeOf = (orgs: string[] | 'all') => ({
    all: orgs === 'all',
    orgIds: orgs === 'all' ? [] : orgs,
    personIds: [],
    hasDataPermission: true,
  });
  registerScopeProvider(authorizer, {
    authorize: async () => true,
    fields: async (_tenantId, _userId, objectCode) =>
      new Set(objectCode === PLAN ? (config.fields ?? PLAN_FIELDS) : ['*']),
    scope: async ({ objectCode }) => scopeOf(objectCode === EMPLOYMENT ? config.employment : config.plan),
  });
  return authorizer;
}

/** 受限用户的客户端；`at` 指定租户业务日当天的时刻，缺省为夹具当前时间。 */
export function restricted(world: World, config: Parameters<typeof restrictedAuthorizer>[0], at: Date = now) {
  return tenantApi(world.db, { authorize: restrictedAuthorizer(config), clock: () => at });
}

/** 指定业务日（UTC 租户）的管理员客户端，用于核对未来生效记录到期前后。 */
export function clientAt(world: World, date: string) {
  return tenantApi(world.db, { clock: () => new Date(`${date}T08:00:00Z`) });
}
