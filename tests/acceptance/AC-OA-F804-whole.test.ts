/** F-804 整单校验（DEC-1630、DEC-1631）：路由 7、提交、重提、审批编辑、同意共用一份内容检查，逐行列出；看不到的只给通用提示。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import {
  CONTRACT,
  DEPARTMENT,
  DUTY,
  E,
  GENERIC,
  IN_FLIGHT,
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
import { BASE, only, onlyPeople } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const db = useTestDb();
const world = (label: string) => setup(db().db, `f804w-${label}`);
/** 单上另有一条不带联动的调动行：审批人改的是它，出问题的行没人动。 */
const plainRow = async (f: F804) => f.save({}, await f.w.staff(f.w.a));
const editDepartment = (f: F804, itemId: string) =>
  f.w.act(f.id, f.w.hrbp, 'edit', { fields: { [DEPARTMENT]: [{ itemId, value: f.headed }] } });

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
    send: (f: F804, itemId: string) => editDepartment(f, itemId),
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
      errors: [issue(f.first, 1, NOT_HELD), issue(f.second, 2, NOT_VALID)],
    });
  });

  it.each(ENTRIES)('$name：400 逐行列全，单据零写入', async ({ name, prepare, send }) => {
    const f = await twoRows(`entry-${name}`);
    await prepare(f);
    await f.spoil();
    const error = await rejected(f, 400, () => send(f, f.plain));
    expect(error).toEqual(envelope(issue(f.first, 1, NOT_HELD), issue(f.second, 2, NOT_VALID)));
  });

  it('下属改向别人汇报、员工新出现同类型在途合同，也按行列出', async () => {
    const f = await world('others');
    const itemId = await f.save({ ...f.report(), ...f.contract() });
    await f.setManager(f.subordinate, f.other);
    await inFlight(f);
    expect((await f.w.checked(f.id)).errors).toEqual([issue(itemId, 1, IN_FLIGHT), issue(itemId, 1, NOT_REPORTING)]);
  });

  it('合同已删除：路由 7 归到该行、只给通用提示，另一行照常检查', async () => {
    const f = await world('deleted');
    const itemId = await f.save(f.contract());
    const colleague = await f.w.staff(f.w.a);
    const org = await f.headedOrg(colleague);
    const next = await f.save(f.role(org), colleague);
    await f.setHead(org, f.other);
    await f.setDeleted(true);
    expect((await f.w.checked(f.id)).errors).toEqual([issue(itemId, 1, GENERIC), issue(next, 2, NOT_HELD)]);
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
    items: (id: string) => [issue(id, 1, GENERIC), issue(id, 1, NOT_HELD)],
    secret: NOT_VALID,
  },
  {
    name: '目标合同在合同范围外',
    hide: (f: F804, user: string) => {
      f.w.access.contractByUser = new Map([[user, only(f.w.b)]]);
    },
    items: (id: string) => [issue(id, 1, GENERIC), issue(id, 1, NOT_HELD)],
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
  it('路由 7 只给通用提示，有权的人看得到具体原因', async () => {
    const f = await badRow(`tier-check-${name}`);
    await f.spoil();
    expect((await f.w.checked(f.id)).errors).toEqual([issue(f.itemId, 1, NOT_VALID), issue(f.itemId, 1, NOT_HELD)]);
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
    items: (id: string) => [issue(id, 1, NOT_VALID), issue(id, 1, NOT_HELD)],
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
