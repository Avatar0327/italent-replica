/** AC-OA-08 / 15 / 42，DEC-1491、1495：整单授权不能拼接两个时刻的权利。 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant, type Tx } from '@italent/db';
import { MODULE_OBJECTS, PART_TIME_BUTTONS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as locks from '../../apps/api/src/advisory-lock.js';
import type { AuthorizationRequest } from '../../apps/api/src/authorization.js';
import { editPartTime } from '../../apps/api/src/modules/employment/part-time/service.js';
import * as part from '../../apps/api/src/modules/org-adjustment/part-time-access.js';
import * as service from '../../apps/api/src/modules/org-adjustment/service.js';
import { registerScopeProvider, type ModuleScope } from '../../apps/api/src/modules/permission/module-access.js';
import type { InstanceView } from './AC-APV-support.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { estWorld } from './AC-OA-11e-support.js';
import { OA_CONDITIONS, oaNodes } from './AC-OA-approval-support.js';
import { EMP } from './AC-OA-exec-support.js';
import { ALL, BASE, MAIN, ORG, only, onlyPeople, type HeadWorld } from './AC-OA-head-support.js';
import { rename } from './AC-OA-items-support.js';
import { ptCrudWorld, type PtCrudWorld } from './AC-OA-pt-crud-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const position = MODULE_OBJECTS.jobPosition.code;
const capacity = MODULE_OBJECTS.establishment.code;
const { direct, edit } = PART_TIME_BUTTONS;
const routes = ['submit', 'rebase', 'resubmit'] as const;
type Route = (typeof routes)[number];
type World = Pick<HeadWorld, 'hr' | 'db' | 'authorize' | 'stored' | 'call'> & { tenant: { id: string } };
const tenant = <T>(w: World, work: (tx: Tx) => Promise<T>) => withTenant(w.db, w.tenant.id, work);
const pid = async (tx: Tx) => resultRows<{ pid: number }>(await tx.execute(sql`SELECT pg_backend_pid() pid`))[0]!.pid;
const button = (req: AuthorizationRequest, name: string) => req.resource?.includes(`#${name}@`);
afterEach(() => {
  vi.restoreAllMocks();
});

interface Grants {
  allow?(request: AuthorizationRequest, version: number): boolean;
  scope?(object: string, version: number): ModuleScope;
  after?(tx: Tx, request: AuthorizationRequest, version: number): Promise<void>;
}

// 授权夹具用真实租户表中的 revision 选择互斥授权集。权限切换与外部任职变更同事务提交。
// 每次判定都从产品传进来的 tx 读，不在 JS 中缓存版本，也不替产品指定隔离级别。
function permissions(w: World, grants: Grants) {
  const version = async (tx: Tx) => {
    const rows = resultRows<{ revision: number }>(
      await tx.execute(sql`
      SELECT revision FROM permission_user_app_scopes WHERE user_id=${w.hr.id} AND app_code='F777'`),
    );
    return rows[0]?.revision ?? 0;
  };
  registerScopeProvider(w.authorize, {
    authorize: async (req, tx) => {
      const v = await version(tx);
      const ok = grants.allow?.(req, v) ?? true;
      if (ok) await grants.after?.(tx, req, v);
      return ok;
    },
    scope: async (q, tx) =>
      grants.scope?.(q.objectCode ?? '', tx ? await version(tx) : await tenant(w, version)) ?? ALL,
    fields: async (_tenant, _user, code) =>
      new Set(
        Object.values(MODULE_OBJECTS)
          .find((obj) => obj.code === code)
          ?.fields.map((field) => field.code) ?? [],
      ),
  });
  let commits = 0;
  const change = async (reader: Tx, mutate?: (tx: Tx) => Promise<unknown>) => {
    const original = await pid(reader);
    await tenant(w, async (tx) => {
      expect(await pid(tx)).not.toBe(original);
      await mutate?.(tx);
      await tx.execute(sql`INSERT INTO permission_user_app_scopes (tenant_id,user_id,app_code)
        VALUES (${w.tenant.id},${w.hr.id},'F777')
        ON CONFLICT (tenant_id,user_id,app_code) DO UPDATE SET revision=permission_user_app_scopes.revision+1`);
    });
    commits++;
  };
  return { change, commits: () => commits };
}

async function request(w: World, id: string, route: Route, instance?: InstanceView) {
  const path = instance ? `/api/tenant/approval/instances/${instance.id}/resubmit` : `${BASE}/${id}/${route}`;
  const ifMatch = instance?.revision ?? (await w.stored(id))!.revision;
  const key = randomUUID();
  const send = (idempotencyKey: string | null = key) => w.call('POST', path, { body: {}, ifMatch, idempotencyKey });
  return { w, id, key, send };
}
type Call = Awaited<ReturnType<typeof request>>;

async function success(res: Response) {
  const text = await res.text();
  expect(res.status, text).toBe(200);
  return text;
}

async function scene(route: Route, withOrg = false) {
  const w = await ptCrudWorld(testDb().db, 'f777');
  const hrbp = await w.person('合成审批人', w.subject);
  const head = await w.person('合成负责人', w.subject);
  await w.setOrgRoles(w.subject, { hrbp: hrbp.employeeId, head: head.employeeId });
  await w.publishedProcess({ approvalType: 'org_adjustment', conditions: OA_CONDITIONS, nodes: oaNodes() });
  const id = await w.draft();
  if (withOrg) await w.item(id, rename(w.a));
  const employeeId = w.employeeId;
  await w.added(id, { operation: 1, employeeId, departmentId: w.a });
  await w.added(id, { operation: 2, employeeId, partTimeRecordId: await w.record(w.b) });
  let instance: InstanceView | undefined;
  if (route === 'resubmit') {
    await success(await (await request(w, id, 'submit')).send());
    const base = '/api/tenant/approval';
    const read = async () => {
      const res = await w.call('GET', `${base}/instances?role=initiated&businessId=${id}`);
      const first = ((await res.json()) as { items: InstanceView[] }).items[0]!;
      return (await (await w.call('GET', `${base}/instances/${first.id}`)).json()) as InstanceView;
    };
    const pending = await read();
    const task = pending.tasks.find((item) => item.status === 'pending')!;
    const options = { ifMatch: pending.revision, body: { comment: '合成驳回' } };
    await success(await w.call('POST', `${base}/tasks/${task.id}/reject`, options, hrbp.userId));
    instance = await read();
  }
  return { ...(await request(w, id, route, instance)), w };
}

// 业务表和原回执逐列比对，排除独立连接自己的任职审计、权限版本与请求失败记录。
async function state({ w, id, key }: Call) {
  return tenant(w, async (tx) =>
    resultRows(
      await tx.execute(sql`
    SELECT to_jsonb(h) head,
      (SELECT jsonb_agg(o ORDER BY seq) FROM org_adjustment_org_items o WHERE adjustment_id=h.id) org,
      (SELECT jsonb_agg(p ORDER BY seq) FROM org_adjustment_position_items p WHERE adjustment_id=h.id) positions,
      (SELECT jsonb_agg(e ORDER BY seq) FROM org_adjustment_establishment_items e WHERE adjustment_id=h.id) capacity,
      (SELECT jsonb_agg(t ORDER BY seq) FROM org_adjustment_transfer_items t WHERE adjustment_id=h.id) transfers,
      (SELECT jsonb_agg(p ORDER BY seq) FROM org_adjustment_part_time_items p WHERE adjustment_id=h.id) parts,
      (SELECT jsonb_agg(c) FROM command_ledger c WHERE command_id=${key}) receipt,
      (SELECT jsonb_agg(a ORDER BY id) FROM audit_events a WHERE object_type LIKE 'org-adjustment%') changes,
      (SELECT jsonb_agg(i ORDER BY id) FROM approval_instances i WHERE business_id=${id}) approvals
    FROM org_adjustments h WHERE h.id=${id}`),
    ),
  );
}

async function refused(call: Call, expected = [403], before = state(call), response?: Response) {
  const original = await before;
  const res = response ?? (await call.send());
  const text = await res.text();
  expect(expected, text).toContain(res.status);
  const error = JSON.parse(text).error;
  expect(error.code).toBe(res.status === 403 ? 'FORBIDDEN' : 'NOT_FOUND');
  expect(error.message).toMatch(
    /^(无权执行该操作|组织调整(申请|明细)不存在|组织不存在|编制明细不存在|职位明细不存在)$/,
  );
  expect(JSON.parse(text)).toEqual({ error: { code: error.code, message: error.message } });
  expect(await state(call)).toEqual(original);
  return text;
}

it.each(routes)('DEC-1495 %s 权限不变时首次与重放响应逐字一致', async (route) => {
  const call = await scene(route, route === 'rebase');
  const first = await success(await call.send());
  expect(await success(await call.send())).toBe(first);
});

it.each(routes)('DEC-1495 %s 首次和重放各用一个只读可重复读快照，无申请单行锁', async (route) => {
  const call = await scene(route);
  const load = service.loadAdjustment;
  const seen = new Map<Tx, { isolation: string; readonly: string; lock: boolean }>();
  vi.spyOn(service, 'loadAdjustment').mockImplementation(async (tx, tenantId, id, lock = false) => {
    const [settings] = resultRows<{ isolation: string; readonly: string }>(
      await tx.execute(sql`
      SELECT current_setting('transaction_isolation') AS isolation,
        current_setting('transaction_read_only') AS readonly`),
    );
    seen.set(tx, { ...settings!, lock: lock || !!seen.get(tx)?.lock });
    return load(tx, tenantId, id, lock);
  });
  const send = async () => {
    seen.clear();
    await success(await call.send());
    const transactions = [...seen.values()];
    expect(transactions.filter((t) => t.readonly === 'on')).toEqual([
      { isolation: 'repeatable read', readonly: 'on', lock: false },
    ]);
    expect(transactions.some((t) => t.readonly === 'off' && t.lock)).toBe(true);
  };
  await send();
  await send();
});

it.each(routes)('DEC-1495 %s 拒绝仍写业务失败审计，缺键和坏键优先返回 400', async (route) => {
  const call = await scene(route);
  call.w.access.deniedButtons.add(edit);
  await refused(call);
  const failures = await tenant(call.w, async (tx) =>
    resultRows(
      await tx.execute(sql`
    SELECT outcome,error_code,http_status FROM audit_command_failures WHERE command_id=${call.key}`),
    ),
  );
  expect(failures).toEqual([{ outcome: 'business_failed', error_code: 'FORBIDDEN', http_status: 403 }]);
  for (const key of [null, 'bad key']) expect((await call.send(key)).status).toBe(400);
});

it('DEC-1495 整单刷新在快照内也要求主对象 update，路由先判成功仍须复核', async () => {
  const w = await transferWorld(testDb().db, 'f777-update');
  const { id } = await w.created();
  permissions(w, { allow: (r) => r.resource !== MAIN || r.action !== 'object.update' });
  await refused(await request(w, id, 'rebase'));
});

it('DEC-1495 异内容和作废键按当前组织字段权复核，优先于台账冲突', async () => {
  const w = await transferWorld(testDb().db, 'f777-conflict');
  const { id } = await w.created();
  await w.item(id, rename(w.a));
  const call = await request(w, id, 'submit');
  await success(await call.send());
  const voided = randomUUID();
  await tenant(w, (tx) =>
    tx.execute(sql`INSERT INTO command_ledger (tenant_id,command_id,request_hash,response_status,response_body)
    SELECT tenant_id,${voided},request_hash,409,'{"code":"COMMAND_VOIDED","rollbackHttpStatus":500}'::jsonb
    FROM command_ledger WHERE command_id=${call.key}`),
  );
  const other = await request(w, id, 'submit');
  for (const [req, key, code] of [
    [other, call.key, 'IDEMPOTENCY_CONFLICT'],
    [call, voided, 'COMMAND_VOIDED'],
  ] as const) {
    w.access.deniedFields.add('orgItems.name');
    await refused({ ...req, key, send: () => req.send(key) });
    w.access.deniedFields.clear();
    const conflict = await req.send(key);
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code } });
  }
});

function toggleButtons(w: World) {
  const gate = permissions(w, {
    allow: (req, v) => !button(req, v ? direct : edit),
    after: async (tx, req) => {
      if (!gate.commits() && button(req, direct)) await gate.change(tx);
    },
  });
  return gate;
}

async function move(w: PtCrudWorld, record: string, departmentId: string) {
  const ctx = {
    tenantId: w.tenant.id,
    userId: await w.member('合成维护员'),
    timezone: w.tenant.timezone,
    now: w.clock(),
    commandId: randomUUID(),
    expectedRevision: 1,
  };
  return (tx: Tx) => editPartTime(tx, ctx, record, { departmentId });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)('DEC-1491 PG 双连接', () => {
  it.each([false, true])('原兼职换部门，收 B、授编辑，目标 A=%s', async (toA) => {
    const w = await ptCrudWorld(testDb().db, 'f777-move');
    const id = await w.draft();
    const record = await w.record(toA ? w.b : w.a);
    await w.added(id, { employeeId: w.employeeId, operation: 2, partTimeRecordId: record });
    const call = await request(w, id, 'rebase');
    const mutate = await move(w, record, toA ? w.a : w.b);
    const gate = permissions(w, {
      allow: (req, v) => toA || !!v || !button(req, edit),
      scope: (code, v) => (v && code === EMP ? onlyPeople(w.a, w.employeeId) : ALL),
    });
    const authorize = part.authorizePartTime;
    vi.spyOn(part, 'authorizePartTime').mockImplementationOnce(async (...args) => {
      await gate.change(args[0], mutate);
      return authorize(...args);
    });
    if (toA) {
      await success(await call.send());
      expect((await w.rows(id))[0]!.baseRecordRevision).toBe(2);
    } else await refused(call, [403, 404]);
    expect(gate.commits()).toBe(1);
  });

  it.each(routes)('DEC-1495 %s 兼职首行判完收直接新增、授编辑', async (route) => {
    const call = await scene(route);
    const gate = toggleButtons(call.w);
    await refused(call);
    expect(gate.commits()).toBe(1);
  });

  it.each(routes)('DEC-1495 %s 重放收直接新增、授编辑，提交和刷新仅回执留行', async (route) => {
    const call = await scene(route);
    await success(await call.send());
    if (route !== 'resubmit') await clearParts(call);
    const gate = toggleButtons(call.w);
    await refused(call);
    expect(gate.commits()).toBe(1);
  });

  it('职位新增与编辑权互换', async () => {
    const w = await estWorld(testDb().db, 'f777-position');
    const id = w.view.id;
    const target = await w.position(w.a, '合成原职位');
    for (const body of [
      { adjustType: 1, name: '合成新增', postId: w.post.id, orgId: w.a },
      { adjustType: 2, targetPositionId: target.id, name: '合成改名' },
    ]) {
      const ifMatch = (await w.stored(id))!.revision;
      const res = await w.call('POST', `${BASE}/${id}/position-items`, { body, ifMatch });
      expect(res.status, await res.clone().text()).toBe(201);
    }
    const gate = permissions(w, {
      allow: (r, v) => r.resource !== position || r.action !== (v ? 'object.create' : 'object.update'),
      after: async (tx, r) => {
        if (!gate.commits() && r.resource === position && r.action === 'object.create') await gate.change(tx);
      },
    });
    await refused(await request(w, id, 'submit'));
    expect(gate.commits()).toBe(1);
  });

  it('编制首行 A → 次行 B，互换编制范围', async () => {
    const w = await estWorld(testDb().db, 'f777-est');
    for (const orgId of [w.a, w.b]) {
      await w.capacity(orgId, 5);
      await w.estAdd({ operation: 2, orgId, delta: 1 });
    }
    const gate = permissions(w, {
      scope: (code, v) => (code === capacity ? only(v ? w.b : w.a) : ALL),
      after: async (tx, r) => {
        if (!gate.commits() && r.resource === capacity) await gate.change(tx);
      },
    });
    await refused(await request(w, w.view.id, 'submit'), [404]);
    expect(gate.commits()).toBe(1);
  });

  it('调动首行 A → 次行 B，互换组织范围', async () => {
    const w = await transferWorld(testDb().db, 'f777-transfer');
    const a = await w.org('合成甲', w.a);
    const b = await w.org('合成乙', w.a);
    const { id } = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
    for (const departmentId of [a, b]) await w.seed(id, await w.staff(w.b), { departmentId });
    const gate = permissions(w, {
      scope: (code, v) => (code === ORG ? only(w.a, w.b, v ? b : a) : ALL),
      after: async (tx, r) => {
        if (!gate.commits() && r.fields?.includes('transferItems.departmentId')) await gate.change(tx);
      },
    });
    await refused(await request(w, id, 'submit'), [404]);
    expect(gate.commits()).toBe(1);
  });

  it('提交已判组织范围后收范围、授组织名称写权', async () => {
    const w = await transferWorld(testDb().db, 'f777-org');
    const { id } = await w.created();
    await w.item(id, rename(w.a));
    const gate = permissions(w, {
      scope: (code, v) => (code === ORG && v ? only(w.b) : ALL),
      allow: (r, v) => !!v || r.resource !== ORG || !r.fields?.includes('name'),
      after: async (tx, r) => {
        if (!gate.commits() && r.resource === MAIN && r.fields?.includes('orgItems.name')) await gate.change(tx);
      },
    });
    await refused(await request(w, id, 'submit'));
    expect(gate.commits()).toBe(1);
  });

  it('同键并发：首次快照未命中，赢家写入后只在回执有行，败者须再判一次快照', async () => {
    const call = await scene('rebase');
    const lock = locks.advisoryLockSharedPair;
    let before: ReturnType<typeof state> | undefined;
    let gate: ReturnType<typeof toggleButtons> | undefined;
    vi.spyOn(locks, 'advisoryLockSharedPair').mockImplementationOnce(async (...args) => {
      await success(await call.send());
      await clearParts(call);
      before = state(call);
      await before;
      gate = toggleButtons(call.w);
      return lock(...args);
    });
    const res = await call.send();
    expect(before).toBeDefined();
    await refused(call, [403], before, res);
    expect(gate?.commits()).toBe(1);
    expect((await call.w.audits(call.id)).filter((a) => a === 'org-adjustment.rebase')).toHaveLength(1);
  });
});

async function clearParts({ w, id }: Call) {
  await tenant(w, (tx) => tx.execute(sql`DELETE FROM org_adjustment_part_time_items WHERE adjustment_id=${id}`));
}

async function rejectedPosition() {
  const w = await estWorld(testDb().db, 'f777-revision');
  const { id, revision: ifMatch } = w.view;
  const target = await w.position(w.a, '合成原职位');
  const body = { adjustType: 2, targetPositionId: target.id, name: '合成改名' };
  const res = await w.call('POST', `${BASE}/${id}/position-items`, { body, ifMatch });
  expect(res.status, await res.clone().text()).toBe(201);
  await w.submitted(id);
  await w.acted(id, w.hrbp, 'reject');
  const instance = await w.instance(id);
  const revision = (await w.stored(id))!.revision;
  return { ...(await request(w, id, 'resubmit', instance)), w, instance, revision };
}

it('DEC-1495 重提期间申请单未变，首次成功增版后同键重放返回原回执', async () => {
  const call = await rejectedPosition();
  const first = await success(await call.send());
  expect(await call.w.stored(call.id)).toMatchObject({ revision: call.revision + 1, approval_status: 1 });
  const written = await state(call);
  expect(await success(await call.send())).toBe(first);
  expect(await state(call)).toEqual(written);
});

describe.skipIf(!process.env.TEST_DATABASE_URL)('DEC-1495 PG 双连接重提与并发重放', () => {
  it('重提快照后互换字段写权并新增组织改名，命令判完组织后换回，申请单增版须拒绝', async () => {
    const call = await rejectedPosition();
    const { w, id, instance, revision } = call;
    const checked: string[] = [];
    let command: Tx | undefined;
    let edited: Awaited<ReturnType<typeof state>> | undefined;
    const gate = permissions(w, {
      allow: (r, v) => {
        if (r.resource !== MAIN || r.action !== 'object.update') return true;
        return !r.fields?.includes(v === 1 ? 'positionItems.name' : 'orgItems.name');
      },
      after: async (tx, r, v) => {
        if (r.resource !== MAIN || r.action !== 'object.update') return;
        if (r.fields?.includes('positionItems.name')) checked.push(`职位${v}`);
        if (tx === command && r.fields?.includes('orgItems.name')) {
          checked.push(`组织${v}`);
          await gate.change(tx);
        }
      },
    });
    const lock = locks.advisoryLockSharedPair;
    vi.spyOn(locks, 'advisoryLockSharedPair').mockImplementationOnce(async (...args) => {
      await lock(...args);
      command = args[0];
      await gate.change(command);
      await w.item(id, rename(w.a));
      edited = await state(call);
    });
    const res = await call.send();
    expect(checked).toEqual(['职位0', '组织1', '职位2']);
    expect(gate.commits()).toBe(2);
    expect(edited).toMatchObject([
      {
        head: { revision: revision + 1, approval_status: 6 },
        org: [{ target_org_id: w.a }],
        positions: [{ name: '合成改名' }],
        approvals: [{ id: instance.id, revision: instance.revision }],
        receipt: null,
      },
    ]);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: { code: 'REVISION_CONFLICT', message: '申请单已被修改，请刷新后重试' } });
    expect(await state(call)).toEqual(edited);
  });

  it('同键重提的赢家在快照后增版，败者仍拿到原回执', async () => {
    const call = await rejectedPosition();
    const lock = locks.advisoryLockSharedPair;
    let winner: string | undefined;
    vi.spyOn(locks, 'advisoryLockSharedPair').mockImplementationOnce(async (...args) => {
      winner = await success(await call.send());
      expect((await call.w.stored(call.id))!.revision).toBe(call.revision + 1);
      return lock(...args);
    });
    expect(await success(await call.send())).toBe(winner);
    expect((await call.w.audits(call.id)).filter((a) => a === 'org-adjustment.resubmit')).toHaveLength(1);
  });

  it.each(['submit', 'resubmit'] as const)('同键并发 %s 败者在赢家提交后须再判一次快照', async (route) => {
    const call = await scene(route);
    const lock = locks.advisoryLockSharedPair;
    let written: ReturnType<typeof state> | undefined;
    let gate: ReturnType<typeof toggleButtons> | undefined;
    vi.spyOn(locks, 'advisoryLockSharedPair').mockImplementationOnce(async (...args) => {
      await success(await call.send());
      // 提交只留回执里的兼职依据，重提按当前行判。
      if (route === 'submit') await clearParts(call);
      written = state(call);
      await written;
      gate = toggleButtons(call.w);
      return lock(...args);
    });
    const res = await call.send();
    expect(written).toBeDefined();
    await refused(call, [403], written, res);
    expect(gate?.commits()).toBe(1);
    expect((await call.w.audits(call.id)).filter((a) => a === `org-adjustment.${route}`)).toHaveLength(1);
  });
});
