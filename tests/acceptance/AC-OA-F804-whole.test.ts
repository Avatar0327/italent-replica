/**
 * F-804 整单校验（DEC-1630、DEC-1631、DEC-1634）：路由 7、提交、重提、审批编辑、同意共用一份内容检查，逐行列出；
 * 职责转交只给固定提示，看不到的只给通用提示。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import {
  CONTRACT,
  DEPARTMENT,
  DUTY,
  DUTY_INVALID,
  E,
  GENERIC,
  IN_FLIGHT,
  NOT_ELIGIBLE,
  NOT_HELD,
  NOT_REPORTING,
  NOT_VALID,
  envelope,
  inFlight,
  issue,
  rejected,
  setup,
  type F804,
} from './AC-OA-F804-support.js';
import { EMPLOYMENT_OBJECT } from '../../apps/api/src/modules/employment/context.js';
import { BASE, only, onlyPeople } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { uniqueSuffix } from './support/unique.js';

const db = useTestDb();
const POSITION = 'transferItems.positionId';
const world = (label: string) => setup(db().db, `f804w-${label}`);
/** 单上另有一条不带联动的调动行：审批人改的是它，出问题的行没人动。 */
const plainRow = async (f: F804) => f.save({}, await f.w.staff(f.w.a));
const editDepartment = (f: F804, itemId: string, value = f.headed) =>
  f.w.act(f.id, f.w.hrbp, 'edit', { fields: { [DEPARTMENT]: [{ itemId, value }] } });

/** 四个写入口：prepare 把单据推到该入口之前，send 发命令。 */
const ENTRIES = [
  { name: '提交', prepare: async () => {}, send: (f: F804) => f.w.submit(f.id) },
  {
    name: '重提',
    prepare: async (f: F804) => {
      await f.w.submitted(f.id);
      await f.w.acted(f.id, f.w.hrbp, 'reject');
    },
    send: (f: F804) => f.w.instanceAction(f.id, 'resubmit'),
  },
  {
    name: '审批中编辑',
    prepare: async (f: F804) => void (await f.w.submitted(f.id)),
    send: (f: F804, itemId: string, department?: string) => editDepartment(f, itemId, department),
  },
  {
    name: '同意前兜底',
    prepare: async (f: F804) => void (await f.w.submitted(f.id)),
    send: (f: F804) => f.w.act(f.id, f.w.hrbp, 'approve'),
  },
];

/** 第一行职责转交、第二行变更合同，保存时都合规；spoil 之后两行都不合规。 */
async function twoRows(label: string) {
  const f = await world(label);
  const first = await f.save(f.role());
  const colleague = await f.w.staff(f.w.a);
  const contractId = await f.w.contractOf(colleague);
  const second = await f.save(f.contract(contractId), colleague);
  const plain = await plainRow(f);
  const spoil = async () => {
    await f.setHead(f.headed, f.other);
    await f.terminate(contractId);
  };
  return { ...f, first, second, plain, spoil };
}

describe('AC-OA-F804 五个入口都逐行列出', () => {
  it('路由 7：两行都列', async () => {
    const f = await twoRows('check');
    expect(await f.w.checked(f.id)).toMatchObject({ valid: true });
    await f.spoil();
    expect(await f.w.checked(f.id)).toMatchObject({
      valid: false,
      errors: [issue(f.first, 1, DUTY_INVALID), issue(f.second, 2, NOT_VALID)],
    });
  });

  it.each(ENTRIES)('$name：400 逐行列全，单据零写入', async ({ name, prepare, send }) => {
    const f = await twoRows(`entry-${name}`);
    await prepare(f);
    await f.spoil();
    const error = await rejected(f, 400, () => send(f, f.plain));
    expect(error).toEqual(envelope(issue(f.first, 1, DUTY_INVALID), issue(f.second, 2, NOT_VALID)));
  });

  it('下属改向别人汇报、员工新出现同类型在途合同，也按行列出', async () => {
    const f = await world('others');
    const itemId = await f.save({ ...f.report(), ...f.contract() });
    await f.setManager(f.subordinate, f.other);
    await inFlight(f);
    expect((await f.w.checked(f.id)).errors).toEqual([issue(itemId, 1, IN_FLIGHT), issue(itemId, 1, DUTY_INVALID)]);
  });

  it('合同已删除：路由 7 归到该行、只给通用提示，另一行照常检查', async () => {
    const f = await world('deleted');
    const itemId = await f.save(f.contract());
    const colleague = await f.w.staff(f.w.a);
    const org = await f.headedOrg(colleague);
    const next = await f.save(f.role(org), colleague);
    await f.setHead(org, f.other);
    await f.setDeleted(true);
    expect((await f.w.checked(f.id)).errors).toEqual([issue(itemId, 1, GENERIC), issue(next, 2, DUTY_INVALID)]);
  });

  it('合同已删除：审批人编辑别的行，归到该行、只给通用提示', async () => {
    const f = await world('deleted-edit');
    const itemId = await f.save(f.contract());
    const plain = await plainRow(f);
    await f.w.submitted(f.id);
    await f.setDeleted(true);
    const error = await rejected(f, 400, () => editDepartment(f, plain));
    expect(error).toEqual(envelope(issue(itemId, 1, GENERIC)));
  });

  it('合同已删除：同意前仍由盲审先拦（现有行为不变）', async () => {
    const f = await world('deleted-approve');
    await f.save(f.contract());
    await f.w.submitted(f.id);
    await f.setDeleted(true);
    const res = await f.w.act(f.id, f.w.hrbp, 'approve');
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: { details: { reason: 'APPROVAL_BLIND_REVIEW' } } });
  });

  it('合同已删除：整单刷新、提交后同键重放仍是原有 404（现有行为不变）', async () => {
    const f = await world('deleted-kept');
    await f.save(f.contract());
    const post = (path: string, ifMatch: number, idempotencyKey: string) =>
      f.w.call('POST', `${BASE}/${f.id}/${path}`, { ifMatch, body: {}, idempotencyKey });
    const revision = await f.w.revisionOf(f.id);
    const key = randomUUID();
    await f.setDeleted(true);
    const refreshed = await rejected(f, 404, () => post('rebase', revision, randomUUID()));
    expect(refreshed).toEqual({ code: 'NOT_FOUND', message: '合同不存在' });
    await f.setDeleted(false);
    const first = await post('submit', revision, key);
    expect(first.status, await first.clone().text()).toBe(200);
    await f.setDeleted(true);
    const replayed = await rejected(f, 404, () => post('submit', revision, key));
    expect(replayed).toEqual({ code: 'NOT_FOUND', message: '合同不存在' });
  });

  it('合同已删除且在提交人合同范围外：与合同还在时的 404 逐字相同', async () => {
    const f = await world('deleted-outside');
    await f.save(f.contract());
    f.w.access.contractByUser = new Map([[f.w.hr.id, only(f.w.b)]]);
    const existing = await rejected(f, 404, () => f.w.submit(f.id));
    await f.setDeleted(true);
    expect(await rejected(f, 404, () => f.w.submit(f.id))).toEqual(existing);
  });

  it.each(ENTRIES.slice(0, 2))(
    '合同已删除：$name 归到该行、只给通用提示，不是 404',
    async ({ name, prepare, send }) => {
      const f = await world(`deleted-${name}`);
      const itemId = await f.save(f.contract());
      await prepare(f);
      await f.setDeleted(true);
      const error = await rejected(f, 400, () => send(f, itemId));
      expect(error).toEqual(envelope(issue(itemId, 1, GENERIC)));
    },
  );
});

/** 三档各只撤一个条件；reason 是那一行原本的具体原因。 */
const TIERS = [
  {
    name: '没有职责转交查看权',
    hide: (f: F804, user: string) => f.w.access.hiddenByUser.set(user, new Set([DUTY])),
    items: (id: string) => [issue(id, 1, NOT_VALID), issue(id, 1, GENERIC)],
    secret: NOT_HELD,
  },
  {
    name: '没有变更合同查看权',
    hide: (f: F804, user: string) => f.w.access.hiddenByUser.set(user, new Set([CONTRACT])),
    items: (id: string) => [issue(id, 1, GENERIC), issue(id, 1, DUTY_INVALID)],
    secret: NOT_VALID,
  },
  {
    name: '目标合同在合同范围外',
    hide: (f: F804, user: string) => {
      f.w.access.contractByUser = new Map([[user, only(f.w.b)]]);
    },
    items: (id: string) => [issue(id, 1, GENERIC), issue(id, 1, DUTY_INVALID)],
    secret: NOT_VALID,
  },
];

/** 同一行两项都不合规。 */
async function badRow(label: string) {
  const f = await world(label);
  const itemId = await f.save({ ...f.role(), ...f.contract() });
  const plain = await plainRow(f);
  const spoil = async () => {
    await f.setHead(f.headed, f.other);
    await f.terminate();
  };
  return { ...f, itemId, plain, spoil };
}

const auditReasons = (f: F804, commandId: string) =>
  f.w.inTenant(async (tx) =>
    resultRows(
      await tx.execute(sql`SELECT error_code, reason FROM audit_command_failures WHERE command_id=${commandId}`),
    ),
  );

describe.each(TIERS)('AC-OA-F804 $name', ({ name, hide, items, secret }) => {
  it('路由 7 只给通用提示，有权的人看得到那一项自己的提示', async () => {
    const f = await badRow(`tier-check-${name}`);
    await f.spoil();
    const seen = [issue(f.itemId, 1, NOT_VALID), issue(f.itemId, 1, DUTY_INVALID)];
    expect((await f.w.checked(f.id)).errors).toEqual(seen);
    hide(f, f.w.hr.id);
    expect((await f.w.checked(f.id)).errors).toEqual(items(f.itemId));
  });

  it('审批人编辑只给通用提示', async () => {
    const f = await badRow(`tier-edit-${name}`);
    await f.w.submitted(f.id);
    await f.spoil();
    hide(f, f.w.hrbp.userId);
    const error = await rejected(f, 400, () => editDepartment(f, f.plain));
    expect(error).toEqual(envelope(...items(f.itemId)));
    expect(JSON.stringify(error)).not.toContain(secret.reason);
  });
});

describe('AC-OA-F804 提交的错误体、失败审计与命令回查', () => {
  const attempt = async (f: F804) => {
    const commandId = randomUUID();
    const options = { ifMatch: await f.w.revisionOf(f.id), idempotencyKey: commandId, body: {} };
    const error = await rejected(f, 400, () => f.w.call('POST', `${BASE}/${f.id}/submit`, options));
    const result = await f.w.call('GET', `/api/tenant/commands/${commandId}/result`);
    const platform = resultRows(
      await db().db.execute(sql`SELECT * FROM platform_command_failures WHERE command_id=${commandId}`),
    );
    return { error, tenant: await auditReasons(f, commandId), platform, result: await result.text() };
  };

  const VISIBLE = {
    name: '都看得到',
    hide: () => {},
    items: (id: string) => [issue(id, 1, NOT_VALID), issue(id, 1, DUTY_INVALID)],
  };
  it.each([...TIERS.slice(0, 2), VISIBLE])('$name：审计只留通用原因码', async ({ name, hide, items }) => {
    const f = await badRow(`audit-${name}`);
    await f.spoil();
    hide(f, f.w.hr.id);
    const { error, tenant, platform, result } = await attempt(f);
    expect(error).toEqual(envelope(...items(f.itemId)));
    expect(tenant).toEqual([{ error_code: 'VALIDATION_FAILED', reason: GENERIC.reason }]);
    expect(platform).toEqual([]);
    for (const { reason, message } of [NOT_VALID, NOT_HELD]) {
      expect(result).not.toContain(reason);
      expect(result).not.toContain(message);
    }
  });
});

it('AC-OA-F804 查询人、审批人看不见下属任职：合规的单据校验通过、照样能同意', async () => {
  const f = await world('unseen');
  await f.save(f.report());
  await f.w.submitted(f.id);
  f.w.access.employment = onlyPeople(f.w.a, f.mover);
  expect((await f.w.checked(f.id)).errors).toEqual([]);
  const res = await f.w.act(f.id, f.w.hrbp, 'approve');
  expect(res.status, await res.clone().text()).toBe(200);
});

describe('AC-OA-F804 执行', () => {
  const executed = async (f: F804) => {
    f.w.setNow(`${E}T12:00:00Z`);
    await f.w.run();
    return f.w.inTenant(async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT execution_result, execution_reason, execution_message
          FROM org_adjustment_transfer_items WHERE adjustment_id=${f.id}`),
      ),
    );
  };
  const approved = async (f: F804) => {
    await f.w.submitted(f.id);
    await f.w.acted(f.id, f.w.hrbp, 'approve');
    await f.w.acted(f.id, f.w.head, 'approve');
    expect(await f.w.state(f.id)).toMatchObject({ approval: 2 });
  };

  it('合规的职责转交、合同变更：保存、校验、审批、执行全程成功', async () => {
    const f = await world('happy');
    const dutyTransfer = { ...f.role().dutyTransfer, subordinates: f.report().dutyTransfer.subordinates };
    await f.save({ dutyTransfer, ...f.contract() });
    expect(await f.w.checked(f.id)).toMatchObject({ valid: true, errors: [] });
    await approved(f);
    expect(await executed(f)).toMatchObject([{ execution_result: 1 }]);
  });

  it.each([
    {
      name: '负责人换人',
      make: (f: F804) => f.role(),
      spoil: (f: F804) => f.setHead(f.headed, f.other),
      why: NOT_HELD,
    },
    { name: '合同终止', make: (f: F804) => f.contract(), spoil: (f: F804) => f.terminate(), why: NOT_VALID },
  ])('审批通过后$name：执行仍按现有原因失败', async ({ name, make, spoil, why }) => {
    const f = await world(`exec-${name}`);
    await f.save(make(f));
    await approved(f);
    await spoil(f);
    expect(await executed(f)).toMatchObject([
      { execution_result: 2, execution_reason: why.reason, execution_message: why.message },
    ]);
  });
});

/** 读者的任职范围收到甲组织的这几个人，其余人（含乙组织的下属）都看不到。 */
const onlySees = (f: F804, ...people: string[]) => void (f.w.access.employment = onlyPeople(f.w.a, ...people));

/** 三个具体原因码和文字不得从任何出口带出来：响应正文、失败审计两张表、命令回查（DEC-1634）。 */
const SPECIFIC = [NOT_ELIGIBLE, NOT_REPORTING, NOT_HELD].flatMap(({ reason, message }) => [reason, message]);
type Failure = { command_id: string; actor_user_id: string; error_code: string; reason: string; http_status: number };
async function expectNoSpecific(f: F804, body: unknown) {
  const failures = await f.w.inTenant(async (tx) =>
    resultRows<Failure>(await tx.execute(sql`SELECT * FROM audit_command_failures`)),
  );
  const platform = resultRows(
    await db().db.execute(sql`SELECT * FROM platform_command_failures WHERE subject_tenant_id=${f.w.tenant.id}::uuid`),
  );
  const receipts = [];
  for (const { command_id: id, actor_user_id: actor } of failures) {
    const res = await f.w.call('GET', `/api/tenant/commands/${id}/result`, {}, actor);
    const receipt = await res.text();
    expect(res.status, receipt).toBe(200);
    receipts.push(receipt);
  }
  const text = JSON.stringify([body, failures, platform, receipts]);
  for (const secret of SPECIFIC) expect(text).not.toContain(secret);
  return failures;
}

/** 写入口被拒：只有这一行的固定提示，零写入；失败审计留了痕但只有通用原因码。 */
async function rejectedDuty(f: F804, itemId: string, send: () => Promise<Response>) {
  const error = await rejected(f, 400, send);
  expect(error).toEqual(envelope(issue(itemId, 1, DUTY_INVALID)));
  const failures = await expectNoSpecific(f, error);
  expect(failures.length).toBeGreaterThan(0);
  for (const row of failures)
    expect(row).toMatchObject({ error_code: 'VALIDATION_FAILED', reason: 'VALIDATION_FAILED' });
}
async function checkedDuty(f: F804, itemId: string) {
  const result = await f.w.checked(f.id);
  expect(result).toMatchObject({ valid: false });
  expect(result.errors).toEqual([issue(itemId, 1, DUTY_INVALID)]);
  await expectNoSpecific(f, result);
}

/** 乙组织的一名下属：职责转交保存时向调动人汇报，之后改向别人汇报。 */
async function away(label: string) {
  const f = await world(label);
  const { id: employeeId } = await f.w.employee('ZZ_乙组织下属');
  await f.w.hire(employeeId, { departmentId: f.w.b, directManagerId: f.mover });
  const itemId = await f.save(f.report(f.receiver, employeeId));
  const colleague = await f.w.staff(f.w.a);
  const plain = await f.save({}, colleague);
  return { ...f, itemId, colleague, plain, employeeId, leaveMover: () => f.setManager(employeeId, f.other) };
}

/** 读者自己从任职读接口看这名下属：用来证明权限确实收回了。 */
async function readRecord(f: F804, employeeId: string, user: string) {
  const res = await f.w.call('GET', `/api/tenant/employment/employees/${employeeId}/records`, {}, user);
  return { status: res.status, text: await res.text() };
}

describe('AC-OA-F804 职责转交在整单里只给固定提示，不随读者能看到什么变化', () => {
  const READERS = [
    { entry: '路由 7', user: (f: F804) => f.w.hr.id, prepare: ENTRIES[0]!.prepare },
    { entry: '审批人点同意', user: (f: F804) => f.w.hrbp.userId, prepare: ENTRIES[3]!.prepare },
  ];
  const REVOKED = [
    {
      name: '任职对象查看权',
      revoke: (f: F804) => void (f.w.access.deniedOps = new Set([`object.view@${EMPLOYMENT_OBJECT}`])),
      status: 403,
    },
    {
      name: '直线上级字段查看权',
      revoke: (f: F804, user: string) => void f.w.access.hiddenByUser.set(user, new Set(['directManagerId'])),
      status: 200,
    },
  ];
  const cases = READERS.flatMap((reader) => REVOKED.map((right) => ({ ...reader, ...right })));
  it.each(cases)('$entry：收回$name，下属改向他人汇报，仍拦下', async ({ entry, name, ...row }) => {
    const f = await away(`revoked-${entry}-${name}`);
    await row.prepare(f);
    await f.leaveMover();
    const user = row.user(f);
    expect((await readRecord(f, f.employeeId, user)).text).toContain(f.other);
    row.revoke(f, user);
    const read = await readRecord(f, f.employeeId, user);
    expect(read.status, read.text).toBe(row.status);
    expect(read.text).not.toContain(f.other);
    if (entry === '路由 7') await checkedDuty(f, f.itemId);
    else await rejectedDuty(f, f.itemId, () => f.w.act(f.id, f.w.hrbp, 'approve'));
  });

  it('路由 7：靠“本人创建”范围可读的下属，去掉这个范围后返回完全相同', async () => {
    const f = await away('creator');
    await f.leaveMover();
    const scope = onlyPeople(f.w.a, f.mover, f.colleague);
    const own = { dimension: 'using_user', orgIds: [], personIds: [], creatorId: f.w.hr.id } as const;
    f.w.access.employment = { ...scope, terms: [...scope.terms!, own] };
    expect((await readRecord(f, f.employeeId, f.w.hr.id)).text).toContain(f.other);
    await checkedDuty(f, f.itemId);
    const readable = await f.w.checked(f.id);
    f.w.access.employment = scope;
    expect((await readRecord(f, f.employeeId, f.w.hr.id)).status).toBe(404);
    expect(await f.w.checked(f.id)).toEqual(readable);
  });

  it.each(['路由 7', ...ENTRIES.slice(2).map(({ name }) => name)])(
    '%s：组织角色换人、角色部门移出读者的组织范围',
    async (entry) => {
      const f = await world(`role-${entry}`);
      const itemId = await f.save(f.role());
      const plain = await plainRow(f);
      const inScope = await f.headedOrg(f.other);
      const write = ENTRIES.find(({ name }) => name === entry);
      await write?.prepare(f);
      await f.setHead(f.headed, f.other);
      f.w.access.org = only(f.w.subject, f.w.a, f.w.b, inScope);
      if (write) await rejectedDuty(f, itemId, () => write.send(f, plain, inScope));
      else await checkedDuty(f, itemId);
    },
  );

  it.each([
    { name: '接收人离职', spoil: (f: F804) => f.leave(f.receiver) },
    { name: '下属离职', spoil: (f: F804) => f.leave(f.subordinate) },
  ])('路由 7：$name', async ({ name, spoil }) => {
    const f = await world(`left-${name}`);
    const itemId = await f.save(f.report());
    await spoil(f);
    await checkedDuty(f, itemId);
  });

  /** 同一张单、同一行轮流换成各种不合规的职责转交（可信夹具直接改库），人和组织事先备好。 */
  async function variants(f: F804) {
    const [left, gone, moved] = [await f.w.staff(f.w.b), await f.reporting(f.mover), await f.reporting(f.other)];
    for (const person of [left, gone]) await f.leave(person);
    const lost = f.role(await f.headedOrg(f.other)).dutyTransfer;
    const away = f.report(left, moved).dutyTransfer;
    return {
      接收人离职: f.report(left).dutyTransfer,
      下属离职: f.report(f.receiver, gone).dutyTransfer,
      接收人是调动人本人: f.report(f.mover).dutyTransfer,
      接收人是下属本人: f.report(f.subordinate).dutyTransfer,
      下属改向他人汇报: f.report(f.receiver, moved).dutyTransfer,
      组织角色换人: lost,
      同时多处: { ...away, orgRoles: lost.orgRoles },
    };
  }
  const CHECK = { name: '路由 7', prepare: async () => {}, send: (f: F804) => f.w.check(f.id) };
  it.each([CHECK, ...ENTRIES])('$name：各种不合规的返回逐字一致', async ({ name, prepare, send }) => {
    const f = await world(`same-${name}`);
    const cases = await variants(f);
    const itemId = await f.save(f.report());
    const plain = await plainRow(f);
    await prepare(f);
    const returned: Record<string, unknown> = {};
    for (const [label, dutyTransfer] of Object.entries(cases)) {
      const linkage = JSON.stringify({ dutyTransfer });
      await f.w.inTenant((tx) =>
        tx.execute(sql`UPDATE org_adjustment_transfer_items SET linkage=${linkage}::jsonb WHERE id=${itemId}::uuid`),
      );
      const res = await send(f, plain);
      returned[label] = { status: res.status, body: await res.text() };
    }
    const problem = issue(itemId, 1, DUTY_INVALID);
    const [first] = Object.values(returned) as { status: number; body: string }[];
    expect(returned).toEqual(Object.fromEntries(Object.keys(cases).map((label) => [label, first])));
    expect(first!.status).toBe(name === '路由 7' ? 200 : 400);
    const body = JSON.parse(first!.body) as { errors?: unknown; error?: unknown };
    if (name === '路由 7') expect(body.errors).toEqual([problem]);
    else expect(body.error).toEqual(envelope(problem));
    const failures = await expectNoSpecific(f, returned);
    const traces = failures.map(({ error_code, reason, http_status }) => ({ error_code, reason, http_status }));
    const trace = { error_code: 'VALIDATION_FAILED', reason: 'VALIDATION_FAILED', http_status: 400 };
    expect(traces).toEqual(name === '路由 7' ? [] : Object.keys(cases).map(() => trace));
  });

  it('同一行职责转交有多处不合规也只有一条', async () => {
    const f = await world('several');
    const second = await f.headedOrg(f.mover);
    const orgRoles = [f.role(), f.role(second)].flatMap(({ dutyTransfer }) => dutyTransfer.orgRoles);
    const { subordinates } = f.report().dutyTransfer;
    const itemId = await f.save({ dutyTransfer: { subordinates, orgRoles } });
    await f.setHead(f.headed, f.other);
    await checkedDuty(f, itemId);
    await f.setHead(second, f.other);
    await f.setManager(f.subordinate, f.other);
    await checkedDuty(f, itemId);
    await f.leave(f.receiver);
    await checkedDuty(f, itemId);
    await rejectedDuty(f, itemId, () => f.w.submit(f.id));
  });

  it('路由 7：下属在任职范围内、移出范围后，返回完全相同', async () => {
    const f = await away('unseen-check');
    await f.leaveMover();
    await checkedDuty(f, f.itemId);
    onlySees(f, f.mover, f.colleague);
    await checkedDuty(f, f.itemId);
  });

  it('路由 7：两名下属只看得到不合规的那名，同样是固定提示', async () => {
    const f = await away('unseen-mixed');
    const receiverId = f.receiver;
    const subordinates = [f.employeeId, f.subordinate].map((employeeId) => ({
      employeeId,
      receiverId,
      relation: 'direct',
    }));
    const linkage = { dutyTransfer: { subordinates, orgRoles: [] } };
    expect((await f.w.patchTransfer(f.id, f.itemId, { linkage })).status).toBe(200);
    await f.setManager(f.subordinate, f.other);
    onlySees(f, f.mover, f.colleague, f.subordinate);
    await checkedDuty(f, f.itemId);
  });

  it.each(ENTRIES.slice(2))('$name：下属在任职范围内、移出范围后，返回完全相同', async ({ name, prepare, send }) => {
    const f = await away(`unseen-${name}`);
    await prepare(f);
    await f.leaveMover();
    await rejectedDuty(f, f.itemId, () => send(f, f.plain));
    onlySees(f, f.mover, f.colleague);
    await rejectedDuty(f, f.itemId, () => send(f, f.plain));
  });

  /** 逐行判权按下属任职所在部门放行：本人不在范围内也走得到整单校验。 */
  it.each(ENTRIES.slice(0, 2))('$name：下属在任职范围内、移出范围后，返回完全相同', async ({ name, prepare, send }) => {
    const f = await world(`unseen-${name}`);
    const itemId = await f.save(f.report());
    await prepare(f);
    await f.setManager(f.subordinate, f.other);
    await rejectedDuty(f, itemId, () => send(f, itemId));
    onlySees(f, f.mover);
    await rejectedDuty(f, itemId, () => send(f, itemId));
  });

  it.each(ENTRIES.slice(0, 2))('$name：下属的部门也在范围外，仍由逐行判权先拒', async ({ name, prepare, send }) => {
    const f = await away(`unseen-gate-${name}`);
    await prepare(f);
    await f.leaveMover();
    onlySees(f, f.mover, f.colleague);
    const error = await rejected(f, 404, () => send(f, f.itemId));
    const message = '联动记录不在当前数据范围，请由覆盖该范围的人员操作';
    expect(error).toEqual({ code: 'LINKED_RECORD_OUT_OF_SCOPE', message });
  });
});

describe('AC-OA-F804 同一行看不到的联动问题只给一条', () => {
  const hideBoth = (f: F804, user: string) => f.w.access.hiddenByUser.set(user, new Set([DUTY, CONTRACT]));

  it.each([
    { name: '只有职责转交不合规', break: (f: F804) => f.setHead(f.headed, f.other) },
    { name: '只有合同不合规', break: (f: F804) => f.terminate() },
    { name: '合同已删除', break: (f: F804) => f.setDeleted(true) },
  ])('路由 7：$name 与两项都不合规，返回完全相同', async ({ name, break: spoilOne }) => {
    const f = await badRow(`merge-${name}`);
    hideBoth(f, f.w.hr.id);
    await spoilOne(f);
    const one = (await f.w.checked(f.id)).errors;
    expect(one).toEqual([issue(f.itemId, 1, GENERIC)]);
    await f.spoil();
    expect((await f.w.checked(f.id)).errors).toEqual(one);
  });

  it('两行各有两项：每行一条，次序不变', async () => {
    const f = await badRow('merge-rows');
    const colleague = await f.w.staff(f.w.a);
    const contractId = await f.w.contractOf(colleague);
    const orgId = await f.headedOrg(colleague);
    const second = await f.save({ ...f.role(orgId), ...f.contract(contractId) }, colleague);
    await f.spoil();
    await f.setHead(orgId, f.other);
    await f.terminate(contractId);
    hideBoth(f, f.w.hr.id);
    expect((await f.w.checked(f.id)).errors).toEqual([issue(f.itemId, 1, GENERIC), issue(second, 3, GENERIC)]);
  });

  it('提交、审批人编辑：顶层与列表都只有一条', async () => {
    const f = await badRow('merge-write');
    const single = envelope(issue(f.itemId, 1, GENERIC));
    await f.spoil();
    hideBoth(f, f.w.hr.id);
    expect(await rejected(f, 400, () => f.w.submit(f.id))).toEqual(single);
    await f.setHead(f.headed, f.mover);
    await f.terminate(f.contractId, 'valid');
    await f.w.submitted(f.id);
    await f.spoil();
    hideBoth(f, f.w.hrbp.userId);
    expect(await rejected(f, 400, () => editDepartment(f, f.plain))).toEqual(single);
  });

  it('先合并再截断：150 行各有两项，仍逐行各一条', async () => {
    const f = await world('merge-cap');
    await f.w.seedMany(f.id, f.mover, 150);
    const linkage = JSON.stringify({ ...f.role(), ...f.contract() });
    await f.w.inTenant((tx) =>
      tx.execute(sql`UPDATE org_adjustment_transfer_items t SET linkage=${linkage}::jsonb,
        base_employee_revision=(SELECT revision FROM employment_employees e WHERE e.id=t.employee_id)
        WHERE adjustment_id=${f.id}`),
    );
    await f.setHead(f.headed, f.other);
    await f.terminate();
    hideBoth(f, f.w.hr.id);
    const expected = (await f.w.transferRows(f.id)).map(({ id, seq }) => issue(id, seq, GENERIC));
    expect(expected).toHaveLength(150);
    const result = await f.w.checked(f.id);
    expect(result.errors).toEqual(expected);
    expect(result).not.toHaveProperty('truncated');
  });

  it('合同在范围外：职责转交看得到就单列固定提示，也看不到时只给一条', async () => {
    const f = await world('merge-sources');
    const itemId = await f.save({ ...f.report(), ...f.contract() });
    await f.setManager(f.subordinate, f.other);
    await f.terminate();
    f.w.access.contractByUser = new Map([[f.w.hr.id, only(f.w.b)]]);
    const both = [issue(itemId, 1, GENERIC), issue(itemId, 1, DUTY_INVALID)];
    expect((await f.w.checked(f.id)).errors).toEqual(both);
    onlySees(f, f.mover);
    expect((await f.w.checked(f.id)).errors).toEqual(both);
    f.w.access.hiddenByUser.set(f.w.hr.id, new Set([DUTY]));
    expect((await f.w.checked(f.id)).errors).toEqual([issue(itemId, 1, GENERIC)]);
  });
});

/** 甲组织的职位配到去乙组织的行上：DEC-1576 那类原有提示。 */
async function mismatched({ w }: F804, itemId: string) {
  const create = async (kind: 'posts' | 'positions', input: Record<string, unknown>) => {
    const body = { name: `ZZ_甲组织职位${uniqueSuffix()}`, startDate: '2020-01-01', ...input };
    const res = await w.call('POST', `/api/tenant/job/${kind}`, { ifMatch: 0, body });
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };
  const positionId = await create('positions', { postId: await create('posts', {}), orgId: w.a });
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE org_adjustment_transfer_items SET position_id=${positionId}::uuid WHERE id=${itemId}::uuid`),
  );
}

it('AC-OA-F804 看不到的职位不匹配仍单独列一条，不并进联动的通用提示', async () => {
  const f = await badRow('merge-position');
  await mismatched(f, f.itemId);
  f.w.access.hiddenFields = new Set([POSITION]);
  expect((await f.w.checked(f.id)).errors).toEqual([issue(f.itemId, 1, GENERIC)]);
  await f.spoil();
  f.w.access.hiddenFields = new Set([POSITION, DUTY]);
  const mixed = [issue(f.itemId, 1, GENERIC), issue(f.itemId, 1, NOT_VALID), issue(f.itemId, 1, GENERIC)];
  expect((await f.w.checked(f.id)).errors).toEqual(mixed);
  f.w.access.hiddenFields = new Set([POSITION, DUTY, CONTRACT]);
  expect((await f.w.checked(f.id)).errors).toEqual([issue(f.itemId, 1, GENERIC), issue(f.itemId, 1, GENERIC)]);
});

describe('AC-OA-F804 合同已删除：只有提交、重提按行列出', () => {
  it('又收回「变更」按钮：整单刷新仍是原有的 404，不是 403', async () => {
    const f = await world('deleted-button-rebase');
    await f.save(f.contract());
    await f.setDeleted(true);
    f.w.access.deniedButtons.add('change');
    const ifMatch = await f.w.revisionOf(f.id);
    const error = await rejected(f, 404, () => f.w.call('POST', `${BASE}/${f.id}/rebase`, { ifMatch, body: {} }));
    expect(error).toEqual({ code: 'NOT_FOUND', message: '合同不存在' });
  });

  it('按钮还在，重提后同键重放仍是原有的 404', async () => {
    const f = await world('deleted-replay-resubmit');
    await f.save(f.contract());
    await ENTRIES[1]!.prepare(f);
    const { id, revision } = await f.w.instance(f.id);
    const options = { ifMatch: revision, body: {}, idempotencyKey: randomUUID() };
    const resubmit = () => f.w.call('POST', `/api/tenant/approval/instances/${id}/resubmit`, options);
    const first = await resubmit();
    expect(first.status, await first.clone().text()).toBe(200);
    await f.setDeleted(true);
    const error = await rejected(f, 404, resubmit);
    expect(error).toEqual({ code: 'NOT_FOUND', message: '合同不存在' });
  });
});
