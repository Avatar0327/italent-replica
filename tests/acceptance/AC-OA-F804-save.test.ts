/** F-804 单行保存（DEC-1630、DEC-1631）：职责转交、变更合同有变化才判内容，没改不重判，重放不重判。 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import {
  BETWEEN,
  CONTRACT,
  DUTY,
  DUTY_INVALID,
  E,
  GENERIC,
  HIDDEN,
  IN_FLIGHT,
  NOT_ELIGIBLE,
  NOT_HELD,
  NOT_REPORTING,
  NOT_VALID,
  inFlight,
  issue,
  rejected,
  setup,
  type F804,
  type Problem,
} from './AC-OA-F804-support.js';
import { BASE } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const db = useTestDb();
const world = (label: string) => setup(db().db, `f804-${label}`);

const CASES: { name: string; status: number; problem: Problem; make: (f: F804) => Promise<object> }[] = [
  {
    name: '调动人不是该组织负责人',
    status: 400,
    problem: NOT_HELD,
    make: async (f) => f.role(await f.headedOrg(f.other)),
  },
  { name: '接收人是下属本人', status: 400, problem: NOT_ELIGIBLE, make: async (f) => f.report(f.subordinate) },
  { name: '接收人是调动人本人', status: 400, problem: NOT_ELIGIBLE, make: async (f) => f.role(f.headed, f.mover) },
  {
    name: '下属不向调动人汇报',
    status: 400,
    problem: NOT_REPORTING,
    make: async (f) => f.report(f.receiver, await f.reporting(f.other)),
  },
  {
    name: '目标合同已终止',
    status: 409,
    problem: NOT_VALID,
    make: async (f) => {
      await f.terminate();
      return f.contract();
    },
  },
  {
    name: '员工有同类型在途合同',
    status: 409,
    problem: IN_FLIGHT,
    make: async (f) => {
      await inFlight(f);
      return f.contract();
    },
  },
];
const codeOf = (status: number) => (status === 409 ? 'CONFLICT' : 'VALIDATION_FAILED');

describe.each(CASES)('AC-OA-F804 单行保存：$name', ({ name, status, problem, make }) => {
  const expected = { code: codeOf(status), message: problem.message, details: { reason: problem.reason } };

  it('新建被拒，单据零写入', async () => {
    const f = await world(`new-${name}`);
    const linkage = await make(f);
    expect(await rejected(f, status, () => f.w.addTransfer(f.id, f.body(linkage)))).toEqual(expected);
  });

  it('改已有行时被拒，原行不变', async () => {
    const f = await world(`patch-${name}`);
    const itemId = await f.save({});
    const linkage = await make(f);
    expect(await rejected(f, status, () => f.w.patchTransfer(f.id, itemId, { linkage }))).toEqual(expected);
  });
});

it('AC-OA-F804 合同不存在：保存仍是原有 404', async () => {
  const f = await world('missing');
  const error = await rejected(f, 404, () => f.w.addTransfer(f.id, f.body(f.contract(randomUUID()))));
  expect(error).toMatchObject({ code: 'NOT_FOUND', message: '合同不存在' });
});

describe('AC-OA-F804 没改不重判', () => {
  type Stored = { linkage: Record<string, unknown> };
  const stored = async (f: F804) => (await f.w.transferRows(f.id))[0] as unknown as Stored;

  it('保存后负责人换人、合同终止：改其他字段、原样重发联动都能保存，校验列出两项，提交 400 零写入', async () => {
    const f = await world('unchanged');
    const linkage = { ...f.role(), ...f.contract() };
    const itemId = await f.save(linkage);
    await f.setHead(f.headed, f.other);
    await f.terminate();

    for (const body of [{ directManagerId: f.other }, { linkage }]) {
      const res = await f.w.patchTransfer(f.id, itemId, body);
      expect(res.status, await res.clone().text()).toBe(200);
    }

    const items = [issue(itemId, 1, NOT_VALID), issue(itemId, 1, DUTY_INVALID)];
    expect((await f.w.checked(f.id)).errors).toEqual(items);
    const error = await rejected(f, 400, () => f.w.submit(f.id));
    expect(error).toEqual({
      code: 'VALIDATION_FAILED',
      message: NOT_VALID.message,
      details: { reason: NOT_VALID.reason, items },
    });
  });

  it('只改职责转交不重判合同；改成不合规的，报职责转交的原因', async () => {
    const f = await world('duty-only');
    const itemId = await f.save({ ...f.role(), ...f.contract() });
    await f.terminate();
    const bad = { ...f.report(f.subordinate), ...f.contract() };
    const error = await rejected(f, 400, () => f.w.patchTransfer(f.id, itemId, { linkage: bad }));
    expect(error).toMatchObject({ details: { reason: NOT_ELIGIBLE.reason } });
    const good = await f.w.patchTransfer(f.id, itemId, { linkage: { ...f.report(), ...f.contract() } });
    expect(good.status, await good.clone().text()).toBe(200);
  });

  it('只改合同不重判职责转交；改成不合规的，报合同的原因', async () => {
    const f = await world('contract-only');
    const itemId = await f.save({ ...f.role(), ...f.contract() });
    await f.setHead(f.headed, f.other);
    const next = { ...f.role(), ...f.contract(f.contractId, '2030-10-09') };
    const good = await f.w.patchTransfer(f.id, itemId, { linkage: next });
    expect(good.status, await good.clone().text()).toBe(200);
    await f.terminate();
    const bad = { ...f.role(), ...f.contract(f.contractId, '2031-10-09') };
    const error = await rejected(f, 409, () => f.w.patchTransfer(f.id, itemId, { linkage: bad }));
    expect(error).toMatchObject({ details: { reason: NOT_VALID.reason } });
  });

  it('已失效的两项可以清空，清空后不带回旧值', async () => {
    const f = await world('clear');
    const itemId = await f.save({ ...f.role(), ...f.contract() });
    await f.setHead(f.headed, f.other);
    await f.terminate();
    const res = await f.w.patchTransfer(f.id, itemId, { linkage: { dutyTransfer: null, contract: null } });
    expect(res.status, await res.clone().text()).toBe(200);
    const { linkage } = await stored(f);
    expect(linkage?.dutyTransfer ?? null).toBeNull();
    expect(linkage?.contract ?? null).toBeNull();
    expect(await f.w.checked(f.id)).toMatchObject({ valid: true });
  });
});

it.each(['新建', '修改'])('AC-OA-F804 %s成功后数据变成不合规，同键重放仍返回首次结果', async (action) => {
  const f = await world(`replay-${action}`);
  const linkage = { ...f.role(), ...f.contract() };
  const itemId = action === '修改' ? await f.save({}) : undefined;
  const options = { ifMatch: await f.w.revisionOf(f.id), idempotencyKey: randomUUID() };
  const send = () =>
    itemId
      ? f.w.call('PATCH', `${BASE}/${f.id}/transfer-items/${itemId}`, { ...options, body: { linkage } })
      : f.w.call('POST', `${BASE}/${f.id}/transfer-items`, { ...options, body: f.body(linkage) });
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(itemId ? 200 : 201);
  await f.setHead(f.headed, f.other);
  await f.terminate();
  const replay = await send();
  expect(replay.status, await replay.clone().text()).toBe(first.status);
  expect(await replay.json()).toEqual(await first.json());
});

describe('AC-OA-F804 判定日：普通行按租户当日', () => {
  it('当日是负责人、生效日前换人：能保存，校验通过', async () => {
    const f = await world('today-ok');
    await f.setHead(f.headed, f.other, BETWEEN);
    await f.save(f.role());
    expect(await f.w.checked(f.id)).toMatchObject({ valid: true });
  });

  it('当日不是负责人、生效日才接任：保存被拒，存量行由校验列出', async () => {
    const f = await world('today-bad');
    const org = await f.headedOrg(f.other);
    await f.setHead(org, f.mover, BETWEEN);
    const error = await rejected(f, 400, () => f.w.addTransfer(f.id, f.body(f.role(org))));
    expect(error).toMatchObject({ details: { reason: NOT_HELD.reason } });
    const itemId = await f.w.seed(f.id, f.mover, { linkageInput: f.role(org) });
    expect((await f.w.checked(f.id)).errors).toEqual([issue(itemId, 1, DUTY_INVALID)]);
  });
});

describe('AC-OA-F804 判定日：同日就地改的行按生效日', () => {
  it('当日不是负责人、生效日接任：能保存，校验通过', async () => {
    const f = await world('same-ok');
    const hired = await f.w.staffHiredOnEffectiveDate(f.w.a);
    const org = await f.headedOrg(f.other);
    f.w.setNow(`${E}T12:00:00Z`);
    await f.setHead(org, hired, E);
    f.w.setNow('2026-10-01T12:00:00Z');
    await f.save(f.role(org), hired);
    expect(await f.w.checked(f.id)).toMatchObject({ valid: true });
  });

  it('生效日也不是负责人：保存被拒，存量行由校验列出', async () => {
    const f = await world('same-bad');
    const hired = await f.w.staffHiredOnEffectiveDate(f.w.a);
    const error = await rejected(f, 400, () => f.w.addTransfer(f.id, f.body(f.role(), hired)));
    expect(error).toMatchObject({ details: { reason: NOT_HELD.reason } });
    const itemId = await f.w.seed(f.id, hired, { linkageInput: f.role() });
    expect((await f.w.checked(f.id)).errors).toEqual([issue(itemId, 1, DUTY_INVALID)]);
  });
});

/** 失败审计两张表都查：命令 ID 命中的行不得出现具体原因。 */
async function auditOf(f: F804, commandId: string) {
  const tenant = await f.w.inTenant(async (tx) =>
    resultRows<{ error_code: string; reason: string }>(
      await tx.execute(sql`SELECT error_code, reason FROM audit_command_failures WHERE command_id=${commandId}`),
    ),
  );
  const platform = resultRows(
    await db().db.execute(sql`SELECT * FROM platform_command_failures WHERE command_id=${commandId}`),
  );
  const result = await f.w.call('GET', `/api/tenant/commands/${commandId}/result`);
  return { tenant, platform, result: await result.text() };
}

describe('AC-OA-F804 看不到该字段的人保存', () => {
  const rows = [
    { field: DUTY, status: 400, problem: NOT_ELIGIBLE, make: (f: F804) => f.report(f.subordinate) },
    { field: CONTRACT, status: 409, problem: NOT_VALID, make: (f: F804) => f.contract() },
  ];
  it.each(rows)('$field 看不到时只给通用提示，看得到时失败审计也只留通用原因码', async (row) => {
    const { field, status, problem, make } = row;
    const f = await world(`hidden-save-${field}`);
    await f.terminate();
    const attempt = async () => {
      const commandId = randomUUID();
      const options = { ifMatch: await f.w.revisionOf(f.id), idempotencyKey: commandId, body: f.body(make(f)) };
      const error = await rejected(f, status, () => f.w.call('POST', `${BASE}/${f.id}/transfer-items`, options));
      return { error, audit: await auditOf(f, commandId) };
    };
    const seen = await attempt();
    f.w.access.hiddenFields = new Set([field]);
    const hidden = await attempt();

    const code = codeOf(status);
    expect(seen.error).toEqual({ code, message: problem.message, details: { reason: problem.reason } });
    expect(hidden.error).toEqual({ code, message: HIDDEN, details: { reason: GENERIC.reason } });
    for (const { audit } of [seen, hidden]) {
      expect(audit.tenant).toEqual([{ error_code: code, reason: GENERIC.reason }]);
      expect(audit.platform).toEqual([]);
      expect(audit.result).not.toContain(problem.reason);
      expect(audit.result).not.toContain(problem.message);
    }
  });
});

describe('AC-OA-F804 看得到合同容器、看不到合同任何字段的人保存', () => {
  /** 只指定目标合同、不带字段：这一行唯一可看的就是合同 id。 */
  const target = (f: F804) => ({ contract: { targetId: f.contractId, fields: {} } });
  const specific = { code: 'CONFLICT', message: NOT_VALID.message, details: { reason: NOT_VALID.reason } };
  const generic = { code: 'CONFLICT', message: HIDDEN, details: { reason: GENERIC.reason } };

  it.each(['新建', '修改'])('%s：看不到时只给通用提示，看得到时照旧给具体原因', async (action) => {
    const f = await world(`blind-${action}`);
    const itemId = action === '修改' ? await f.save({}) : undefined;
    await f.terminate();
    const attempt = async () => {
      const commandId = randomUUID();
      const [method, path] = itemId ? ['PATCH', `transfer-items/${itemId}`] : ['POST', 'transfer-items'];
      const body = itemId ? { linkage: target(f) } : f.body(target(f));
      const options = { ifMatch: await f.w.revisionOf(f.id), idempotencyKey: commandId, body };
      const error = await rejected(f, 409, () => f.w.call(method!, `${BASE}/${f.id}/${path}`, options));
      return { error, audit: await auditOf(f, commandId) };
    };
    const seen = await attempt();
    f.w.access.hiddenFields = new Set(['id']);
    const hidden = await attempt();

    expect(seen.error).toEqual(specific);
    expect(hidden.error).toEqual(generic);
    for (const { audit } of [seen, hidden]) {
      expect(audit.tenant).toEqual([{ error_code: 'CONFLICT', reason: GENERIC.reason }]);
      expect(audit.platform).toEqual([]);
      expect(audit.result).not.toContain(NOT_VALID.reason);
      expect(audit.result).not.toContain(NOT_VALID.message);
    }
  });

  it('同一行还有一个看得到的合同字段：照旧给具体原因，与整单校验一致', async () => {
    const f = await world('blind-partly');
    const itemId = await f.save(f.contract());
    await f.terminate();
    f.w.access.hiddenFields = new Set(['id']);
    const next = f.contract(f.contractId, '2030-10-09');
    expect(await rejected(f, 409, () => f.w.patchTransfer(f.id, itemId, { linkage: next }))).toEqual(specific);
    expect((await f.w.checked(f.id)).errors).toEqual([issue(itemId, 1, NOT_VALID)]);
  });
});
