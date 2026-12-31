/** AC-OA-34 / 44，DEC-1607、1608、1616、1620：停用行整组可达在前；首判与同键重放不能拼接两个时刻的权利。 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { addDays, MODULE_OBJECTS, ORG_ADJUSTMENT_DETAIL_OBJECT_CODE as DETAIL, tenantLocalDate } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as locks from '../../apps/api/src/advisory-lock.js';
import type { AuthorizationRequest } from '../../apps/api/src/authorization.js';
import { EMPLOYMENT_OBJECT } from '../../apps/api/src/modules/employment/context.js';
import * as validation from '../../apps/api/src/modules/employment/part-time/validation.js';
import * as partTimeItems from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import * as service from '../../apps/api/src/modules/org-adjustment/service.js';
import * as wholeCommand from '../../apps/api/src/modules/org-adjustment/whole-command.js';
import { registerScopeProvider, type ModuleScope } from '../../apps/api/src/modules/permission/module-access.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { deactivationWorld, footprint } from './AC-OA-33-support.js';
import { ALL, BASE, MAIN, only } from './AC-OA-head-support.js';
import { newOrg, rename, stop } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { insertPartTimeRecord } from './AC-PT-support.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const POSITION = MODULE_OBJECTS.jobPosition.code;
const ORG = MODULE_OBJECTS.organization.code;
const CREATE = `object.create@${EMPLOYMENT_OBJECT}`;
const UPDATE = `object.update@${EMPLOYMENT_OBJECT}`;
const TRANSFER = 'transferItems.departmentId';
const PART = 'partTimeItems.endDate';
const BLOCKED = 'ORG_ADJUSTMENT_TRANSFER_NOT_AVAILABLE';
const REFERENCED = 'ORG_ADJUSTMENT_ITEM_REFERENCED';
const actions = ['新建', '改目标', '删除'] as const;
type Action = (typeof actions)[number];
const openPlan = () => vi.spyOn(partTimeItems, 'blocksDeactivation').mockReturnValue(false);
afterEach(() => {
  vi.restoreAllMocks();
});

/** 来源部门一名主职（占一个职位）；`parts` 时子部门另有一条兼职，兼职员工的主职在停用子树之外。 */
async function scene(action: Action, parts = true) {
  const gate = openPlan();
  const w = await deactivationWorld(testDb().db, 'f800');
  const { id, effectiveDate } = w.view;
  const position = await w.position(w.src, `合成职位${uniqueSuffix()}`);
  const primary = await w.hireIn(w.src, position.id);
  const join = async () => {
    const employeeId = await w.hireIn(w.a);
    await w.inTenant((tx) =>
      insertPartTimeRecord(tx, {
        tenantId: w.tenant.id,
        employeeId,
        departmentId: w.sub,
        startDate: addDays(effectiveDate, -10),
      }),
    );
    return employeeId;
  };
  const part = parts ? await join() : undefined;
  if (action !== '新建') expect((await w.addStop()).status).toBe(201);
  const lead = (await w.rows(id)).find((row) => row.target_org_id === w.src)?.id;
  const { method, body } = {
    新建: { method: 'POST', body: w.stopBody() },
    改目标: { method: 'PATCH', body: { transferTo: { orgId: w.a } } },
    删除: { method: 'DELETE', body: undefined },
  }[action];
  const path = `${BASE}/${id}/org-items${lead ? `/${lead}` : ''}`;
  const request = async () => {
    const [key, ifMatch] = [randomUUID(), await w.revisionOf(id)];
    return { w, id, key, send: () => w.call(method, path, { body, idempotencyKey: key, ifMatch }) };
  };
  // 管理维度：部门都可达时仍逐人核对员工。
  const people = (...personIds: (string | undefined)[]): ModuleScope => ({
    ...EMPTY_SCOPE,
    hasDataPermission: true,
    terms: [
      {
        dimension: 'management' as const,
        orgIds: [w.a, w.b, w.src, w.sub],
        personIds: personIds.filter((person) => person !== undefined),
      },
    ],
  });
  return { ...(await request()), request, gate, primary, part, join, people };
}
type Scene = Awaited<ReturnType<typeof scene>>;
type Call = Pick<Scene, 'w' | 'id' | 'key' | 'send'>;

async function state({ w, id, key }: Call) {
  return w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`
    SELECT to_jsonb(h) head,
      (SELECT jsonb_agg(o ORDER BY seq) FROM org_adjustment_org_items o WHERE adjustment_id=h.id) org,
      (SELECT jsonb_agg(p ORDER BY seq) FROM org_adjustment_position_items p WHERE adjustment_id=h.id) positions,
      (SELECT jsonb_agg(t ORDER BY seq) FROM org_adjustment_transfer_items t WHERE adjustment_id=h.id) transfers,
      (SELECT jsonb_agg(p ORDER BY seq) FROM org_adjustment_part_time_items p WHERE adjustment_id=h.id) parts,
      (SELECT jsonb_agg(c) FROM command_ledger c WHERE command_id=${key}) receipt,
      (SELECT jsonb_agg(a ORDER BY id) FROM audit_events a WHERE object_type LIKE 'org-adjustment%') changes
    FROM org_adjustments h WHERE h.id=${id}`),
    ),
  );
}

async function success(res: Response) {
  const text = await res.text();
  expect([200, 201], text).toContain(res.status);
  return JSON.parse(text) as unknown;
}

async function refused(call: Call, status: number, response?: Response, before = state(call)) {
  const original = await before;
  const res = response ?? (await call.send());
  const text = await res.text();
  expect(res.status, text).toBe(status);
  const { error } = JSON.parse(text) as { error: { code: string; details?: { reason?: string } } };
  expect(error.code).toBe({ 403: 'FORBIDDEN', 404: 'NOT_FOUND', 409: 'CONFLICT' }[status]);
  if (status !== 409) expect(error.details).toBeUndefined();
  expect(await state(call)).toEqual(original);
  return { text, reason: error.details?.reason };
}

const stranger = async ({ w, id }: Call) => (await w.deleteTransfer(id, randomUUID())).text();

describe('改目标：旧、新两侧兼职整组先判可达，再判主职，最后判兼职写权', () => {
  it.each([CREATE, UPDATE])('停用子树新增范围外兼职员工，只缺 %s 时与陌生明细同一 404', async (denied) => {
    const call = await scene('改目标');
    await call.join();
    call.w.access.employment = call.people(call.primary, call.part);
    call.w.access.deniedOps = new Set([denied]);
    expect((await refused(call, 404)).text).toBe(await stranger(call));
  });

  it('新侧主职员工不可达，先于旧侧兼职写权', async () => {
    const call = await scene('改目标');
    await call.w.hireIn(call.w.src);
    call.w.access.employment = call.people(call.primary, call.part);
    call.w.access.deniedFields.add(PART);
    // 主职不可达沿用调动模块的既有正文，与新建、删除一致
    expect((await refused(call, 404)).text).toContain('员工不存在');
  });

  it('新、旧两侧都可达时仍按旧主职在前的次序回 403', async () => {
    const call = await scene('改目标');
    await call.join();
    call.w.access.deniedOps = new Set([CREATE]);
    await refused(call, 403);
  });
});

describe('生产关口：先后、状态、正文不变，快照预判不提前 404 / 403', () => {
  it.each(['员工不可达', '无任职新增权', '无兼职写权'])('新建，子树有兼职且%s，仍直接回 409', async (kind) => {
    const call = await scene('新建');
    call.gate.mockRestore();
    if (kind === '员工不可达') call.w.access.employment = call.people();
    if (kind === '无任职新增权') call.w.access.deniedOps = new Set([CREATE]);
    if (kind === '无兼职写权') call.w.access.deniedFields.add(PART);
    expect((await refused(call, 409)).reason).toBe(BLOCKED);
  });

  it('改目标，新侧兼职员工不可达仍回 409；旧侧缺权仍先回 404 / 403', async () => {
    const call = await scene('改目标');
    await call.join();
    call.gate.mockRestore();
    call.w.access.employment = call.people(call.primary, call.part);
    expect((await refused(call, 409)).reason).toBe(BLOCKED);
    call.w.access.employment = call.people(call.primary);
    expect((await refused(await call.request(), 404)).text).toBe(await stranger(call));
    call.w.access.employment = call.people(call.primary, call.part);
    for (const denied of [TRANSFER, PART]) {
      call.w.access.deniedFields.add(denied);
      await refused(await call.request(), 403);
      call.w.access.deniedFields.clear();
    }
  });

  it('改目标，旧复制职位已被手写引用时，先于关口回原 409', async () => {
    const call = await scene('改目标');
    const { w, id } = call;
    const copy = (await w.positionRows()).find((row) => row.adjust_type === 4)!.id;
    const body = w.transferBody(call.part!, { orgId: w.b }, { positionItemId: copy });
    await success(await w.addTransfer(id, body));
    call.gate.mockRestore();
    expect((await refused(await call.request(), 409)).reason).toBe(REFERENCED);
    // 同一行再缺旧主职写权：授权先于引用检查。
    w.access.deniedFields.add(TRANSFER);
    await refused(await call.request(), 403);
  });
});

describe.each(actions)('%s 对照', (action) => {
  it.each([true, false])('始终全权（兼职=%s）：成功，重放回执一致，写入结果符合计划', async (parts) => {
    const call = await scene(action, parts);
    const first = await success(await call.send());
    const written = await state(call);
    expect(await success(await call.send())).toEqual(first);
    expect(await state(call)).toEqual(written);
    const target = { 新建: call.w.b, 改目标: call.w.a, 删除: null }[action];
    const people = target ? [{ employee_id: call.primary, department_id: target }] : [];
    expect(await call.w.transfers()).toMatchObject(people);
    expect((await call.w.positionRows()).map((row) => row.adjust_type).sort()).toEqual(target ? [3, 4] : []);
    const [row] = written as { parts: { employee_id: string; department_id: string }[] | null }[];
    if (target && parts) expect(row!.parts).toMatchObject([{ employee_id: call.part, department_id: target }]);
    else expect(row!.parts).toBeNull();
  });

  it.each([
    ['任职新增权', 403],
    ['调动字段写权', 403],
    ['兼职字段写权', 403],
    ['兼职员工范围', 404],
    ['主职员工范围', 404],
  ] as const)('始终缺%s：首判与重放都回 %i，不写入', async (kind, status) => {
    const deny = ({ w, people, primary, part }: Scene) => {
      if (kind === '任职新增权') w.access.deniedOps = new Set([CREATE]);
      if (kind === '调动字段写权') w.access.deniedFields.add(TRANSFER);
      if (kind === '兼职字段写权') w.access.deniedFields.add(PART);
      if (kind === '兼职员工范围') w.access.employment = people(primary);
      if (kind === '主职员工范围') w.access.employment = people(part);
    };
    const first = await scene(action);
    deny(first);
    await refused(first, status);
    const again = await scene(action);
    await success(await again.send());
    deny(again);
    await refused(again, status);
  });

  it('首次和重放各用一个只读可重复读快照，快照内无行锁、咨询锁、写锁', async () => {
    const call = await scene(action);
    const load = service.loadAdjustment;
    const seen = new Map<Tx, { isolation: string; readonly: string; lock: boolean }>();
    vi.spyOn(service, 'loadAdjustment').mockImplementation(async (tx, tenantId, id, lock = false) => {
      const [settings] = resultRows<{ isolation: string; readonly: string }>(
        await tx.execute(sql`SELECT current_setting('transaction_isolation') AS isolation,
          current_setting('transaction_read_only') AS readonly`),
      );
      seen.set(tx, { ...settings!, lock: lock || !!seen.get(tx)?.lock });
      return load(tx, tenantId, id, lock);
    });
    const held: unknown[] = [];
    permissions(call.w, {
      before: async (tx) => {
        held.push(
          ...resultRows(
            await tx.execute(sql`SELECT locktype, mode FROM pg_locks
              WHERE pid=pg_backend_pid() AND current_setting('transaction_read_only')='on'
                AND (locktype='advisory' OR (locktype='relation' AND mode<>'AccessShareLock'))`),
          ),
        );
      },
    });
    for (let i = 0; i < 2; i++) {
      seen.clear();
      await success(await call.send());
      const transactions = [...seen.values()];
      expect(transactions.filter((tx) => tx.readonly === 'on')).toEqual([
        { isolation: 'repeatable read', readonly: 'on', lock: false },
      ]);
      expect(transactions.some((tx) => tx.readonly === 'off' && tx.lock)).toBe(true);
    }
    expect(held).toEqual([]);
  });
});

interface Grants {
  allow?(request: AuthorizationRequest, version: number): boolean;
  scope?(version: number): ModuleScope;
  /** 组织对象范围、看不到的字段；不给就是全部可见。 */
  orgs?(version: number): ModuleScope;
  hidden?(version: number): string[];
  before?(tx: Tx, request: AuthorizationRequest): Promise<void>;
}

/** 授权版本取真实租户表的 revision，每次都从产品传入的事务读；换权由另一条连接提交后才放行。 */
function permissions(w: Scene['w'], grants: Grants) {
  const pid = async (tx: Tx) => resultRows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() pid`))[0]!.pid;
  const version = async (tx: Tx) =>
    resultRows<{ revision: number }>(
      await tx.execute(sql`SELECT revision FROM permission_user_app_scopes
        WHERE user_id=${w.hr.id} AND app_code='F800'`),
    )[0]?.revision ?? 0;
  const colleagues = new Set<number>();
  registerScopeProvider(w.authorize, {
    authorize: async (req, tx) => {
      // 同事始终全权，不受本人换权影响；只记下用的是哪条连接
      if (req.userId !== w.hr.id) {
        if (tx) colleagues.add(await pid(tx));
        return true;
      }
      if (tx) await grants.before?.(tx, req);
      return grants.allow?.(req, tx ? await version(tx) : await w.inTenant(version)) ?? true;
    },
    scope: async (q, tx) => {
      if (q.userId !== w.hr.id) return ALL;
      const grant = q.objectCode === EMPLOYMENT_OBJECT ? grants.scope : q.objectCode === ORG ? grants.orgs : undefined;
      return grant?.(tx ? await version(tx) : await w.inTenant(version)) ?? ALL;
    },
    fields: async (_tenant, _user, code) => {
      const hidden = grants.hidden?.(await w.inTenant(version)) ?? [];
      const object = Object.values(MODULE_OBJECTS).find((obj) => obj.code === code);
      return new Set(object?.fields.map((field) => field.code).filter((item) => !hidden.includes(item)) ?? []);
    },
  });
  let commits = 0;
  const change = async (reader?: Tx, mutate?: (tx: Tx) => Promise<unknown>) => {
    const original = reader && (await pid(reader));
    await w.inTenant(async (tx) => {
      if (reader) expect(await pid(tx)).not.toBe(original);
      await mutate?.(tx);
      await tx.execute(sql`INSERT INTO permission_user_app_scopes (tenant_id,user_id,app_code)
        VALUES (${w.tenant.id},${w.hr.id},'F800')
        ON CONFLICT (tenant_id,user_id,app_code) DO UPDATE SET revision=permission_user_app_scopes.revision+1`);
    });
    commits++;
  };
  return { change, commits: () => commits, colleagues, pid };
}

type Right = (req: AuthorizationRequest) => boolean;
const field =
  (code: string): Right =>
  (req) =>
    req.resource === MAIN && !!req.fields?.includes(code);
/** 本次操作自己的行按钮（停用、编辑、删除组织明细），只在命令的前置判权里判。 */
const button: Right = (req) => !!req.resource?.startsWith(`${DETAIL}#`);
const position: Right = (req) => req.resource === POSITION;
const isCreate: Right = (req) => `${req.action}@${req.resource}` === CREATE;

/** 兼职可达检查后：收回兼职员工范围，授予任职新增权。 */
function swapReach(call: Scene) {
  const gate = permissions(call.w, {
    allow: (req, v) => v > 0 || !isCreate(req),
    scope: (v) => (v ? call.people(call.primary) : ALL),
  });
  const check = validation.requirePartTimeRecordScope;
  vi.spyOn(validation, 'requirePartTimeRecordScope').mockImplementation(async (...args) => {
    await check(...args);
    if (!gate.commits()) await gate.change(args[0]);
  });
  return gate;
}

/** `from` 最后一次判过、`to` 第一次待判之间，收回前者并授予后者：两份权利从不同时成立。 */
function swapRight(call: Scene, from: Right, to: Right) {
  const judged = new WeakSet<Tx>();
  const gate = permissions(call.w, {
    allow: (req, v) => (v ? !from(req) : !to(req)),
    before: async (tx, req) => {
      if (from(req)) judged.add(tx);
      else if (!gate.commits() && to(req) && judged.has(tx)) await gate.change(tx);
    },
  });
  return gate;
}
const swapPart = (call: Scene) => swapRight(call, field(TRANSFER), field(PART));
const swapPosition = (call: Scene) => swapRight(call, field(TRANSFER), position);
const swapButton = (call: Scene) => swapRight(call, button, field(TRANSFER));

describe('停用行自己的字段写权（orgItems.*）也在快照里判', () => {
  /** 路由层在命令之外判完全部前置权利，进命令之前换权。 */
  const swapOwnField = (call: Scene) => {
    const own = field('orgItems.transferToOrgId');
    const gate = permissions(call.w, { allow: (req, v) => (v ? !own(req) : !field(TRANSFER)(req)) });
    const run = wholeCommand.runWholeCommand;
    vi.spyOn(wholeCommand, 'runWholeCommand').mockImplementation(async (...args) => {
      await gate.change();
      return run(...args);
    });
    return gate;
  };

  it.each([
    ['新建', false],
    ['新建', true],
    ['改目标', false],
    ['改目标', true],
  ] as const)('%s（重放=%s）：路由判过后收回，并授调动字段写权，不得成功', async (action, replay) => {
    const call = await scene(action, false);
    if (replay) await success(await call.send());
    const gate = swapOwnField(call);
    await refused(call, 403);
    expect(gate.commits()).toBe(1);
  });
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('DEC-1608 PG 双连接换权', () => {
  const rejected = async (call: Scene, swap: (call: Scene) => ReturnType<typeof permissions>) => {
    const gate = swap(call);
    await refused(call, 403);
    expect(gate.commits()).toBe(1);
  };

  it.each(actions)('%s：兼职可达检查后收兼职范围、授任职新增权，不得成功', async (action) => {
    await rejected(await scene(action), swapReach);
  });

  it('删除：最后一次主职判权后收调动字段写权、授兼职结束日写权，不得成功', async () => {
    await rejected(await scene('删除'), swapPart);
  });

  it.each(actions)('%s后同键重放：兼职可达检查后换权，不得交出原回执', async (action) => {
    const call = await scene(action);
    await success(await call.send());
    await rejected(call, swapReach);
  });

  it.each(actions)('%s后同键重放：主职判权后换成兼职写权，不得交出原回执', async (action) => {
    const call = await scene(action);
    await success(await call.send());
    await rejected(call, swapPart);
  });

  it.each(actions)('只有主职的停用行，%s不能拼接两个时刻的写权', async (action) => {
    await rejected(await scene(action, false), action === '删除' ? swapPosition : swapButton);
  });

  it.each(actions)('只有主职的停用行，%s后同键重放不能拼接两个时刻的写权', async (action) => {
    const call = await scene(action, false);
    await success(await call.send());
    await rejected(call, swapPosition);
  });

  it.each(actions)('%s同键并发：首次快照未命中，败者按赢家的回执再判一次快照', async (action) => {
    const call = await scene(action);
    const lock = locks.advisoryLockSharedPair;
    let written: ReturnType<typeof state> | undefined;
    let gate: ReturnType<typeof permissions> | undefined;
    vi.spyOn(locks, 'advisoryLockSharedPair').mockImplementationOnce(async (...args) => {
      await success(await call.send());
      written = state(call);
      await written;
      gate = swapReach(call);
      return lock(...args);
    });
    const res = await call.send();
    expect(written).toBeDefined();
    // 命令后的快照只看得到换权之后：兼职员工已在范围外，与陌生明细同一 404
    expect((await refused(call, 404, res, written)).text).toBe(await stranger(call));
    expect(gate?.commits()).toBe(1);
  });
});

/** 与真实授权解析器同形：部门在范围内，且员工当前任职部门在范围内。 */
const within = (w: Scene['w'], ...orgIds: string[]): ModuleScope => {
  const personQuery = { kind: 'organization' as const, tenantId: w.tenant.id, asOf: today(w) };
  const terms = [{ dimension: 'management' as const, orgIds, personIds: [], personQuery }];
  return { ...EMPTY_SCOPE, hasDataPermission: true, terms };
};
const today = (w: Scene['w']) => tenantLocalDate(w.clock(), w.tenant.timezone);

/** 同事走正式接口把员工直接转到别的部门。 */
async function move({ w }: Call, employeeId: string, departmentId: string) {
  const [employee] = await w.inTenant(async (tx) =>
    resultRows<{ revision: number }>(
      await tx.execute(sql`SELECT revision FROM employment_employees WHERE id=${employeeId}`),
    ),
  );
  const body = {
    kind: 'transfer',
    mode: 'direct',
    effectiveDate: today(w),
    fields: { departmentId, positionId: null },
  };
  const path = `/api/tenant/employment/employees/${employeeId}/businesses`;
  await success(await w.call('POST', path, { ifMatch: employee!.revision, body }, w.hrbp.userId));
}

/** 租户角色（命令用的就是它）能读到的每张表：条数与内容指纹。换权写的授权版本表除外，它由用例自己改。 */
async function contents(w: Scene['w']) {
  return w.inTenant(async (tx) => {
    const tables = resultRows<{ name: string }>(
      await tx.execute(sql`SELECT relname AS name FROM pg_class
        WHERE relnamespace='public'::regnamespace AND relkind='r' AND has_table_privilege(oid, 'SELECT')
          AND relname<>'permission_user_app_scopes'`),
    );
    const found = new Map<string, { rows: number; digest: string }>();
    for (const { name } of tables) {
      const [row] = resultRows<{ rows: number; digest: string }>(
        await tx.execute(sql`SELECT count(*)::int AS rows,
          md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS digest FROM ${sql.identifier(name)} t`),
      );
      found.set(name, row!);
    }
    return found;
  });
}
type Contents = Awaited<ReturnType<typeof contents>>;

/** 内容有变化的表 → 条数增减；条数不变只改内容的记 0。 */
const written = (before: Contents, after: Contents) =>
  Object.fromEntries(
    [...after]
      .filter(([name, { digest }]) => digest !== before.get(name)?.digest)
      .map(([name, { rows }]) => [name, rows - (before.get(name)?.rows ?? 0)]),
  );

/**
 * 快照判完之后才变的情况，断言写的是实际结果。两档都已接受：数据和权限都变是 DEC-1613①；
 * 只变权限、但快照那一刻对同一份数据权限齐全是 DEC-1620。
 * 停用行只有主职，生产关口全程不替换：新建、改目标照常经过 409 关口，删除和重放本来就不经过。
 * 快照判完、命令还没取锁时第一次换权（收调动字段写权）；`moved` 时同事同时改任职数据：
 * 首次新建、改目标是把一名快照时不在范围内的员工转进来源部门，其余是把主职转出停用子树。
 * 命令内解析完任职范围、判调动字段写权之前第二次换权（还写权，收任职范围）。
 */
async function late(action: Action, replay: boolean, moved: boolean, last: Pick<Grants, 'orgs' | 'hidden'> = {}) {
  const call = await scene(action, false);
  call.gate.mockRestore();
  const { w, primary } = call;
  const outside = await w.orgOn('停用子树外部门', w.b, '2020-01-01');
  // 新建、改目标要在命令里重算调动明细：人转走就无须写权，转进来才拼得出两个时刻。
  const joiner = moved && !replay && action !== '删除' ? await w.hireIn(outside) : undefined;
  const first = replay ? await success(await call.send()) : undefined;
  const tree = within(w, w.a, w.b, w.src, w.sub);
  const scopes = moved && !joiner ? [tree, within(w, w.a, w.b, outside), tree] : [tree, tree, within(w, w.a, w.b)];
  const gate = permissions(w, {
    ...last,
    allow: (req, v) => v !== 1 || !field(TRANSFER)(req),
    scope: (v) => scopes[v]!,
    before: async (tx, req) => {
      if (gate.commits() === 1 && field(TRANSFER)(req)) await gate.change(tx);
    },
  });
  const lock = locks.advisoryLockSharedPair;
  let before: Awaited<ReturnType<typeof state>> = [];
  let others: unknown;
  let stored: Contents = new Map();
  vi.spyOn(locks, 'advisoryLockSharedPair').mockImplementationOnce(async (tx, ...keys) => {
    if (moved) {
      await (joiner ? move(call, joiner, w.src) : move(call, primary, outside));
      expect(gate.colleagues.size).toBeGreaterThan(0);
      expect(gate.colleagues).not.toContain(await gate.pid(tx));
    }
    await gate.change(tx);
    [before, others, stored] = [await state(call), await footprint(w), await contents(w)];
    return lock(tx, ...keys);
  });
  const res = await call.send();
  // 第二次换权发生在命令事务里，说明快照已经放行
  expect(gate.commits()).toBe(2);
  // 任职、组织、职位正式数据与各类待发消息都没动
  expect(await footprint(w)).toEqual(others);
  const tables = written(stored, await contents(w));
  return { call, res, first, before, tables, joiner, unseen: [primary, outside, ...(joiner ? [joiner] : [])] };
}

const tally = (rows: unknown[]) => {
  const { head, ...lists } = rows[0] as { head: { revision: number } } & Record<string, unknown[] | null>;
  return {
    revision: head.revision,
    ...Object.fromEntries(Object.entries(lists).map(([key, list]) => [key, (list as unknown[] | null)?.length ?? 0])),
  };
};

describe.skipIf(!process.env.TEST_DATABASE_URL)('快照判完之后才变：记录实际结果', () => {
  const tiers = [
    ['数据和权限都变（DEC-1613①）', true],
    ['只变权限（快照那一刻齐全，DEC-1620）', false],
  ] as const;
  const empty = { org: 0, positions: 0, transfers: 0, parts: 0, receipt: 0 };
  type Row = Record<string, unknown>;

  it.each(tiers)('首次新建，%s：成功，只写本单草稿明细，另有回执、变更日志、单据版本', async (_tier, moved) => {
    const { call, res, before, tables, joiner, unseen } = await late('新建', false, moved);
    expect(res.status).toBe(201);
    const { items } = (await success(res.clone())) as { items: Row[] };
    const people = joiner ? 2 : 1;
    expect(tables).toEqual({
      org_adjustments: 0,
      org_adjustment_org_items: 2,
      org_adjustment_position_items: 2,
      org_adjustment_transfer_items: people,
      command_ledger: 1,
      audit_events: 4 + people,
      audit_object_creators: 4 + people,
    });
    expect(tally(before)).toEqual({ ...empty, revision: 1, changes: 1 });
    const [after] = (await state(call)) as { head: Row; transfers: Row[] }[];
    expect(tally([after])).toEqual({
      revision: 2,
      org: 2,
      positions: 2,
      transfers: people,
      parts: 0,
      receipt: 1,
      changes: 5 + people,
    });
    expect(after!.head).toEqual({ ...(before[0] as { head: Row }).head, revision: 2 });
    const { w, primary } = call;
    expect(new Set(after!.transfers.map((row) => row.employee_id))).toEqual(new Set([primary, joiner ?? primary]));
    // 响应只有停用行和连带的子部门行；组织范围此刻仍含这两个部门，调动明细不在响应里
    expect(items.map((item) => item.targetOrgId)).toEqual([w.src, w.sub]);
    const text = await res.text();
    for (const id of unseen) expect(text).not.toContain(id);
  });

  it.each(tiers)('首次改目标，%s：成功，只改本单草稿明细，另有回执、变更日志、单据版本', async (_tier, moved) => {
    const { call, res, before, tables, joiner, unseen } = await late('改目标', false, moved);
    expect(res.status).toBe(200);
    const { items } = (await success(res.clone())) as { items: Row[] };
    const people = joiner ? 2 : 1;
    // 记 0 的是条数不变、内容重写：职位、调动明细按新目标重新生成
    expect(tables).toEqual({
      org_adjustments: 0,
      org_adjustment_org_items: 0,
      org_adjustment_position_items: 0,
      org_adjustment_transfer_items: people - 1,
      command_ledger: 1,
      audit_events: 6 + people,
      audit_object_creators: 2 + people,
    });
    expect(tally(before)).toEqual({ ...empty, revision: 2, org: 2, positions: 2, transfers: 1, changes: 6 });
    const [after] = (await state(call)) as { head: Row; transfers: Row[] }[];
    expect(tally([after])).toEqual({
      revision: 3,
      org: 2,
      positions: 2,
      transfers: people,
      parts: 0,
      receipt: 1,
      changes: 12 + people,
    });
    expect(after!.head).toEqual({ ...(before[0] as { head: Row }).head, revision: 3 });
    const { w, primary } = call;
    expect(new Set(after!.transfers.map((row) => row.employee_id))).toEqual(new Set([primary, joiner ?? primary]));
    expect(items.map((item) => [item.targetOrgId, item.transferToOrgId])).toEqual([[w.src, w.a]]);
    const text = await res.text();
    for (const id of unseen) expect(text).not.toContain(id);
  });

  describe.each(actions)('首次%s', (action) => {
    it.each(tiers)('%s，此刻又看不到停用的组织：404，只记一条失败审计', async (_tier, moved) => {
      const { call, res, before, tables } = await late(action, false, moved, {
        orgs: (v) => (v === 2 ? EMPTY_SCOPE : ALL),
      });
      expect(tables).toEqual({ audit_command_failures: 1 });
      await refused(call, 404, res, Promise.resolve(before));
    });
  });

  it.each(tiers)('删除，%s：成功，只删本单草稿明细，另有回执、变更日志、单据版本', async (_tier, moved) => {
    const { call, res, before, tables, unseen } = await late('删除', false, moved);
    const text = JSON.stringify(await success(res));
    expect(tables).toEqual({
      org_adjustments: 0,
      org_adjustment_org_items: -2,
      org_adjustment_position_items: -2,
      org_adjustment_transfer_items: -1,
      command_ledger: 1,
      audit_events: 5,
    });
    expect(tally(before)).toEqual({
      revision: 2,
      org: 2,
      positions: 2,
      transfers: 1,
      parts: 0,
      receipt: 0,
      changes: 6,
    });
    expect(tally(await state(call))).toEqual({
      revision: 3,
      org: 0,
      positions: 0,
      transfers: 0,
      parts: 0,
      receipt: 1,
      changes: 11,
    });
    for (const id of unseen) expect(text).not.toContain(id);
  });

  describe.each(actions)('%s后同键重放', (action) => {
    it.each(tiers)('%s：交出原回执但不写入，回执只有组织行，并按此刻可看字段裁剪', async (_tier, moved) => {
      const hidden = (v: number) => (v === 2 ? ['orgItems.transferToOrgId'] : []);
      const { call, res, first, before, tables, unseen } = await late(action, true, moved, { hidden });
      expect(tables).toEqual({});
      const { items, ...rest } = first as { items: Record<string, unknown>[] };
      const trimmed = items.map(({ transferToOrgId: _org, transferToItemId: _item, ...item }) => item);
      const body = await success(res);
      expect(body).toEqual({ ...rest, items: trimmed });
      for (const id of unseen) expect(JSON.stringify(body)).not.toContain(id);
      expect(await state(call)).toEqual(before);
    });

    it.each(tiers)('%s，此刻又看不到回执里的组织：404，不交出回执', async (_tier, moved) => {
      const orgs = (v: number) => (v === 2 ? EMPTY_SCOPE : ALL);
      const { call, res, before, tables } = await late(action, true, moved, { orgs });
      expect(tables).toEqual({ audit_command_failures: 1 });
      await refused(call, 404, res, Promise.resolve(before));
    });
  });
});

describe('改、删非停用行：多开的只读事务只认行类型，状态、正文、写入与原来直接走命令相同', () => {
  type Method = 'PATCH' | 'DELETE';

  /** 依次发一串会被拒和会成功的请求，返回每一步的状态、正文和本单落库结果；`judged` 为假时去掉认行类型这一步。 */
  async function trace(method: Method, kind: '新增行' | '修改行', judged: boolean) {
    const w = await deactivationWorld(testDb().db, 'f800');
    const { id } = w.view;
    const made = await w.addItem(
      id,
      kind === '新增行' ? newOrg(w.a, { name: '合成新增' }) : rename(w.a, { name: '合成改名' }),
    );
    const { items } = (await success(made)) as { items: { id: string }[] };
    const itemId = items[0]!.id;
    const run = wholeCommand.runWholeCommand;
    const seen: boolean[] = [];
    vi.spyOn(wholeCommand, 'runWholeCommand').mockImplementation((db, ctx, command) => {
      seen.push(!!command.guard?.judge);
      if (judged || !command.guard) return run(db, ctx, command);
      const { judge: _judge, ...guard } = command.guard;
      return run(db, ctx, { ...command, guard });
    });
    const known = new Map([
      [id, '本单'],
      [itemId, '本行'],
      [w.a, '甲'],
      [w.b, '乙'],
    ]);
    const plain = (value: unknown) =>
      JSON.stringify(value)
        .replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, (uuid) => known.get(uuid) ?? '其他')
        .replace(/[0-9a-f]{64}/g, '指纹')
        .replace(/(?<=[\u4e00-\u9fff])[0-9a-f]{12}/g, '后缀')
        .replace(/\d{4}-\d\d-\d\dT[^"]*/g, '时刻');
    const steps: { status: number; body: string; stored: string[] }[] = [];
    const send = async (over: { row?: string; key?: Call['key']; ifMatch?: number } = {}) => {
      const { row = itemId, key = randomUUID(), ifMatch = await w.revisionOf(id) } = over;
      const body = method === 'PATCH' ? { name: '合成再改' } : undefined;
      const res = await w.call(method, `${BASE}/${id}/org-items/${row}`, { body, idempotencyKey: key, ifMatch });
      const [stored] = (await state({ w, id, key, send })) as Record<string, unknown>[];
      const rows = Object.entries(stored!).flatMap(([name, list]) =>
        (Array.isArray(list) ? list : [list]).map((row: unknown) => `${name} ${plain(row)}`),
      );
      steps.push({ status: res.status, body: plain(await res.json()), stored: rows.sort() });
      return res;
    };
    w.access.org = only(w.b);
    await send();
    w.access.org = ALL;
    w.access.main = only(w.b);
    await send();
    w.access.main = ALL;
    await send({ row: randomUUID() });
    const ifMatch = await w.revisionOf(id);
    await send({ ifMatch: ifMatch - 1 });
    const key = randomUUID();
    await send({ key, ifMatch });
    await send({ key, ifMatch });
    w.access.org = only(w.b);
    await send({ key, ifMatch });
    w.access.org = ALL;
    await send({ key, ifMatch: ifMatch + 1 });
    expect(seen).toEqual(steps.map(() => true));
    vi.restoreAllMocks();
    return steps;
  }

  it.each([
    ['PATCH', '新增行'],
    ['PATCH', '修改行'],
    ['DELETE', '新增行'],
    ['DELETE', '修改行'],
  ] as const)('%s %s', async (method, kind) => {
    const steps = await trace(method, kind, true);
    expect(steps.map((step) => step.status)).toEqual([404, 404, 404, 409, 200, 200, 404, 409]);
    expect(steps).toEqual(await trace(method, kind, false));
  });
});

/**
 * 命令事务判旧侧主职写权时插入一次动作（DEC-1621 P2-3）。快照是可重复读，看不到之后的提交，所以跳过只读事务。
 * 只按请求内容认时点，不替换 409 关口，也不靠睡眠。
 */
function during(call: Scene, act: (tx: Tx) => Promise<unknown>) {
  let times = 0;
  const gate = permissions(call.w, {
    before: async (tx, req) => {
      if (times || !field(TRANSFER)(req)) return;
      const [mode] = resultRows<{ readonly: string }>(
        await tx.execute(sql`SELECT current_setting('transaction_read_only') AS readonly`),
      );
      if (mode!.readonly === 'on') return;
      times++;
      await act(tx);
    },
  });
  return { ...gate, times: () => times };
}

/** main 在这种情况下的响应正文。 */
const blockedBody = {
  error: {
    code: 'CONFLICT',
    message: '整支含编制或兼职记录的停用转移暂不开放',
    details: { reason: BLOCKED },
  },
};

const partsOf = async (call: Call) => {
  const [row] = (await state(call)) as { parts: { employee_id: string; department_id: string }[] | null }[];
  return (row!.parts ?? []).map((part) => [part.employee_id, part.department_id]).sort();
};

describe('P2-3 改目标：关口和生成只认旧侧处理完之后读到的兼职', () => {
  const insert = (call: Scene, tx: Tx, employeeId: string) =>
    insertPartTimeRecord(tx, {
      tenantId: call.w.tenant.id,
      employeeId,
      departmentId: call.w.sub,
      startDate: addDays(call.w.view.effectiveDate, -10),
    });

  it('旧侧判权期间子树多出兼职，生产关口仍回 409，不写入（同一连接模拟）', async () => {
    const call = await scene('改目标', false);
    call.gate.mockRestore();
    const employeeId = await call.w.hireIn(call.w.a);
    const gate = during(call, (tx) => insert(call, tx, employeeId));
    expect(JSON.parse((await refused(call, 409)).text)).toEqual(blockedBody);
    expect(gate.times()).toBe(1);
  });

  it.each([false, true])('关口放行（原来已有兼职=%s）：期间多出的兼职也生成，不漏（同一连接模拟）', async (parts) => {
    const call = await scene('改目标', parts);
    const { w, part } = call;
    const employeeId = await w.hireIn(w.a);
    const gate = during(call, (tx) => insert(call, tx, employeeId));
    await success(await call.send());
    expect(gate.times()).toBe(1);
    const people = [employeeId, ...(part ? [part] : [])];
    expect(await partsOf(call)).toEqual(people.map((id) => [id, w.a]).sort());
  });

  describe.skipIf(!process.env.TEST_DATABASE_URL)('PG 双连接，同事走正式入口', () => {
    /** 同事请求必须在另一条连接上提交完，才放行改目标请求。 */
    const colleague = (call: Scene, act: () => Promise<Response>) => {
      const gate = during(call, async (tx) => {
        await success(await act());
        expect(gate.colleagues.size).toBeGreaterThan(0);
        expect(gate.colleagues).not.toContain(await gate.pid(tx));
      });
      return gate;
    };
    const add = ({ w }: Scene, employeeId: string) =>
      w.call(
        'POST',
        `/api/tenant/employment/employees/${employeeId}/part-times`,
        { body: { partTimeType: 'part_time', startDate: today(w), fields: { departmentId: w.sub } } },
        w.hrbp.userId,
      );
    const end = async ({ w }: Scene) => {
      const { effectiveDate } = w.view;
      const sources = await w.inTenant((tx) =>
        partTimeItems.partTimeSources(tx, w.tenant.id, { orgIds: [w.sub] }, effectiveDate),
      );
      const [source] = [...sources.values()];
      const path = `/api/tenant/employment/part-times/${source!.id}`;
      const body = { endDate: addDays(effectiveDate, -1) };
      return w.call('PATCH', path, { ifMatch: source!.base!.revision, body }, w.hrbp.userId);
    };

    it('期间新增兼职：回 409，正文与一开始就有兼职时相同，单据、明细、回执、变更日志都不写', async () => {
      const call = await scene('改目标', false);
      call.gate.mockRestore();
      const employeeId = await call.w.hireIn(call.w.a);
      const gate = colleague(call, () => add(call, employeeId));
      const { text } = await refused(call, 409);
      expect(gate.times()).toBe(1);
      expect(JSON.parse(text)).toEqual(blockedBody);
      expect((await refused(await call.request(), 409)).text).toBe(text);
    });

    it('期间新增兼职，关口放行：按新读到的生成，含这条兼职', async () => {
      const call = await scene('改目标', false);
      const employeeId = await call.w.hireIn(call.w.a);
      const gate = colleague(call, () => add(call, employeeId));
      await success(await call.send());
      expect(gate.times()).toBe(1);
      expect(await partsOf(call)).toEqual([[employeeId, call.w.a]]);
    });

    const onlyPrimary = async (call: Scene) => {
      expect(await call.w.transfers()).toMatchObject([{ employee_id: call.primary, department_id: call.w.a }]);
      expect(await partsOf(call)).toEqual([]);
    };

    it('期间兼职被结束，关口放行：成功，只生成主职', async () => {
      const call = await scene('改目标', false);
      await call.join();
      const gate = colleague(call, () => end(call));
      await success(await call.send());
      expect(gate.times()).toBe(1);
      await onlyPrimary(call);
    });

    it('快照后新增、判旧侧期间又结束，生产关口：命令里提前读到的不算数，成功，只生成主职', async () => {
      const call = await scene('改目标', false);
      call.gate.mockRestore();
      const employeeId = await call.w.hireIn(call.w.a);
      const gate = colleague(call, () => end(call));
      const lock = locks.advisoryLockSharedPair;
      vi.spyOn(locks, 'advisoryLockSharedPair').mockImplementationOnce(async (tx, ...keys) => {
        await success(await add(call, employeeId));
        expect(gate.colleagues).not.toContain(await gate.pid(tx));
        return lock(tx, ...keys);
      });
      await success(await call.send());
      expect(gate.times()).toBe(1);
      await onlyPrimary(call);
    });

    it('对照：快照时就有兼职，生产关口在快照里直接回 409，不再进命令判旧侧', async () => {
      const call = await scene('改目标', false);
      call.gate.mockRestore();
      await call.join();
      const gate = colleague(call, () => end(call));
      expect(JSON.parse((await refused(call, 409)).text)).toEqual(blockedBody);
      expect(gate.times()).toBe(0);
    });
  });
});

describe('P2-1 新建停用行要有组织对象“启用状态”写权（设计 §6.3，与提交同口径）', () => {
  const enabled: Right = (req) => req.resource === ORG && !!req.fields?.includes('enabled');
  const deny = ({ w }: Call) => {
    const asked: string[] = [];
    permissions(w, {
      allow: (req) => {
        if (enabled(req)) asked.push(req.action);
        return !enabled(req);
      },
    });
    return asked;
  };
  /** 生产关口全程不替换；停用转移行只有主职。 */
  const creating = async (kind: string) => {
    const call = await scene('新建', false);
    call.gate.mockRestore();
    const { w, id, key } = call;
    const ifMatch = await w.revisionOf(id);
    const body = { 停用转移行: w.stopBody(), 普通停用行: stop(w.src), 改名行: rename(w.a) }[kind];
    return { ...call, send: () => w.call('POST', `${BASE}/${id}/org-items`, { body, idempotencyKey: key, ifMatch }) };
  };

  it.each(['停用转移行', '普通停用行'])('%s首次：缺这项写权回 403，不写入', async (kind) => {
    const call = await creating(kind);
    const asked = deny(call);
    await refused(call, 403);
    expect(new Set(asked)).toEqual(new Set(['object.update']));
  });

  it.each(['停用转移行', '普通停用行'])('%s先建成再撤权：同键重放回 403，草稿不变', async (kind) => {
    const call = await creating(kind);
    expect((await call.send()).status).toBe(201);
    deny(call);
    await refused(call, 403);
  });

  // DEC-1623：DEC-1616① “完全照 main” 的例外，main 上这里先回 409
  it('停用转移行同时撞生产关口：有这项写权回 409，缺了先回 403，都不写入', async () => {
    const call = await creating('停用转移行');
    await call.join();
    expect(JSON.parse((await refused(call, 409)).text)).toEqual(blockedBody);
    const asked = deny(call);
    await refused(call, 403);
    expect(new Set(asked)).toEqual(new Set(['object.update']));
  });

  it('对照：缺这项写权，新建改名行照常成功', async () => {
    const call = await creating('改名行');
    const asked = deny(call);
    expect((await call.send()).status).toBe(201);
    expect(asked).toEqual([]);
  });

  it.each(['改目标', '删除'] as const)('对照：缺这项写权，%s停用行与重放照旧成功，不判这一项', async (action) => {
    const call = await scene(action, false);
    call.gate.mockRestore();
    const asked = deny(call);
    const first = await success(await call.send());
    expect(await success(await call.send())).toEqual(first);
    const people = action === '改目标' ? [{ employee_id: call.primary, department_id: call.w.a }] : [];
    expect(await call.w.transfers()).toMatchObject(people);
    expect(asked).toEqual([]);
  });
});
