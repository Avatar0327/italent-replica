/** AC-OA-34 / 44，DEC-1607、1608、1616：停用行整组可达在前；首判与同键重放不能拼接两个时刻的权利。 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { addDays, MODULE_OBJECTS, ORG_ADJUSTMENT_DETAIL_OBJECT_CODE as DETAIL } from '@italent/domain';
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
import { deactivationWorld } from './AC-OA-33-support.js';
import { ALL, BASE, MAIN } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { insertPartTimeRecord } from './AC-PT-support.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const POSITION = MODULE_OBJECTS.jobPosition.code;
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
  registerScopeProvider(w.authorize, {
    authorize: async (req, tx) => {
      if (tx) await grants.before?.(tx, req);
      return grants.allow?.(req, tx ? await version(tx) : await w.inTenant(version)) ?? true;
    },
    scope: async (q, tx) =>
      q.objectCode === EMPLOYMENT_OBJECT
        ? (grants.scope?.(tx ? await version(tx) : await w.inTenant(version)) ?? ALL)
        : ALL,
    fields: async (_tenant, _user, code) =>
      new Set(
        Object.values(MODULE_OBJECTS)
          .find((obj) => obj.code === code)
          ?.fields.map((field) => field.code) ?? [],
      ),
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
  return { change, commits: () => commits };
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
