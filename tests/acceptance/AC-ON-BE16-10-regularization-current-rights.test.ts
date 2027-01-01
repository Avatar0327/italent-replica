/**
 * F-617c AC-ON-BE16-10（第 2 轮 P2-1/2/3）：首发、批准回执、F-120 回查与重放都按当前授权复核（DEC-1016）。
 * 全程走 HTTP 与生产回执调度器；零写入按业务头、审批实例、绑定、台账与两侧 outbox 逐表核对。
 */
import { createPgDb, sql, withTenant, type Db } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, expect, it, onTestFinished } from 'vitest';
import { lockKey } from '../../apps/api/src/advisory-lock.js';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { commandExecutionKey } from '../../apps/api/src/commands.js';
import { rowsOf } from '../../apps/api/src/modules/approval/context.js';
import { registerScopeProvider, scopeAppOf } from '../../apps/api/src/modules/permission/module-access.js';
import { resolveDataScope } from '../../apps/api/src/modules/permission/scope-resolver.js';
import { EMPTY_SCOPE, type ScopeQuery, type ScopeTerm } from '../../apps/api/src/modules/permission/scope-types.js';
import { failWith500, withLedgerFault } from './support/f537-rollback.js';
import { type DenialTiming, reportSlowDenials, timedDenial } from './support/f803-denial-timing.js';
import { useSubjectMapping } from './support/f048.js';
import { base, EMPLOYMENT, PLAN, PLAN_FIELDS, restrictedAuthorizer } from './support/integration-plans-world.js';
import {
  EMPLOYMENT as EMPLOYMENT_API,
  ONBOARDING,
  regularizationWorld,
  type RegularizationWorld,
} from './support/integration-regularization-world.js';
import { tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const mapSubjects = useSubjectMapping();
const world = (label: string) => regularizationWorld(database().db, label);
const resultOf = (commandId: string) => `/api/tenant/commands/${commandId}/result`;
const apiWith = (w: RegularizationWorld, authorize: Authorizer, db: Db = database().db) =>
  tenantApi(db, { clock: w.clock, authorize });
/** 只撤任职数据范围：融入计划范围与其余授权齐全。 */
const outOfScope = (employment: string[] = []) => restrictedAuthorizer({ employment, plan: 'all' });
/** 断连夹具每次 pg_terminate_backend 的返回：终止失败时随后的人工抛错同样得 404，须在请求后断言为 true。 */
const terminated: unknown[] = [];
type Given = ScopeTerm[] | 'policy' | 'close' | undefined;
/** 按范围查询给维度（'policy' 按库里真实策略解析）：不给维度的查询与其余对象全开，其余授权齐全。 */
const scopedBy = (terms: (query: ScopeQuery) => Given | Promise<Given>) => {
  const authorize: Authorizer = () => true;
  registerScopeProvider(authorize, {
    authorize: async () => true,
    fields: async (_tenant, _user, code) => new Set(code === PLAN ? PLAN_FIELDS : ['*']),
    scope: async (query, tx) => {
      const given = await terms(query);
      // 'close'：另开连接终止本事务所在的后端（租户事务内的角色无权自终止）后即失败，模拟复核途中连接关闭（只真 PG）
      if (given === 'close') {
        const [own] = rowsOf<{ pid: number }>(await tx!.execute(sql`SELECT pg_backend_pid()::int AS pid`));
        const ended = await database().db.execute(sql`SELECT pg_terminate_backend(${own!.pid}) AS ok`);
        terminated.push(rowsOf<{ ok: boolean }>(ended)[0]?.ok);
        throw new Error('复核途中连接已被终止');
      }
      if (given === 'policy')
        return tx
          ? resolveDataScope(tx, query)
          : withTenant(database().db, query.tenantId, (t) => resolveDataScope(t, query));
      return given
        ? { ...EMPTY_SCOPE, hasDataPermission: true, terms: given }
        : { ...EMPTY_SCOPE, all: true, hasDataPermission: true };
    },
  });
  return authorize;
};
/** 本测试库的另一个连接池（不占用被测连接池）。 */
const anotherPool = async (max: number) => {
  const [own] = rowsOf<{ name: string }>(await database().db.execute(sql`SELECT current_database() AS name`));
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `/${own!.name}`;
  return createPgDb(url.toString(), { max });
};
/** 「连接被关」用例另用一个连接池：驱动会在被关连接上留下永不结束的 rollback，此池不 end()，删库时由 FORCE 断开。 */
const closingApi = async (w: RegularizationWorld, authorize: Authorizer) =>
  tenantApi((await anotherPool(2)).db, { clock: w.clock, authorize });
/** 任职数据范围只有给定的维度（按业务日解析），其余同 outOfScope。 */
const employmentTerms = (terms: (asOf: string) => ScopeTerm[]) =>
  scopedBy(({ objectCode, asOf }) => (objectCode === EMPLOYMENT ? terms(asOf) : undefined));
const usingUser = (creatorId: string): ScopeTerm[] => [
  { dimension: 'using_user', orgIds: [], personIds: [], creatorId },
];
/** 任职数据范围只有“使用用户”维度（本人建的员工与业务）。 */
const ownRecordsOnly = (creatorId: string) => employmentTerms(() => usingUser(creatorId));
/** 实体范围与写权全开，只单设任职详情页（页面兼数据源）范围，即页面策略覆盖实体；不给维度时详情页也全开。 */
const detailPage = (terms?: ScopeTerm[] | 'policy' | 'close') =>
  scopedBy(({ pageCode }) => (pageCode === `${EMPLOYMENT}.detail` ? terms : undefined));
/** 第 7 轮审查 P2 的配置：任职详情页策略只有「组织关系／HRBP」，HR 对应人员担任 201 个生效组织的 HRBP（根节点超 200）。 */
const hrbpOverflow = async (w: RegularizationWorld) => {
  const person = await w.employee('详情页 HRBP');
  await w.rows(sql`INSERT INTO permission_user_person_links(tenant_id, user_id, employee_id)
    VALUES (${w.tenant.id}, ${w.hr.id}::uuid, ${person.id}::uuid)`);
  await w.rows(sql`WITH o AS (INSERT INTO org_objects(id, tenant_id)
      SELECT gen_random_uuid(), ${w.tenant.id} FROM generate_series(1, 201) RETURNING id)
    INSERT INTO org_versions(id, tenant_id, org_id, version_no, start_date, code, name, full_name, hrbp_id)
    SELECT gen_random_uuid(), ${w.tenant.id}, id, 1, '2025-01-01', 'F617C_' || id, 'HRBP 组织', 'HRBP 组织',
      ${person.id}::uuid FROM o`);
  await w.rows(sql`WITH p AS (INSERT INTO permission_scope_policies(tenant_id, app_code, object_code, target_kind,
      target_code) VALUES (${w.tenant.id}, ${scopeAppOf(EMPLOYMENT)}, ${EMPLOYMENT}, 'page', ${`${EMPLOYMENT}.detail`})
      RETURNING id)
    INSERT INTO permission_scope_policy_rules(tenant_id, policy_id, dimension, role_code)
    SELECT ${w.tenant.id}, id, 'organization', 'hrbp' FROM p`);
};
/** 任职数据范围只剩一个部门（按组织查在岗人员）：调入该部门的员工在范围内，仍归原部门的旧单按部门落在范围外。 */
const departmentOnly = (tenantId: string, orgId: string) =>
  employmentTerms((asOf) => [
    {
      dimension: 'organization',
      orgIds: [orgId],
      personIds: [],
      personQuery: { kind: 'organization', tenantId, asOf },
    },
  ]);
/** 只有融入办理权：任职对象、任职按钮与任职数据范围一律拒绝（源业务权限全撤），融入对象与其余授权齐全。 */
const integrationOnly = () => {
  const authorize: Authorizer = (request) => !request.resource?.includes('Employment');
  registerScopeProvider(authorize, {
    authorize: async (request) => authorize(request),
    fields: async (_tenant, _user, code) => new Set(code === PLAN ? PLAN_FIELDS : code === EMPLOYMENT ? [] : ['*']),
    scope: async ({ objectCode }) =>
      objectCode === EMPLOYMENT ? EMPTY_SCOPE : { ...EMPTY_SCOPE, all: true, hasDataPermission: true },
  });
  return authorize;
};
/** 台账里复制一条同发起人、同响应的命令，但没有对应绑定：对照“缺绑定”。 */
const orphanOf = (w: RegularizationWorld, from: string, to: string) =>
  w.rows(sql`INSERT INTO command_ledger (tenant_id, command_id, request_hash, response_status, response_body,
      created_at, actor_user_id, command_type)
    SELECT tenant_id, ${to}::text, request_hash, response_status, response_body, created_at, actor_user_id,
      command_type FROM command_ledger WHERE tenant_id=${w.tenant.id} AND command_id=${from}`);
const errorOf = async (response: Response) =>
  ((await response.json()) as { error: { code: string; details?: { reason?: string } } }).error;
/** 互斥用例的共同前置：HR 建的试用员工与 HR 名下待发起的融入任务；apply() 由他人从原入口提交转正申请（审批中）。 */
const mutexCase = async (w: RegularizationWorld, extra: string[] = []) => {
  const due = await w.probationer('融入申请员工', { createdBy: w.hr.id });
  const { plan } = await w.startPlan(w.hr.id, extra);
  const { task } = await w.planFor(due.employeeId);
  const items = [{ employeeId: due.employeeId, revision: await w.employeeRevision(due.employeeId) }];
  const body = { mode: 'application', probationResult: 'normal', effectiveDate: '2026-12-01', items };
  const bodies: unknown[] = [];
  const deny = async (api: ReturnType<typeof apiWith>, commandId?: string) => {
    const denied = await w.launchWith(api, task.id, task.revision, w.hr.id, commandId);
    expect(denied.status, await denied.clone().text()).toBe(404);
    bodies.push(await denied.json());
  };
  const apply = async () => {
    const path = `${EMPLOYMENT_API}/regularizations`;
    const applied = await w.request(await w.member('转正申请人'), 'POST', path, { body });
    const [original] = ((await applied.json()) as { items: { status: string; businessId: string }[] }).items;
    expect(original).toMatchObject({ status: 'succeeded' });
    return original!.businessId;
  };
  /** 各次拒绝与首个（基准）响应逐字段同形，失败审计逐列同形且为 business_failed / NOT_FOUND / 404。 */
  const sameShape = async () => {
    expect(bodies).toEqual(bodies.map(() => bodies[0]));
    const audits = await w.rows(sql`SELECT to_jsonb(f) - 'id' - 'command_id' - 'occurred_at' - 'trace_id' AS row
      FROM audit_command_failures f WHERE tenant_id=${w.tenant.id}`);
    expect(audits).toEqual(bodies.map(() => audits[0]));
    expect(audits[0]).toMatchObject({ row: { outcome: 'business_failed', error_code: 'NOT_FOUND', http_status: 404 } });
  };
  return { plan, task, deny, apply, sameShape, bodies };
};
/** 同一办理人名下另一条融入任务（另一名试用员工与其计划）：与 mutexCase 的任务是两条不同任务（DEC-1133）。 */
const otherTask = async (w: RegularizationWorld) => {
  const due = await w.probationer('另一融入申请员工', { createdBy: w.hr.id });
  const { task } = await w.planFor(due.employeeId);
  const items = [{ employeeId: due.employeeId, revision: await w.employeeRevision(due.employeeId) }];
  const body = { mode: 'application', probationResult: 'normal', effectiveDate: '2026-12-01', items };
  const apply = async () => {
    const path = `${EMPLOYMENT_API}/regularizations`;
    const applied = await w.request(await w.member('另一转正申请人'), 'POST', path, { body });
    expect(((await applied.json()) as { items: { status: string }[] }).items[0]).toMatchObject({ status: 'succeeded' });
  };
  const deny = async (api: ReturnType<typeof apiWith>, commandId: string) => {
    const denied = await w.launchWith(api, task.id, task.revision, w.hr.id, commandId);
    expect(denied.status, await denied.clone().text()).toBe(404);
  };
  return { task, apply, deny };
};
/** F-120 成功摘要的完整形状：只披露融入任务，不带业务单与审批实例。 */
const summary = (commandId: string, taskId: string, revision: number) => ({
  commandId,
  commandType: 'POST /api/tenant/onboarding/my/integration/tasks/:id/complete',
  businessId: taskId,
  businessType: null,
  revision,
  status: 'succeeded',
  httpStatus: 200,
  completedAt: expect.any(String),
});

const at = async (start: number, offset: number) => {
  // 定时器可能提前醒来，按同一个绝对截止时间复核，避免提前放锁（DEC-1417）。
  const deadline = start + offset;
  for (;;) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, remaining));
  }
};
/**
 * 轮询到条件成立，否则失败：整个等待共用一个绝对截止（起点 + within 毫秒，默认 5 秒），发出查询前与收到结果后都对着它，
 * 截止之后才返回的命中同样按超时失败，不再多补一次判断（F-639④）；用它确认锁等待、标记登记等阶段已真实出现再继续。
 */
const until = async (what: string, ok: () => Promise<boolean>, within = 5000) => {
  const deadline = performance.now() + within;
  let hit = false;
  while (!hit && performance.now() <= deadline) {
    hit = await ok();
    if (!hit) await at(performance.now(), 10);
  }
  expect(hit && performance.now() <= deadline, `${what}（${within}ms 内未成立${hit ? '，命中晚于截止' : ''}）`).toBe(
    true,
  );
};
/** 另一连接对 table 持 ACCESS EXCLUSIVE 锁到 during 结束；during 得到 drop（提前放锁并等持锁事务结束，可重复调用）。 */
const holding = async <T>(w: RegularizationWorld, table: string, during: (drop: () => Promise<void>) => Promise<T>) => {
  let release!: () => void;
  let locked!: () => void;
  const ready = new Promise<void>((resolve) => (locked = resolve));
  const holder = withTenant(database().db, w.tenant.id, async (tx) => {
    await tx.execute(sql.raw(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`));
    await new Promise<void>((resolve) => ((release = resolve), locked()));
  });
  await Promise.race([ready, holder]);
  const drop = async () => (release(), await holder);
  return during(drop).finally(drop);
};
/** 取消语句：发出即登记（pid 是目标会话号）；ok 为返回的 true，failed 为驱动异常（取消可能已送达），都在结果出来后补记。 */
type Cancel = { pid: number; ok: boolean; failed: boolean };
const textOf = (query: Parameters<Db['execute']>[0]) =>
  ((query as unknown as { queryChunks?: unknown[] }).queryChunks ?? [])
    .map((chunk) => {
      const value = (chunk as { value?: unknown } | null)?.value; // 参数块的 value 可为 null / 任意值，只认文本块（字符串数组）
      return Array.isArray(value) ? value.join('') : '';
    })
    .join('');
/**
 * 被测池的包装：记下每条 pg_cancel_backend 的目标会话号与返回值（复核超出预算时产品取消办理会话语句的唯一出口），其余语句原样转发。
 * 每个样本各用一份，记录只属于这一次请求；取消按会话号认，不看连接池里的最近语句，也不会数到别的会话、别的租户或被复用的连接
 * （F-638）。取消在发出时就登记、失败也登记，驱动抛错但取消已送达的情形不会漏记。
 */
const watched = (db: Db) => {
  const calls: Cancel[] = [];
  const wrapped = Object.create(db) as Db;
  wrapped.execute = (async (query: Parameters<Db['execute']>[0]) => {
    const chunks = (query as unknown as { queryChunks?: unknown[] }).queryChunks ?? [];
    const pid = chunks.find((chunk): chunk is number => typeof chunk === 'number');
    if (!textOf(query).includes('pg_cancel_backend') || pid === undefined) return db.execute(query);
    const call: Cancel = { pid, ok: false, failed: false };
    calls.push(call);
    try {
      const result = await db.execute(query);
      call.ok = rowsOf<{ pg_cancel_backend: boolean }>(result)[0]?.pg_cancel_backend === true;
      return result;
    } catch (error) {
      call.failed = true;
      throw error;
    }
  }) as Db['execute'];
  return { db: wrapped, calls };
};
/** ms：数据库自己的语句起点时刻（epoch 毫秒）；时间先后只认它，不认客户端收到结果的时刻。 */
type Stage = { held: number; waits: number; waiters: number[]; ms: number };
/** 阶段证据（F-638、F-639）：持命令锁、卡审批实例表锁的办理会话按会话号和命令键认；读 pg_locks 另用一条连接（被测池 5 条会被占满）。 */
const stageKit = async (w: RegularizationWorld) => {
  const monitor = await anotherPool(1);
  onTestFinished(() => monitor.close());
  const peek = async <T>(query: ReturnType<typeof sql>) => rowsOf<T>(await monitor.db.execute(query))[0]!;
  /** 持有这个命令键的命令锁的会话数（held），其中同时在等审批实例表锁的会话号（waiters）及个数（waits）。 */
  const phase = async (key: string): Promise<Stage> => {
    const seen = await peek<Omit<Stage, 'waits'>>(
      sql`WITH k AS (SELECT ${lockKey(...commandExecutionKey(w.tenant.id, w.hr.id, key))} AS v),
      held AS (SELECT DISTINCT pid FROM pg_locks, k WHERE locktype='advisory' AND granted
        AND classid::bigint = (k.v >> 32) & 4294967295 AND objid::bigint = k.v & 4294967295)
      SELECT (SELECT count(*)::int FROM held) AS held, coalesce((SELECT array_agg(pid) FROM held WHERE pid IN
        (SELECT pid FROM pg_locks WHERE NOT granted AND relation = 'approval_instances'::regclass)), '{}') AS waiters,
      (extract(epoch FROM statement_timestamp()) * 1000)::float8 AS ms`,
    );
    return { ...seen, waits: seen.waiters.length };
  };
  /**
   * 自 since 起等办理会话（持着命令锁）卡在审批实例表锁上，返回这个会话号和确认是否晚于 within 毫秒（确认时刻也算）。
   * 一直等到回应返回（over）仍没卡过，返回空：产品根本没去等这把锁，不是宿主偏晚，调用方须直接失败（F-638）。
   */
  const waiting = async (key: string, since: number, within: number, over: () => boolean) => {
    for (;;) {
      const { waiters } = await phase(key);
      const late = performance.now() - since > within;
      if (waiters.length === 1) return { pid: waiters[0]!, late };
      if (over()) return undefined;
      await at(performance.now(), 10);
    }
  };
  /** 正在等标记表读锁（AccessShareLock）、且被本窗口排他锁持有者阻塞的会话号（回查的标记查询；办理的写入不在其内）。 */
  const blockedPids = async () =>
    (
      await peek<{ pids: number[] }>(sql`SELECT coalesce(array_agg(DISTINCT w.pid), '{}') AS pids FROM pg_locks w
      WHERE NOT w.granted AND w.mode = 'AccessShareLock' AND w.relation = 'command_rejections_in_flight'::regclass
      AND EXISTS (SELECT 1 FROM pg_locks h WHERE h.granted AND h.mode = 'AccessExclusiveLock'
        AND h.relation = w.relation AND h.pid = ANY(pg_blocking_pids(w.pid)))`)
    ).pids;
  return { phase, waiting, blockedPids };
};
type Request = { action: string; resource: string; fields: string[] };
const OBJECT_CREATE = (r: Request) => r.action === 'object.create' && r.resource === 'TenantBase.EmploymentRecord';
const CREATE_BUTTON = (r: Request) => r.resource.includes('Employment.Create');
const SUBMIT_BUTTON = (r: Request) => r.resource.includes('Employment.Submit');
const DATE_FIELD = (r: Request) => r.action === 'object.create' && r.fields.includes('effectiveDate');

describe('AC-ON-BE16-10 批准回执按发起人当前权限复核（P2-1）', () => {
  const denying = (denied: (r: Request) => boolean) => (w: RegularizationWorld) => w.deny(denied);
  it.each([
    ['对象新增权', denying(OBJECT_CREATE)],
    ['Employment.Create 按钮', denying(CREATE_BUTTON)],
    ['Employment.Submit 按钮', denying(SUBMIT_BUTTON)],
    ['转正日期字段写权', denying(DATE_FIELD)],
    ['任职数据范围（其余权限齐全）', () => outOfScope()],
  ])('撤掉%s：回执持久标 discarded、任务仍待办，回查与重放都拒绝，恢复后不补结算', async (name, revoke) => {
    const w = await world(`receipt-${name}`);
    const { plan, task, businessId } = await w.launched('f617c-receipt-rights');
    await w.approveAll(businessId);
    const api = apiWith(w, revoke(w));
    await w.schedule(revoke(w));
    const discarded = [expect.objectContaining({ result: 'discarded' })];
    expect(await w.bindings()).toEqual(discarded);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    const lookup = await api.request('GET', resultOf('f617c-receipt-rights'), { tenant: w.tenant.id, user: w.hr.id });
    expect(lookup.status, await lookup.clone().text()).toBe(404);
    const before = await w.counts();
    const replay = await w.launchWith(api, task.id, task.revision, w.hr.id, 'f617c-receipt-rights');
    expect([403, 404]).toContain(replay.status);
    expect(await w.counts()).toEqual(before);
    await w.schedule();
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision + 1 });
    expect(await w.bindings()).toEqual(discarded);
    expect(w.errors).toEqual([]);
  });
});

// 第 5 轮审查 P2-2：首发先验字段写权与按钮、不读默认转正日，拒权时员工有没有预计试用结束日都看不出来
describe('AC-ON-BE16-10 首发按业务载荷字段验写权与按钮（P2-2）', () => {
  it.each([
    ['转正日期字段写权', DATE_FIELD],
    ['Employment.Submit 按钮', SUBMIT_BUTTON],
  ])('撤%s：有无预计试用结束日都同形 403，业务头、审批实例、绑定、台账与两侧 outbox 均零新增', async (name, denied) => {
    const w = await world(`write-${name}`);
    const due = await w.startPlan();
    const regular = await w.planFor((await w.person('融入正式员工', w.department)).employeeId);
    const before = await w.counts();
    const bodies: unknown[] = [];
    for (const { task } of [due, regular]) {
      const response = await w.launchWith(w.restricted(denied), task.id, task.revision, w.hr.id, `f617c-${task.id}`);
      expect(response.status, await response.clone().text()).toBe(403);
      bodies.push(await response.json());
    }
    expect(bodies[1]).toEqual(bodies[0]);
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(due.plan.id)).toMatchObject({ status: 'open', revision: due.task.revision });
    const allowed = await w.launch(due.task.id, due.task.revision, 'f617c-write-ok');
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });
});

describe('AC-ON-BE16-10 F-120 回查与重放按现权复核（P2-3）', () => {
  it('现权下回查 200 最小摘要；撤业务授权后回查与重放都拒绝，且无新增写入', async () => {
    const w = await world('lookup');
    const { task } = await w.startPlan();
    const launched = await w.launch(task.id, task.revision, 'f617c-lookup');
    expect(launched.status, await launched.clone().text()).toBe(200);
    const lookup = await w.request(w.hr.id, 'GET', resultOf('f617c-lookup'));
    expect(lookup.status, await lookup.clone().text()).toBe(200);
    expect(await lookup.json()).toEqual(summary('f617c-lookup', task.id, task.revision + 1));
    const after = await w.counts();
    const api = w.restricted(OBJECT_CREATE);
    const denied = await api.request('GET', resultOf('f617c-lookup'), { tenant: w.tenant.id, user: w.hr.id });
    expect(denied.status, await denied.clone().text()).toBe(404);
    const replay = await w.launchWith(api, task.id, task.revision, w.hr.id, 'f617c-lookup');
    expect(replay.status).toBe(403);
    expect(await w.counts()).toEqual(after);
  });

  it('同一任务两代各自回查到本代结果；台账命令没有对应绑定时即使现权齐全也 404', async () => {
    const w = await world('lookup-generations');
    const first = await w.launched('f617c-gen-a');
    await w.approveAs(first.businessId, w.staff.userId);
    await w.decideAs(first.businessId, w.head.userId, 'disagree');
    const current = await w.readTask(first.plan.id);
    const second = await w.launch(current.id, current.revision, 'f617c-gen-b');
    expect(second.status, await second.clone().text()).toBe(200);
    const generations = [
      ['f617c-gen-a', first.task.revision + 1],
      ['f617c-gen-b', current.revision + 1],
    ] as const;
    for (const [commandId, revision] of generations) {
      const lookup = await w.request(w.hr.id, 'GET', resultOf(commandId));
      expect(lookup.status, await lookup.clone().text()).toBe(200);
      expect(await lookup.json()).toEqual(summary(commandId, current.id, revision));
    }
    await orphanOf(w, 'f617c-gen-b', 'f617c-orphan');
    const orphan = await w.request(w.hr.id, 'GET', resultOf('f617c-orphan'));
    expect(orphan.status, await orphan.clone().text()).toBe(404);
  });

  // DEC-1016：审批未通过后关闭试用期，默认转正日没了，任务仍待办、员工仍在同一周期。回查与重放不读默认转正日，
  // 按原单已落库的日期复核。员工调去乙部门、HR 只剩乙部门范围时，员工在范围内，404 来自旧单（甲部门）的写范围，
  // 与缺绑定的响应体相同。
  it('默认转正日被清空后全权仍回查到原成功回执、重放原样返回；旧单越范围与缺绑定同形 404', async () => {
    const w = await world('lookup-cleared');
    const { plan, task, businessId } = await w.launched('f617c-cleared');
    await w.approveAs(businessId, w.staff.userId);
    await w.decideAs(businessId, w.head.userId, 'disagree');
    const away = await w.org(`融入乙部门${uniqueSuffix()}`);
    const employee = `${EMPLOYMENT_API}/employees/${w.staff.employeeId}`;
    const moved = await w.request(w.hr.id, 'POST', `${employee}/businesses`, {
      ifMatch: await w.employeeRevision(w.staff.employeeId),
      body: { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-01', fields: { departmentId: away } },
    });
    expect(moved.status, await moved.clone().text()).toBe(201);
    const ifMatch = await w.employeeRevision(w.staff.employeeId);
    const cleared = await w.request(w.hr.id, 'PUT', `${employee}/probation`, {
      ifMatch,
      body: { hasProbation: false },
    });
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open' });
    const lookup = await w.request(w.hr.id, 'GET', resultOf('f617c-cleared'));
    expect(lookup.status, await lookup.clone().text()).toBe(200);
    expect(await lookup.json()).toEqual(summary('f617c-cleared', task.id, task.revision + 1));
    const replay = await w.launch(task.id, task.revision, 'f617c-cleared');
    expect(replay.status, await replay.clone().text()).toBe(200);
    await orphanOf(w, 'f617c-cleared', 'f617c-cleared-orphan');
    const scoped = apiWith(w, departmentOnly(w.tenant.id, away));
    const bodies: unknown[] = [];
    for (const commandId of ['f617c-cleared', 'f617c-cleared-orphan']) {
      const denied = await scoped.request('GET', resultOf(commandId), { tenant: w.tenant.id, user: w.hr.id });
      expect(denied.status, await denied.clone().text()).toBe(404);
      bodies.push(await denied.json());
    }
    expect(bodies[1]).toEqual(bodies[0]);
  });

  // 第 4、5 轮审查 P2：旧键的两种 409（同键异内容、原命令作废）都是台账出口，须先复核现权（DEC-1016）：
  // 本任务的成功发起按原命令复核，表单回执与作废行按本次流程目标复核；范围外与未用键同形 404，恢复后才报原 409
  it('撤任职范围后旧发起键、表单回执、作废行与未用键同形 404 且零写入；恢复范围后各报原 409', async () => {
    const w = await world('conflict');
    const fields = [{ code: 'note', label: '备注', kind: 'text', required: true }];
    const form = await w.created(`${base}/task-pool`, w.poolBody({ type: 'form', fields }, 'administrative'));
    const { plan, task } = await w.startPlan(w.hr.id, [form.id]);
    const formTask = await w.readTask(plan.id, 'form');
    const filled = await w.post(
      w.completePath(formTask.id),
      { values: { note: '合成' } },
      formTask.revision,
      'f617c-form',
    );
    expect(filled.status, await filled.clone().text()).toBe(200);
    const faulty = tenantApi(withLedgerFault(database().db, failWith500), {
      clock: w.clock,
      authorize: w.deny(() => false),
    });
    const failed = await w.launchWith(faulty, task.id, task.revision, w.hr.id, 'f617c-voided');
    expect(failed.status, await failed.clone().text()).toBeGreaterThanOrEqual(500);
    expect((await w.launch(task.id, task.revision, 'f617c-conflict')).status).toBe(200);
    const keys = [
      ['f617c-conflict', 1],
      ['f617c-form', 1],
      ['f617c-voided', 0],
      [undefined, 1],
    ] as const;
    const before = await w.counts();
    const bodies: unknown[] = [];
    for (const [commandId, offset] of keys) {
      const denied = await w.launchWith(apiWith(w, outOfScope()), task.id, task.revision + offset, w.hr.id, commandId);
      expect(denied.status, await denied.clone().text()).toBe(404);
      bodies.push(await denied.json());
    }
    expect(bodies.slice(1)).toEqual([bodies[0], bodies[0], bodies[0]]);
    expect(await w.counts()).toEqual(before);
    const codes: unknown[] = [];
    for (const [commandId, offset] of keys.slice(0, 3)) {
      const conflict = await w.launch(task.id, task.revision + offset, commandId!);
      codes.push([conflict.status, (await errorOf(conflict)).code]);
    }
    const voided = [409, 'COMMAND_VOIDED'];
    expect(codes).toEqual([[409, 'IDEMPOTENCY_CONFLICT'], [409, 'IDEMPOTENCY_CONFLICT'], voided]);
    expect(await w.counts()).toEqual(before);
  });

  it('撤办理关系后：回查按不存在处理，重放被拒', async () => {
    const w = await world('lookup-relation');
    const { task } = await w.startPlan();
    const launched = await w.launch(task.id, task.revision, 'f617c-lookup-relation');
    expect(launched.status, await launched.clone().text()).toBe(200);
    await w.rows(sql`UPDATE onboarding_integration_assignees SET active=false
      WHERE tenant_id=${w.tenant.id} AND task_id=${task.id}::uuid`);
    const lookup = await w.request(w.hr.id, 'GET', resultOf('f617c-lookup-relation'));
    expect(lookup.status, await lookup.clone().text()).toBe(404);
    const replay = await w.launch(task.id, task.revision, 'f617c-lookup-relation');
    expect(replay.status).toBeGreaterThanOrEqual(400);
    expect(replay.status).toBeLessThan(500);
  });
});

describe('AC-ON-BE16-10 融入办理关系与范围：每一种失效都零写入（P2-8）', () => {
  // 授权不读试用信息（第 5 轮 P2-2）：正式员工的具体原因由原建单入口在授权之后报出，与 /regularizations 同序
  it('HR 的任职数据范围外：有无预计试用结束日都是同形 404 且零写入；范围内才报非试用员工的具体原因', async () => {
    const w = await world('scope');
    const due = await w.startPlan();
    const regular = await w.planFor((await w.person('融入正式员工', w.department)).employeeId);
    const before = await w.counts();
    const bodies: unknown[] = [];
    for (const { task } of [due, regular]) {
      const denied = await w.launchWith(apiWith(w, outOfScope()), task.id, task.revision);
      expect(denied.status, await denied.clone().text()).toBe(404);
      bodies.push(await denied.json());
    }
    expect(bodies[1]).toEqual(bodies[0]);
    expect(await w.counts()).toEqual(before);
    const specific = await w.launch(regular.task.id, regular.task.revision, 'f617c-scope-regular');
    expect([specific.status, (await errorOf(specific)).details?.reason]).toEqual([409, 'ACTIVE_EMPLOYMENT_REQUIRED']);
    const allowed = await w.launch(due.task.id, due.task.revision, 'f617c-scope-in');
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });

  // DEC-177：员工当前在范围内时整条任职链可见，只有“使用用户”维度会让联动目标单独落在范围外：
  // 员工主档与转正单由 HR 建（首发的员工范围、业务写范围都通过），在途调动草稿由别人建。
  it('即时批准触发的联动改写落在 HR 任职范围外：404 LINKED_RECORD_OUT_OF_SCOPE，整笔回滚', async () => {
    const w = await world('linkage');
    mapSubjects(() => [w.head.employeeId]);
    const due = await w.probationer('融入到期员工', { endDate: '2026-09-20', createdBy: w.hr.id });
    const away = await w.org(`融入调入部门${uniqueSuffix()}`);
    const actor = await w.member('调动发起人');
    await w.application(due.employeeId, { departmentId: away }, { effectiveDate: '2026-10-15', actor });
    await w.startPlan();
    const { task } = await w.planFor(due.employeeId);
    await w.immediateProcess();
    const before = await w.counts();
    const denied = await w.launchWith(apiWith(w, ownRecordsOnly(w.hr.id)), task.id, task.revision);
    const text = await denied.clone().text();
    expect(denied.status, text).toBe(404);
    expect((await errorOf(denied)).code, text).toBe('LINKED_RECORD_OUT_OF_SCOPE');
    expect(await w.counts()).toEqual(before);
    const allowed = await w.launch(task.id, task.revision, 'f617c-linkage-full');
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });

  // 第 5 轮审查 P2-3：员工主档由 HR 建，独立转正申请由别人从原入口提交。只有“使用用户”维度的 HR 看得到员工、
  // 看不到这张申请（DEC-177）：与员工越范围同形 404，不披露原单；看得到原单时才报审批中冲突。
  // 第 6 轮审查 P2：员工范围与写权不变，只把任职详情页范围设为“使用用户”，同样按原任职详情入口判
  // 第 7 轮审查 P2：详情页配「组织关系／HRBP」且根节点超 200，详情入口本身 413；复核不能确认可见即失败关闭，同形 404
  // 第 8 轮审查 P2：复核途中连接被关、驱动拒绝外层事务（真 PG），响应与失败审计仍与无原单逐字段同形（DEC-1118）
  // 第 9 轮审查 P3：断连夹具须确认终止成功；无原单基准请求前后各取一次计数
  it('互斥命中看不到的独立转正申请（含只改详情页范围、详情页范围超限）：同形 404 且零写入；开放时 409', async () => {
    const w = await world('duplicate');
    const { task, deny, apply, sameShape } = await mutexCase(w);
    const initial = await w.counts();
    await deny(apiWith(w, outOfScope())); // 无原单：转正申请提交前员工越范围，作同形基准
    expect(await w.counts()).toEqual(initial);
    const businessId = await apply();
    await hrbpOverflow(w);
    const overflow = detailPage('policy');
    const path = `${EMPLOYMENT_API}/businesses/${businessId}`;
    const detail = await apiWith(w, overflow).request('GET', path, { tenant: w.tenant.id, user: w.hr.id });
    expect([detail.status, (await errorOf(detail)).code]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    const before = await w.counts();
    for (const authorize of [ownRecordsOnly(w.hr.id), outOfScope(), detailPage(usingUser(w.hr.id)), overflow])
      await deny(apiWith(w, authorize));
    if (testDbMode() === 'pg') {
      await deny(await closingApi(w, detailPage('close')));
      expect(terminated.splice(0)).toEqual([true]);
    }
    await sameShape();
    expect(await w.counts()).toEqual(before);
    const visible = await w.launchWith(apiWith(w, detailPage()), task.id, task.revision);
    expect([visible.status, (await errorOf(visible)).details?.reason]).toEqual([409, 'PROBATION_PROCESS_IN_REVIEW']);
    expect(await w.counts()).toEqual(before);
  });

  // 第 9 轮审查 P2-1：A 复核途中，同一办理人用同一命令键办理另一有权任务 B 并先提交。A 回查会读到 B 的台账；
  // 登记仍在且 A 未写成功台账时须跳过回查，按登记同形 404，不被重放 / 409 / 403 覆盖（DEC-1119，只真 PG）
  it.skipIf(testDbMode() !== 'pg')('复核途中同键另一任务先提交：仍同形 404、审计同形、零业务写入', async () => {
    const w = await world('race');
    const form = await w.created(`${base}/task-pool`, w.poolBody({ type: 'form', fields: [] }, 'administrative'));
    const { plan, deny, apply, sameShape } = await mutexCase(w, [form.id]);
    const other = await w.readTask(plan.id, 'form');
    await deny(apiWith(w, outOfScope())); // 无原单 + 员工越范围：同形基准
    await apply();
    let raced: Response | undefined;
    const racing = scopedBy(async ({ pageCode }) => {
      if (pageCode !== `${EMPLOYMENT}.detail`) return undefined;
      raced ??= await w.post(w.completePath(other.id), { values: {} }, other.revision, 'f617c-race');
      return usingUser(w.hr.id);
    });
    const before = await w.counts();
    await deny(apiWith(w, racing), 'f617c-race');
    expect(raced?.status, await raced?.clone().text()).toBe(200);
    await sameShape();
    expect(await w.counts()).toEqual({ ...before, ledger: before.ledger! + 1 }); // 只多 B 的成功台账
  });

  // 第 9、10 轮审查 P2-2：两条未获披露授权的拒绝（无原单＋员工越范围 / 命中不可读原单）同一起点计时、同一边界回应
  // （DEC-1123）。(a) 另一连接对 approval_instances 持 ACCESS EXCLUSIVE 锁到请求返回；(b) 持锁 150ms 即放，复核语句慢
  // 而不触任何单条上限。两侧各采样 5 次取中位数，差须 < 50ms（超线时该档两侧各补 4 次、按 9 次中位数同线再判一次，只补一次，
  // DEC-1439）：第 10 轮实现差约 185ms（a）、逾 100ms（b），对齐后只剩计时抖动（数毫秒）与零星离群，50ms 远低于前者、远高于
  // 后者。另加无阻塞样本（第 12 轮审查 P3）。响应与审计同形、零业务写入（只真 PG）
  const locked = '实例表持锁或复核慢时两种拒绝耗时不可区分：同形 404、审计同形、零写入';
  // 5 次一轮约 32s，补样每档再加约 9s：只放宽本用例时限，不动全局 testTimeout（DEC-1439）
  it.skipIf(testDbMode() !== 'pg')(locked, { timeout: 90_000 }, async () => {
    // 两套同法建的夹具、租户隔离（F-644 ①）：无原单夹具从不提交转正申请，命中夹具先提交一张在审原单；两侧交错采样
    const make = async (name: 'bare' | 'hidden') => {
      const w = await world(`locked-${name}`);
      return { name, w, ...(await mutexCase(w)), ...(await stageKit(w)) };
    };
    const made = await Promise.all((['bare', 'hidden'] as const).map((name) => make(name))); // 两套世界并行建（F-644 r2）
    const t0 = performance.now();
    /** 每侧自己的业务时钟（起点为本世界业务时刻）随真实时间推进：失败审计时间与响应时刻在同一时钟下比较（第 11 轮审查 P2-3）。 */
    const sides = made.map((side) => {
      const live = () => new Date(side.w.clock().getTime() + performance.now() - t0);
      const auditor = detailPage(usingUser(side.w.hr.id)); // 办理人：有 admin.audit_log，无原单详情权
      /** 审计读节点：时钟比办理节点快 / 慢 skew 毫秒，按命令键读失败审计列表（第 12 轮审查 P2-3、P2）。 */
      const reader = (skew: number) => {
        const api = tenantApi(database().db, { clock: () => new Date(live().getTime() + skew), authorize: auditor });
        return async (commandId: string) => {
          const path = `/api/tenant/audit/command-failures?commandId=${commandId}`;
          const response = await api.request('GET', path, { tenant: side.w.tenant.id, user: side.w.hr.id });
          expect(response.status, await response.clone().text()).toBe(200);
          return ((await response.json()) as { items: { occurredAt: string }[] }).items;
        };
      };
      const blocked = side.name === 'hidden';
      return {
        ...side,
        live,
        blocked,
        authorize: blocked ? auditor : outOfScope(),
        ahead: reader(400),
        behind: reader(-400),
      };
    });
    type Run = (typeof sides)[number];
    /** 每次采样（含作废重采的）：命令键、办理侧、档位（undefined 为卡到回应才放锁）与响应时刻，按发生顺序；timing 只供诊断（F-803）。 */
    const observed: {
      side: Run;
      holdMs: number | undefined;
      commandId: string;
      answeredAt: number;
      timing: DenialTiming;
    }[] = [];
    /** 夹具可控地推迟等锁确认（命中一侧慢复核）：放锁计时器须从确认后才起算，不能自请求开始（F-638）。 */
    const GATE_DELAY = 80;
    /**
     * 另一连接持 approval_instances 的 ACCESS EXCLUSIVE 锁期间办理一次并计时：给 holdMs 到点放锁，0 为办理前即放锁
     * （无阻塞），不给则请求返回后放。命中一侧（blocked）先确认办理会话（持命令锁）已卡在表锁上、记下会话号，再起放锁计时（F-638）；
     * 确认一直等到回应返回仍没卡过则直接失败。办理途中快 400ms 的读节点在起点后 430、700ms 读，须读不到（两侧都还没回应）；
     * 回应后慢 400ms 的读节点立即读，须读到（以提交为可见边界，不按读写节点的时钟比较）。早读偏晚（晚发起，或完成离回应不足
     * 60ms）、卡锁确认晚于 350ms、放锁点越出复核预算都可能让这次样本证明不了目标阶段：整次作废重采，不放过也不误判；
     * 回应早于 790ms、回应后慢读读不到、按时的快读读到审计、放锁计时器的启动顺序，取到即硬断言，不因样本作废而丢弃。
     * 取消按办理会话号认（F-638）：按时放锁 / 办理前放锁 / 无原单的样本复核没超预算，对该会话的取消一条都不该有；
     * 卡到回应才放锁的命中样本，取消须全部指向这个会话、且至少有一条返回 true。测试进程的事件循环停顿只记诊断，不作作废条件
     */
    const stalls: number[] = [];
    const timedOnce = async (side: Run, holdMs?: number) => {
      const { w, blocked, deny, waiting, phase, live } = side;
      const rec = watched(database().db);
      const { db, timing } = timedDenial(rec.db);
      const api = tenantApi(db, { clock: live, authorize: side.authorize });
      let release!: () => void;
      let locked!: () => void;
      const ready = new Promise<void>((resolve) => (locked = resolve));
      const holder = withTenant(database().db, w.tenant.id, async (tx) => {
        await tx.execute(sql`LOCK TABLE approval_instances IN ACCESS EXCLUSIVE MODE`);
        await new Promise<void>((resolve) => ((release = resolve), locked()));
      });
      await Promise.race([ready, holder]);
      if (holdMs === 0) {
        release();
        await holder;
      }
      const start = performance.now();
      const commandId = `f617c-at-${observed.length}`;
      const early = [430, 700].map(async (offset) => {
        await at(start, offset);
        return [
          performance.now() - start - offset,
          (await side.ahead(commandId)).length,
          performance.now() - start,
        ] as const;
      });
      let over = false;
      const denied = deny(api, commandId).finally(() => (over = true));
      void denied.catch(() => undefined);
      // 本进程内的事件循环停顿（5ms 心跳的最大迟到）：办理与测试同进程，只作诊断输出
      const ticks = { last: performance.now(), stall: 0 };
      const beat = setInterval(() => {
        const now = performance.now();
        ticks.stall = Math.max(ticks.stall, now - ticks.last - 5);
        ticks.last = now;
      }, 5);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const gated = blocked && Boolean(holdMs);
        if (gated) await at(start, GATE_DELAY);
        const waited = blocked && holdMs !== 0 ? await waiting(commandId, start, 350, () => over) : undefined;
        if (blocked && holdMs !== 0 && !waited) {
          await denied;
          expect.fail(`${commandId} 办理事务一直没有卡到审批实例表锁：复核没有去读审批实例`);
        }
        const confirmedAt = performance.now();
        const stuck = !waited?.late;
        const fired = { armedAt: 0, releasedAt: 0, dropped: 0, waiters: [] as number[] };
        if (holdMs && stuck) {
          fired.armedAt = performance.now();
          timer = setTimeout(
            () =>
              void (async () => {
                await at(fired.armedAt, holdMs); // 计时器不会早于绝对截止放锁
                fired.releasedAt = performance.now();
                fired.waiters = (await phase(commandId)).waiters;
                release();
                await holder;
                fired.dropped = performance.now() - start;
              })(),
            holdMs,
          );
        }
        await denied;
        observed.push({ side, holdMs, commandId, answeredAt: live().getTime(), timing });
        const elapsed = performance.now() - start;
        timing.answered = start + elapsed;
        const reads = await Promise.all(early);
        expect(elapsed, `${commandId} 回应不早于固定截止（800ms）`).toBeGreaterThanOrEqual(790);
        expect(await side.behind(commandId), `${commandId} 回应后慢读节点即可读`).toHaveLength(1);
        const onTime = reads.filter(([issued, , readAt]) => issued <= 60 && elapsed - readAt >= 60);
        for (const [, seen] of onTime) expect(seen, `${commandId} 回应前快读节点读不到`).toBe(0);
        stalls.push(Math.round(ticks.stall));
        // 放锁计时器的启动顺序独立核对（不随样本作废而丢弃）：等锁确认之后才起算，放锁点距确认不早于 holdMs
        if (gated && timer) {
          expect(fired.armedAt, `${commandId} 放锁计时器须在等锁确认之后才启动`).toBeGreaterThanOrEqual(confirmedAt);
          if (fired.releasedAt > 0)
            expect(
              fired.releasedAt - confirmedAt,
              `${commandId} 放锁点距等锁确认不早于 ${holdMs}ms`,
            ).toBeGreaterThanOrEqual(holdMs!);
        }
        if (onTime.length < reads.length) return undefined;
        if (!stuck) return undefined;
        if (gated && !(fired.dropped > 0 && fired.dropped < 350)) return undefined;
        const targets = rec.calls.map(({ pid }) => pid);
        if (blocked && holdMs === undefined) {
          expect(targets, `${commandId} 取消只能指向办理会话 ${waited!.pid}`).toEqual(targets.map(() => waited!.pid));
          expect(
            rec.calls.some(({ ok }) => ok),
            `${commandId} 复核超预算后取消语句没有送达`,
          ).toBe(true);
        } else {
          expect(rec.calls, `${commandId} 复核没超预算，不该有取消`).toEqual([]);
          if (gated) expect(fired.waiters, `${commandId} 放锁时仍是同一个会话在等锁`).toEqual([waited!.pid]);
        }
        return Math.round(elapsed);
      } finally {
        clearTimeout(timer);
        clearInterval(beat);
        release();
        await holder;
      }
    };
    const timed = async (side: Run, holdMs?: number, tries = 4): Promise<number> =>
      (await timedOnce(side, holdMs)) ?? (tries > 1 ? timed(side, holdMs, tries - 1) : expect.fail('快读样本连续偏晚'));
    const median = (runs: number[]) => [...runs].sort((x, y) => x - y)[runs.length >> 1]!; // 奇数个样本的中位数
    const [bare, hidden] = sides as [Run, Run];
    await hidden.apply();
    // 两套夹具业务状态隔离：无原单一侧整个租户没有审批实例，命中一侧有那张在审原单（F-644 ①）
    expect(
      [(await bare.w.counts()).instances, (await hidden.w.counts()).instances],
      '无原单夹具租户内没有原单',
    ).toEqual([0, 1]);
    const before = [await bare.w.counts(), await hidden.w.counts()];
    const modes = [
      ['held', undefined],
      ['slow', 150],
      ['free', 0],
    ] as const;
    const runs = { bare: { held: [], slow: [], free: [] }, hidden: { held: [], slow: [], free: [] } } as Record<
      Run['name'],
      Record<(typeof modes)[number][0], number[]>
    >;
    // 每个模式每侧 5 次，两侧先后轮换、逐对交错（先手按 (i + 档位序号) % 2 轮换，15 对中 bare 先手 8 次、hidden 先手 7 次）：
    // 无原单样本与命中样本处在同一时段，不再全排在命中提交之前
    const sample = async (m: number, from: number, to: number) => {
      const [mode, holdMs] = modes[m]!;
      for (let i = from; i < to; i++)
        for (const side of (i + m) % 2 ? [hidden, bare] : [bare, hidden])
          runs[side.name][mode].push(await timed(side, holdMs));
    };
    for (const m of modes.keys()) await sample(m, 0, 5);
    // 差值超线的档位两侧再交错补 4 次、按 9 次中位数用同一 50ms 再判；只补一次，补完仍超线照常失败（DEC-1439）。
    // 门槛与统计量不变：系统性差异每个样本都抬高，补样后照旧超线；零星离群（#1001 两侧都有）被正常样本稀释
    const gapOf = (mode: (typeof modes)[number][0]) => Math.abs(median(runs.hidden[mode]) - median(runs.bare[mode]));
    const resampled: string[] = []; // 触发补样的档位与补样前的 5 次中位数差，写进报告
    for (const [m, [mode]] of modes.entries())
      if (gapOf(mode) >= 50) {
        resampled.push(`${mode}:${gapOf(mode)}`);
        await sample(m, 5, 9);
      }
    const report = JSON.stringify({ ...runs, stalls, resampled });
    console.info(`F-617c 拒绝边界耗时（毫秒）${report}`);
    // F-803：采样到此全部结束，先于下面两处耗时断言打印，断言失败时也看得到；没有慢样本不打印
    reportSlowDenials(
      observed.map(({ side, holdMs, answeredAt, timing }) => ({
        mode: modes.find(([, ms]) => ms === holdMs)![0],
        side: side.name,
        answeredAt,
        offset: t0 - side.w.clock().getTime(),
        timing,
      })),
    );
    for (const [mode] of modes) expect(gapOf(mode), report).toBeLessThan(50);
    await Promise.all(sides.map((side) => side.sameShape()));
    // 两套夹具各有自己的响应体记录：两侧各次拒绝响应（含作废重采产生的）再逐条与无原单侧首个响应深度比较（F-644 r1 P2-1，DEC-1141）
    const everyBody = [...bare.bodies, ...hidden.bodies];
    expect(bare.bodies.length, '无原单侧有响应体').toBeGreaterThanOrEqual(15);
    expect(hidden.bodies.length, '命中侧有响应体').toBeGreaterThanOrEqual(15);
    expect(everyBody, '两侧拒绝响应体逐条同形').toEqual(everyBody.map(() => bare.bodies[0]));
    expect([await bare.w.counts(), await hidden.w.counts()]).toEqual(before);
    // 审计路径逐请求核对（F-644 ②）：每条采样按命令键恰有一条审计，路径含本侧任务与本侧办理人，再只把路径里的任务段归一化后
    // 两侧逐列比较；两侧审计不再靠同一夹具的同一任务路径而“天然相等”
    const audits: unknown[] = [];
    for (const { side, commandId } of observed) {
      const found = await side.w.rows<{ path: string; actor: string; row: Record<string, unknown> }>(
        sql`SELECT path, actor_user_id::text AS actor, to_jsonb(f) - 'id' - 'command_id' - 'occurred_at' - 'trace_id'
          - 'tenant_id' - 'actor_user_id' AS row FROM audit_command_failures f
          WHERE tenant_id=${side.w.tenant.id} AND command_id=${commandId}`,
      );
      expect(found, `${commandId} 恰有一条失败审计`).toHaveLength(1);
      expect([found[0]!.actor, found[0]!.path], `${commandId} 审计记本侧办理人与本侧任务完整路径`).toEqual([
        side.w.hr.id,
        side.w.completePath(side.task.id),
      ]);
      audits.push({ ...found[0]!.row, path: found[0]!.path.replace(side.task.id, ':task') });
    }
    expect(audits).toEqual(audits.map(() => audits[0]));
    expect(audits[0]).toMatchObject({ outcome: 'business_failed', error_code: 'NOT_FOUND', http_status: 404 });
    // 第 11 轮审查 P2-3：办理人经审计接口按命令键读两侧失败审计。对外的审计时间取对齐后的时刻：与各自响应时刻之差两侧
    // 同口径（中位数差 < 同一 50ms，第 11 轮实现约 510ms / 140ms）。每个模式每侧取最先五条观测（含作废重采的）硬比，
    // 不按样本是否被采纳筛选（F-644 ⑥）；补样在前五次之后才发生，其观测不进这一项（DEC-1439）
    const lags: Record<string, number[]> = {};
    for (const { side, holdMs, commandId, answeredAt } of observed) {
      const items = await side.ahead(commandId);
      expect(items, commandId).toHaveLength(1);
      (lags[`${side.name}/${holdMs}`] ??= []).push(Date.parse(items[0]!.occurredAt) - answeredAt);
    }
    console.info(`F-617c 审计时间减响应时刻（毫秒）${JSON.stringify(lags)}`);
    for (const [, holdMs] of modes) {
      const first = (name: Run['name']) => lags[`${name}/${holdMs}`]!.slice(0, 5);
      expect(first('hidden'), JSON.stringify(lags)).toHaveLength(5);
      expect(first('bare'), JSON.stringify(lags)).toHaveLength(5);
      const gap = Math.abs(median(first('hidden')) - median(first('bare')));
      expect(gap, JSON.stringify(lags)).toBeLessThan(50);
    }
  });

  // 实际融入办理人 HR 只配融入权、拒源业务权（不用默认 allowAll）：能读本融入任务，但响应不披露业务单与实例；
  // 不是节点审批人，审批被拒、实例不推进。F-120 回查先过命令归属（command-result/service.ts），对照只能用原发起人：
  // HR 撤掉自己的源业务权限后回查 404，恢复全权后 200。
  it('真实审批节点：只有融入权的 HR 读得到任务但不见业务单与实例，审批被拒且实例不推进，回查 404', async () => {
    const w = await world('node');
    const { task, businessId, binding } = await w.launched('f617c-node');
    const view = await w.instanceOf(businessId);
    const node = w.pending(view).find((item) => item.assigneeUserId === w.staff.userId)!;
    const api = apiWith(w, integrationOnly());
    const as = { tenant: w.tenant.id, user: w.hr.id };
    const read = await api.request('GET', `${ONBOARDING}/my/integration/tasks/${task.id}`, as);
    expect(read.status, await read.clone().text()).toBe(200);
    const approve = await api.request('POST', `/api/tenant/approval/tasks/${node.id}/approve`, {
      ...as,
      ifMatch: view.revision,
      body: { comment: '合成意见' },
    });
    expect([403, 404], await approve.clone().text()).toContain(approve.status);
    const lookup = await api.request('GET', resultOf('f617c-node'), as);
    expect(lookup.status, await lookup.clone().text()).toBe(404);
    for (const response of [read, approve, lookup]) {
      const text = await response.text();
      for (const secret of [businessId, binding.instanceId]) expect(text).not.toContain(secret);
    }
    const after = await w.instanceOf(businessId);
    expect(after.revision).toBe(view.revision);
    expect(w.pending(after)).toEqual(w.pending(view));
    expect((await w.request(w.hr.id, 'GET', resultOf('f617c-node'))).status).toBe(200);
  });

  it('动态办理关系：部门负责人换人后，旧负责人即使关系行仍有效也被拒，零写入', async () => {
    const w = await world('dynamic');
    const { plan, task } = await w.startPlan({ type: 'role', role: 'department_head' });
    const successor = await w.person('新部门负责人', w.department);
    await w.setOrgRoles(w.department, { head: successor.employeeId });
    const before = await w.counts();
    const denied = await w.launch(task.id, task.revision, 'f617c-dynamic-old', w.head.userId);
    expect(denied.status, await denied.clone().text()).toBe(404);
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision });
  });

  it('员工本人不可见的本人任务：本人办理被拒，零写入', async () => {
    const w = await world('hidden');
    const { plan, task } = await w.startPlan(w.staff.userId);
    await w.rows(sql`UPDATE onboarding_integration_tasks SET employee_visible=false
      WHERE tenant_id=${w.tenant.id} AND id=${task.id}::uuid`);
    const before = await w.counts();
    const denied = await w.launch(task.id, task.revision, 'f617c-hidden', w.staff.userId);
    expect(denied.status, await denied.clone().text()).toBe(404);
    expect(await w.counts()).toEqual(before);
    expect(await w.readTask(plan.id)).toMatchObject({ status: 'open', revision: task.revision });
  });

  it('审批节点的审批人借不到融入办理权：不能发起、不能回查，响应不披露业务单与实例', async () => {
    const w = await world('borrow');
    const { task, businessId, binding } = await w.launched('f617c-borrow');
    const before = await w.counts();
    const denied = await w.launch(task.id, task.revision, 'f617c-borrow-head', w.head.userId);
    const lookup = await w.request(w.head.userId, 'GET', resultOf('f617c-borrow'));
    const replay = await w.launch(task.id, task.revision, 'f617c-borrow', w.head.userId);
    for (const response of [denied, lookup, replay]) {
      expect(response.status).toBe(404);
      const text = await response.text();
      for (const secret of [businessId, binding.instanceId, 'f617c-borrow']) expect(text).not.toContain(secret);
    }
    expect(await w.counts()).toEqual(before);
  });
});

// 第 12 轮审查 P2（审计可见性）：普通失败审计以提交为可见边界，不按读写节点的时钟比较。写节点比读节点快 400ms 时提交后
// 立即可读；读到首屏、取得游标后，慢节点再写入、时间早于游标的记录，续页按 (occurred_at, id) 倒序读到。期望值手写
describe('AC-ON-BE16-10 普通失败审计跨节点可读、游标续页不漏读（第 12 轮审查 P2）', () => {
  const failures = async (label: string) => {
    const w = await world(label);
    const { task } = await w.startPlan();
    const base = w.clock().getTime();
    /** 时钟为 base + offset 的写节点按过期版本号办理一次：409，普通失败审计记写节点的时钟。 */
    const failAt = async (offset: number, commandId: string) => {
      const api = tenantApi(database().db, { clock: () => new Date(base + offset) });
      const response = await w.launchWith(api, task.id, task.revision + 1, w.hr.id, commandId);
      expect(response.status, await response.clone().text()).toBe(409);
    };
    /** 时钟为 base 的读节点读一页失败审计：每条为 [命令键, 审计时间相对 base 的毫秒]。 */
    const page = async (query: string) => {
      const api = tenantApi(database().db, { clock: () => new Date(base) });
      const path = `/api/tenant/audit/command-failures?${query}`;
      const response = await api.request('GET', path, { tenant: w.tenant.id, user: w.hr.id });
      expect(response.status, await response.clone().text()).toBe(200);
      const body = (await response.json()) as {
        items: { commandId: string; occurredAt: string }[];
        nextCursor: string | null;
      };
      return {
        rows: body.items.map((item) => [item.commandId, Date.parse(item.occurredAt) - base]),
        next: body.nextCursor,
      };
    };
    return { failAt, page };
  };

  it('写节点比读节点快 400ms：普通失败审计提交后读节点立即可读', async () => {
    const { failAt, page } = await failures('cross-node');
    await failAt(400, 'f617c-fast');
    expect((await page('commandId=f617c-fast')).rows).toEqual([['f617c-fast', 400]]);
  });

  it('读到首屏、取得游标后慢节点再写入的记录，续页不漏读', async () => {
    const { failAt, page } = await failures('cursor');
    await failAt(-3000, 'f617c-a');
    await failAt(-2000, 'f617c-b');
    await failAt(-1000, 'f617c-c');
    await failAt(400, 'f617c-fast'); // 快节点
    const first = await page('limit=2');
    await failAt(-1500, 'f617c-slow'); // 首屏之后，慢节点写入
    const pages = [first.rows];
    for (let next = first.next; next && pages.length < 5;) {
      const more = await page(`limit=2&cursor=${next}`);
      pages.push(more.rows);
      next = more.next;
    }
    expect(pages).toEqual([
      [
        ['f617c-fast', 400],
        ['f617c-c', -1000],
      ],
      [
        ['f617c-slow', -1500],
        ['f617c-b', -2000],
      ],
      [['f617c-a', -3000]],
    ]);
  });
});

// 第 13 轮审查 P2-1、第 14 轮审查 P2-1/P2-2（同键在途）：同一办理人先用某个命令键留下普通 409 失败（任职类型过期版本删除，
// 无成功台账），再用同键办理融入任务。两种拒绝（无原单＋员工越范围 / 命中不可读原单）在途期间，用同键回查两个出口
// （F-120、任职类型删除回查）须两侧同形、同耗时，不回退到旧失败记录；同键重叠的多笔按尝试登记，先结束的不清掉后一笔。期望值手写
describe.skipIf(testDbMode() !== 'pg')('AC-ON-BE16-10 同键回查在拒绝在途期间两侧同形（第 13、14 轮审查）', () => {
  /** 留下旧失败的节点比读节点快 skew 毫秒（时间更晚的旧失败不会被后写的新审计盖住）。 */
  const setup = async (label: string, keys: string[], skew = 0) => {
    const w = await world(label);
    const stage = await stageKit(w);
    const { deny, apply, task } = await mutexCase(w);
    const type = await w.created(`${EMPLOYMENT_API}/employment-types`, {
      name: '合成待删类别',
      displayOrder: 1,
      effectiveDate: '2020-01-01',
    });
    const writer = tenantApi(database().db, { clock: () => new Date(w.clock().getTime() + skew) });
    for (const key of keys) {
      const old = await writer.request('DELETE', `${EMPLOYMENT_API}/employment-types/${type.id}`, {
        tenant: w.tenant.id,
        user: w.hr.id,
        ifMatch: 0,
        idempotencyKey: key,
      });
      expect(old.status, await old.clone().text()).toBe(409);
      const ledger = await w.rows(
        sql`SELECT 1 FROM command_ledger WHERE tenant_id=${w.tenant.id} AND command_id=${key}`,
      );
      expect(ledger, '旧失败没有成功台账').toEqual([]);
      const readable = await w.request(w.hr.id, 'GET', resultOf(key));
      expect(await readable.json(), '发起拒绝前 F-120 读得到旧 409').toMatchObject({
        status: 'failed',
        httpStatus: 409,
      });
    }
    await apply();
    /** 两个按命令键读结果的出口：F-120 与任职类型删除回查（原版本 0），各带自己的耗时。缺省顺序调用；同键并发会争命令锁；并发时 between 在两次发出之间执行。 */
    const lookups = async (key: string, parallel = false, between?: () => Promise<void>) => {
      const timed = async (path: string) => {
        const start = performance.now();
        const response = await w.request(w.hr.id, 'GET', path);
        return { status: response.status, body: await response.json(), ms: performance.now() - start };
      };
      const removedPath = `${EMPLOYMENT_API}/employment-types/${type.id}/delete-result/${key}?revision=0`;
      // 每个请求发出就接管它的拒绝（between 或后一个请求期间先到的拒绝不会无人接收），放锁后统一收齐
      const settle = <V>(call: Promise<V>) =>
        call.then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
      const first = settle(timed(resultOf(key)));
      try {
        await (parallel ? between?.() : first);
      } catch (error) {
        await first; // between 自身失败也先收齐已发出的请求再抛
        throw error;
      }
      const second = settle(timed(removedPath));
      // 发出的请求全部收齐后再抛最早的失败：先失败的那个不会让后一个无人等待、拒绝落空
      const [one, two] = [await first, await second];
      if ('error' in one) throw one.error;
      if ('error' in two) throw two.error;
      const [result, removed] = [one.value, two.value];
      return {
        shape: { result: [result.status, result.body], removed: [removed.status, removed.body] },
        ms: [result.ms, removed.ms],
      };
    };
    const expected = (key: string) => ({
      result: [404, { error: { code: 'NOT_FOUND', message: '没有找到本人发起的该命令结果' } }],
      removed: [200, { commandId: key, id: type.id, revision: 0, status: 'unknown' }],
    });
    const count = async (query: ReturnType<typeof sql>) => (await w.rows<{ n: number }>(query))[0]!.n;
    const audits = (key: string) =>
      count(sql`SELECT count(*)::int AS n FROM audit_command_failures WHERE tenant_id=${w.tenant.id}
        AND command_id=${key} AND outcome='business_failed' AND error_code='NOT_FOUND' AND http_status=404`);
    const markers = () => count(sql`SELECT count(*)::int AS n FROM command_rejections_in_flight`);
    // 取各行的 attempt_id（按 jsonb 取，没有这一列的旧实现得 null，断言失败而不是 SQL 报错）
    const attempts = async (key: string) =>
      (
        await w.rows<{ id: string }>(sql`SELECT to_jsonb(m)->>'attempt_id' AS id FROM command_rejections_in_flight m
        WHERE command_id=${key} ORDER BY started_at`)
      ).map((row) => row.id);
    const auditPaths = async (key: string) =>
      (await w.rows<{ path: string }>(sql`SELECT path FROM audit_command_failures WHERE command_id=${key}`)).map(
        (row) => row.path,
      );
    const settled = (key: string) => ({
      result: [200, expect.objectContaining({ commandId: key, status: 'failed', httpStatus: 409 })],
      removed: [200, { commandId: key, id: type.id, revision: 0, status: 'unknown' }],
    });
    return {
      w,
      task,
      deny,
      lookups,
      expected,
      settled,
      audits,
      markers,
      attempts,
      auditPaths,
      ...stage,
    };
  };
  it('F-120 与任职类型删除回查：两侧在途期间同形，审计提交后各新增一条 404 审计', async () => {
    const keys = { range: 'f617c-fly-range', hit: 'f617c-fly-hit' };
    const { w, deny, lookups, expected, audits, markers, attempts } = await setup('inflight', Object.values(keys));
    /** 另一连接对 approval_instances 持锁到请求返回；在途期间（起点后 400、700ms）各回查一次。 */
    const inFlight = (api: ReturnType<typeof apiWith>, key: string) =>
      holding(w, 'approval_instances', async () => {
        const start = performance.now();
        // 先等本次办理的在途标记真的已提交（拒绝已在途），再按原偏移回查；偏移只保证不早于原采样点（F-643）
        const probes = [400, 700].map(async (offset) => {
          let id = '';
          await until(`${key} 的在途标记已提交`, async () => {
            const ids = await attempts(key);
            [id] = ids as [string];
            return ids.length === 1;
          });
          await at(start, offset);
          const shape = (await lookups(key)).shape;
          // 回查完成后本次尝试仍在途（标记行还是这个 id）：在途期望与结束后期望同形，样本跨过截止就证明不了在途（F-643 r1）
          expect(await attempts(key), `${key} 起点后 ${offset}ms 的探针回查完成时本次办理已结束，样本跨过截止`).toEqual(
            [id],
          );
          return shape;
        });
        probes.forEach((probe) => void probe.catch(() => undefined)); // 等待失败时先于 Promise.all 到来的拒绝不成为未处理拒绝
        await deny(api, key);
        return Promise.all(probes);
      });
    const range = await inFlight(apiWith(w, outOfScope()), keys.range);
    const hit = await inFlight(apiWith(w, detailPage(usingUser(w.hr.id))), keys.hit);
    expect(range, '越范围一侧').toEqual([expected(keys.range), expected(keys.range)]);
    expect(hit, '命中不可读原单一侧').toEqual([expected(keys.hit), expected(keys.hit)]);
    for (const key of Object.values(keys)) {
      expect((await lookups(key)).shape, '结束后返回值').toEqual(expected(key));
      expect(await audits(key), '两侧各新增一条 business_failed / NOT_FOUND / 404 审计').toBe(1);
    }
    expect(await markers(), '失败审计提交后在途标记已清除').toBe(0);
  });

  // 只验证两侧回查都真正执行了标记查询：本次标记提交后才锁表，逐个发出回查，各自的会话都卡在持锁会话的标记表读锁上，放锁后同形。
  // 命中一侧同时核验办理会话仍持命令锁、卡在审批实例表锁上（复核没被取消）：否则回查拿得到命令锁，“只在拿不到命令锁时跳查”的
  // 回归也会满足两个等待（第 18 轮审查 P2-2）。不比较耗时（删除回查先取字典排他锁，错过解锁间隔会排到下一窗，第 16 轮审查 P2-3）
  it('回查在途标记时两侧都执行了标记查询：标记表被锁住时两个出口都在等这把锁，放锁后与手写期望同形', async () => {
    const keys = { range: 'f617c-time-range', hit: 'f617c-time-hit' };
    const { w, deny, lookups, expected, attempts, phase, blockedPids } = await setup('timing', Object.values(keys));
    // 命中一侧：approval_instances 被锁，复核卡住（命令锁仍持有）；越范围一侧：不锁，业务事务早已退出、命令锁已放
    const sides = {
      hit: { api: () => apiWith(w, detailPage(usingUser(w.hr.id))), table: 'approval_instances' },
      range: { api: () => apiWith(w, outOfScope()), table: undefined },
    };
    for (const side of ['hit', 'range'] as const) {
      const { api, table } = sides[side];
      const run = async () => {
        const pending = deny(api(), keys[side]);
        await until('本次办理的在途标记已提交', async () => (await attempts(keys[side])).length === 1);
        // 越范围一侧：确认办理事务已退出、命令锁已放才发回查（命中一侧在表锁里持着命令锁，下面核验）
        if (!table) await until('办理事务已退出，命令锁已放', async () => (await phase(keys[side])).held === 0);
        // 命中一侧：先确认办理会话已持命令锁并卡在审批实例表锁（锁已被对方持有、可观测）再取样；标记提交早于办理会话排上表锁，
        // 不等这一步，下面的核验偶发读到尚未排上锁的瞬间（#970 冒烟 :1076，F-644）
        else
          await until('办理会话已持命令锁并卡在审批实例表锁', async () => {
            const { held, waits } = await phase(keys[side]);
            return held === 1 && waits === 1;
          });
        const [sent, failure] = await holding(w, 'command_rejections_in_flight', async () => {
          let first = 0;
          // 发出时就接管拒绝（allSettled），断言失败也先放锁收齐已发出的回查，保留首个断言失败
          const probes = Promise.allSettled([
            lookups(keys[side], true, async () => {
              await until('F-120 出口在等标记表读锁', async () => (await blockedPids()).length === 1);
              first = (await blockedPids())[0]!;
            }),
          ]);
          const failure = await (async () => {
            await until('删除回查另一个会话也在等', async () => (await blockedPids()).length === 2);
            expect(await blockedPids(), 'F-120 的会话仍在其中').toContain(first);
            if (table)
              expect(await phase(keys[side]), '办理会话仍持命令锁并卡在审批实例表锁').toMatchObject({
                held: 1,
                waits: 1,
              });
          })().catch((error: unknown) => error);
          return [probes, failure] as const;
        });
        const [probes] = await sent;
        await pending;
        if (failure) throw failure;
        if (probes.status === 'rejected') throw probes.reason;
        expect(probes.value.shape, `${side} 一侧`).toEqual(expected(keys[side]));
      };
      await (table ? holding(w, table, run) : run());
    }
  });

  // 不加标记表锁的耗时回归（第 15 轮审查 P2-1）：标记表锁会把两侧的回查拉到同一个解锁时点。这里改为让标记读取本身变慢
  // （测试库上临时加一条只收紧的限制性读取策略，每次读到标记行睡 80ms），两侧各自的读取各慢各的，不被统一解锁拉齐。
  // 仅靠往返次数差（约 1ms）无法过 50ms 的判据，所以用读取变慢放大“少查一次”
  it('回查耗时不靠标记表锁拉齐：持锁复核、慢复核在预算内结束两种阶段与越范围一侧耗时中位数差 < 50ms', async () => {
    const keys = {
      range: 'f617c-slow-range',
      held: [1, 2, 3].map((i) => `f617c-slow-held-${i}`),
      slow: 'f617c-slow-slow',
    };
    const { w, deny, lookups, expected, phase, waiting, attempts } = await setup(
      'slowread',
      Object.values(keys).flat(),
    );
    const rec = watched(database().db);
    const hit = () => apiWith(w, detailPage(usingUser(w.hr.id)), rec.db);
    /** 每轮回查前后各取阶段（held：持该命令键命令锁的会话数，waits：其中卡在审批实例表锁上的数），核对本轮办理（id）的标记仍是唯一一行。 */
    const rounds = async (key: string, id: string | Promise<string>, want: Partial<Stage>, count: 1 | 3 = 3) => {
      const out = [];
      for (let i = 0; i < count; i++) {
        const before = await phase(key);
        // 回查发起前的阶段取到即核对（F-638）：阶段不对时这一轮采到的耗时证明不了目标阶段，不等到最后统一比
        expect(before, `${key} 第 ${i + 1} 轮回查发起前的阶段`).toMatchObject(want);
        // 标记读取本身有 80ms 慢读策略：与回查同时读，不多占持锁复核的预算
        const [probe, ids] = await Promise.all([lookups(key, true), attempts(key)]);
        expect(ids, '每轮回查期间这次办理的在途标记仍在').toEqual([await id]);
        out.push({ before, ...probe, after: await phase(key) });
      }
      return out;
    };
    // F-744：持锁、办理、两个回查和逐轮标记读已占满被测池的 5 条连接，基线读另用一条。
    const baseline = await anotherPool(1);
    onTestFinished(() => baseline.close());
    const heldRound = (key: string) =>
      withTenant(
        baseline.db,
        w.tenant.id,
        async (tx) => {
          // withTenant 的 set_config 已在本轮回查前固定快照。基线的 80ms 慢读与本轮回查并行，不再串行消耗复核预算。
          const initial = tx
            .execute(
              sql`SELECT to_jsonb(m)->>'attempt_id' AS id FROM command_rejections_in_flight m
              WHERE command_id=${key} ORDER BY started_at`,
            )
            .then((result) => rowsOf<{ id: string }>(result)[0]!.id);
          const pending = [initial, rounds(key, initial, { held: 1, waits: 1 }, 1)] as const;
          try {
            const [id, probes] = await Promise.all(pending);
            return { id, probes };
          } catch (error) {
            // 保留最先出现的错误，等基线和已发回查都结束后再退出事务、释放表锁。
            await Promise.allSettled(pending);
            throw error;
          }
        },
        { isolationLevel: 'repeatable read', accessMode: 'read only' },
      );
    /** range：越范围，业务事务早已退出。held：每轮独立办理，确认持命令锁且在等审批实例表锁，回查一次即放锁，等办理结束再开始下一轮。slow：同样先确认在等锁，
     * 自办理请求发出起 150ms 放锁（复核预算 500ms 内：放锁前再确认仍在等、放锁点早于 350ms），确认办理事务退出、命令锁放掉后才回查。 */
    const sample = async (key: string, api: ReturnType<typeof apiWith>, mode: 'range' | 'held' | 'slow') => {
      let pending!: Promise<void>;
      let t0 = 0;
      let pid = 0;
      const begin = () => ((t0 = performance.now()), (pending = deny(api, key)));
      const waitsOnLock = async () => {
        begin();
        const waited = await waiting(key, t0, 350, () => false);
        pid = waited!.pid;
        if (mode === 'held') return heldRound(key);
        const id = (await attempts(key))[0]!;
        await at(t0, 150);
        // 放锁前仍是同一个会话在等表锁（复核没被取消）
        expect((await phase(key)).waiters, '放锁前办理事务仍在等表锁（复核没被取消）').toEqual([waited!.pid]);
        expect(performance.now() - t0, '放锁点在复核预算内').toBeLessThan(350);
        return { id, probes: [] };
      };
      let id = '';
      let probes: Awaited<ReturnType<typeof rounds>> = [];
      if (mode === 'range') {
        begin();
        // 等在途标记已提交、办理事务已退出（命令锁已放）再取样，不按固定 150ms 猜（F-643）
        await until('越范围一侧：在途标记已提交且办理事务已退出', async () => {
          const ids = await attempts(key);
          if (ids.length !== 1 || (await phase(key)).held !== 0) return false;
          [id] = ids as [string];
          return true;
        });
        probes = await rounds(key, id, { held: 0 });
      } else {
        ({ id, probes } = await holding(w, 'approval_instances', waitsOnLock));
      }
      if (mode === 'slow') {
        await until('放锁后办理事务退出，命令锁已放', async () => (await phase(key)).held === 0);
        probes = await rounds(key, id, { held: 0 });
      }
      await pending;
      if (mode === 'held') await until('放锁后办理事务退出，命令锁已放', async () => (await phase(key)).held === 0);
      // 慢复核一侧在预算内放锁：对它办理会话的取消一条都不该有（F-638，按会话号认）
      if (mode === 'slow')
        expect(
          rec.calls.filter((call) => call.pid === pid),
          `${key} 复核没超预算，不该有取消`,
        ).toEqual([]);
      return { probes };
    };
    // 租户事务会切到 app_user，建 / 删策略须用表属主的直连
    await database().db.execute(sql`CREATE POLICY f617c_slow_read ON command_rejections_in_flight AS RESTRICTIVE
      FOR SELECT USING ((SELECT true FROM pg_sleep(0.08)))`);
    try {
      const range = await sample(keys.range, apiWith(w, outOfScope()), 'range');
      const heldSamples: [string, typeof range][] = [];
      for (const key of keys.held) heldSamples.push([key, await sample(key, hit(), 'held')]);
      const held = { probes: heldSamples.flatMap(([, side]) => side.probes) };
      const slow = await sample(keys.slow, hit(), 'slow');
      const phases = (side: typeof range) => side.probes.flatMap((p) => [p.before, p.after]);
      const heldBy = (side: typeof range) => phases(side).map((p) => p.held);
      expect(heldBy(range), '越范围一侧：业务事务已退出，命令锁已放').toEqual(Array(6).fill(0));
      expect(
        phases(held).map((p) => [p.held, p.waits]),
        '持锁一侧：持命令锁的就是在等表锁的办理会话',
      ).toEqual(Array(6).fill([1, 1]));
      expect(heldBy(slow), '慢复核一侧：复核已结束、业务事务已退出，命令锁已放').toEqual(Array(6).fill(0));
      const median = (values: number[]) => [...values].sort((x, y) => x - y)[1]!;
      for (const [name, side] of [
        ['持锁', held],
        ['慢复核', slow],
      ] as const) {
        for (const endpoint of [0, 1]) {
          const [a, b] = [side, range].map(({ probes }) => probes.map((probe) => probe.ms[endpoint]!));
          const diff = Math.abs(median(a!) - median(b!));
          expect(diff, `${name}一侧与越范围一侧，出口 ${endpoint} 耗时（ms）${a} / ${b}`).toBeLessThan(50);
        }
      }
      for (const [key, { probes }] of [[keys.range, range], ...heldSamples, [keys.slow, slow]] as const) {
        for (const probe of probes) expect(probe.shape).toEqual(expected(key));
      }
    } finally {
      await database().db.execute(sql`DROP POLICY f617c_slow_read ON command_rejections_in_flight`);
    }
  });

  // 同一办理人、同一命令键，两条不同任务（不同员工、不同计划）重叠办理：后到的晚 300ms，先到的先提交审计。先到的提交后、
  // 后到的未结束期间，旧失败记录（写节点快 60 秒，不会被新审计盖住）不得被回查读到
  type Side = (w: RegularizationWorld) => Authorizer;
  const range: Side = () => outOfScope();
  const hit: Side = (w) => detailPage(usingUser(w.hr.id));
  it.each([
    ['先越范围、后命中不可读原单', range, hit],
    ['先命中不可读原单、后越范围', hit, range],
    ['两笔都越范围，先后截止', range, range],
  ] as [string, Side, Side][])(
    '同键重叠两条不同任务（%s）：两行标记并存，先结束的提交审计后只剩后一笔的，回查两侧仍同形，不回退旧失败',
    async (_name, first, second) => {
      const key = 'f617c-overlap';
      const { w, task, deny, lookups, expected, settled, audits, markers, attempts, auditPaths } = await setup(
        'overlap',
        [key],
        60_000,
      );
      const other = await otherTask(w);
      await other.apply();
      let firstId: string | undefined;
      const seen = await holding(w, 'approval_instances', async () => {
        const start = performance.now();
        const launchSecond = async () => {
          await until('第一笔已登记标记', async () => (await markers()) >= 1);
          [firstId] = await attempts(key); // 启动第二笔前记下第一笔的 attempt_id
          await at(start, 300);
          await other.deny(apiWith(w, second(w)), key);
        };
        const runs = Promise.all([deny(apiWith(w, first(w)), key), launchSecond()]);
        void runs.catch(() => undefined); // 取样等待失败时，两笔办理的拒绝由 finally 放锁后收尾，不成为未处理拒绝
        // 等第二笔的标记也已提交（两行并存）再取样：先取标记行、后取审计，审计只增不减，取到 0 即当时也是 0（F-643）
        let ids: string[] = [];
        await until(
          '第二笔的在途标记已提交（两行标记并存）',
          async () => ((ids = await attempts(key)), ids.length >= 2),
        );
        const both = { audits: await audits(key), ids };
        // 等第一笔的失败审计已提交（第二笔晚 300ms 发起、晚截止）再取样，不按固定 950ms 猜（F-643）
        await until('第一笔的失败审计已提交', async () =>
          (await auditPaths(key)).some((path) => path.includes(task.id)),
        );
        const state = { paths: await auditPaths(key), ids: await attempts(key), lookups: (await lookups(key)).shape };
        await runs;
        return { both, state };
      });
      expect(seen.both.audits, '两笔都已登记、都未提交：没有新审计').toBe(0);
      expect(seen.both.ids, '两行标记并存：第一笔的在其中').toContain(firstId);
      const secondId = seen.both.ids.find((id) => id !== firstId);
      expect(seen.both.ids, '两行是两次不同的尝试').toHaveLength(2);
      expect(secondId, '另一行就是第二笔的').toBeTypeOf('string');
      expect(seen.state.lookups, '先结束的一笔提交后，两个出口分别请求').toEqual(expected(key));
      // 审计按任务路径认：setup 留下的旧 409 审计路径是任职类型，不计入
      const audited = (id: string) => seen.state.paths.filter((path) => path.includes(id)).length;
      expect([audited(task.id), audited(other.task.id)], '第一笔任务的失败审计已提交、第二笔的还没').toEqual([1, 0]);
      expect(seen.state.ids, '剩下的一行恰是第二笔自己的').toEqual([secondId]);
      expect(await markers()).toBe(0);
      expect(await audits(key)).toBe(2);
      expect((await lookups(key)).shape, '两笔都截止后').toEqual(settled(key));
    },
  );
});
