/**
 * R2-T09a 职责转交菜单：指定日期到期执行的失败路径（第 2 轮返工 P2-3 / P2-4 / P3-6；F-408④，DEC-726）。
 * - 到期前组织已停用：该条记失败、不改角色、不自动重试，同批另一条合法职责仍成功；
 * - 迟到执行：接收人资格按执行当日（租户时区）判断，组织新版本启用日仍取转交日期；
 * - 失败形态：仍为未完成、带失败原因；重跑不重试；菜单覆盖设置后清掉失败原因，到期正常执行。
 * - 组织当日已失效：与组织层级读取器同口径判“未启用”（F-448，第 2 轮交叉审 P3-3）。
 */
import './support/exit-gate-enforced.js';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { tenantApi } from './support/tenant-api.js';
import { headItem, menuWorld, subordinateItem, type MenuWorld } from './AC-DT-menu-support.js';

const database = useTestDb();
const world = (label: string) => menuWorld(database().db, label);
const LATER = '2026-10-20';
/** 列表只给统一文案（F-807，DEC-1641③），具体原因仍存库里（`storedRule`）。 */
const DUTY_FAILURE = {
  code: 'VALIDATION_FAILED',
  message: '职责转交未通过校验，请核对接收人、下属和组织角色',
  rule: null,
};
const storedRule = async (x: MenuWorld, recordId: string) => {
  const [row] = await x.sqlRows<{ rule: string | null }>(sql`SELECT failure_rule AS rule
    FROM duty_transfer_records WHERE tenant_id=${x.session.tenant.id} AND id=${recordId}::uuid`);
  return row?.rule;
};

/** 经组织接口在 effectiveDate 起停用组织（真实 PATCH，不直接改表）。 */
async function disableOrg(x: MenuWorld, orgId: string, effectiveDate: string) {
  const as = { user: x.session.user.id, tenant: x.session.tenant.id };
  const api = tenantApi(database().db, { clock: () => new Date('2026-10-06T02:00:00Z') });
  const current = await api.request('GET', `/api/tenant/org/organizations/${orgId}`, as);
  const { revision } = (await current.json()) as { revision: number };
  const response = await api.request('PATCH', `/api/tenant/org/organizations/${orgId}`, {
    ...as,
    ifMatch: revision,
    body: { effectiveDate, enabled: false },
  });
  expect(response.status, await response.clone().text()).toBe(200);
}

describe('F-408 到期前组织已停用（DEC-726，第 2 轮 P2-3）', () => {
  it('该条记失败、不生成组织新版本、不自动重试；同批下属转交照常成功', async () => {
    const x = await world('due-disabled');
    const org = await x.session.org('合成空组织', { establishedOn: '2026-01-01' });
    await x.setHead(org.id, x.employee.id);
    const subordinate = await x.subordinateOf(x.employee.id, '下属');
    const receiver = await x.peer('接收人');
    await x.submitted(x.employee.id, {
      timing: 'scheduled',
      transferDate: LATER,
      items: [headItem(org.id, receiver.id), subordinateItem(subordinate.id, receiver.id)],
    });
    await disableOrg(x, org.id, '2026-10-10');
    const versions = await x.orgVersions(org.id);

    await x.runScheduler(`${LATER}T02:00:00Z`);
    const rows = (await x.records()).items;
    const head = rows.find((row) => row.dutyType === 1)!;
    expect(head).toMatchObject({ status: 0, transferTime: null });
    expect(head.failure).toEqual(DUTY_FAILURE);
    expect(await storedRule(x, head.id)).toBe('TRANSFER_ORG_DISABLED');
    expect(await x.orgVersions(org.id)).toEqual(versions);
    expect(rows.find((row) => row.dutyType === 2)).toMatchObject({ status: 1, failure: null });
    expect(await x.managerOf(subordinate.id, LATER)).toBe(receiver.id);

    await x.runScheduler(`${LATER}T03:00:00Z`);
    expect((await x.records()).items).toEqual(rows);
    expect(await x.ledger(head.id)).toMatchObject({ attempts: 1, status: 0 });
  });
});

describe('F-448 组织当日是否启用与组织层级读取器同口径（DEC-726，第 2 轮交叉审 P3-3）', () => {
  it('转交日期前组织已失效（失效日期早于转交日期）：该条按“组织已停用”失败，不写组织新版本', async () => {
    const x = await world('due-expired');
    const org = await x.session.org('合成空组织', { establishedOn: '2026-01-01' });
    await x.setHead(org.id, x.employee.id);
    const receiver = await x.peer('接收人');
    await x.submitted(x.employee.id, {
      timing: 'scheduled',
      transferDate: LATER,
      items: [headItem(org.id, receiver.id)],
    });
    // 组织新版本 10-08 起、10-10 失效：10-20 当日已没有有效版本（更早的版本仍是开放式失效日，不能拿来判启用）。
    const as = { user: x.session.user.id, tenant: x.session.tenant.id };
    const api = tenantApi(database().db, { clock: () => new Date('2026-10-06T02:00:00Z') });
    const current = await api.request('GET', `/api/tenant/org/organizations/${org.id}`, as);
    const { revision } = (await current.json()) as { revision: number };
    const expired = await api.request('PATCH', `/api/tenant/org/organizations/${org.id}`, {
      ...as,
      ifMatch: revision,
      body: { effectiveDate: '2026-10-08', stopDate: '2026-10-10' },
    });
    expect(expired.status, await expired.clone().text()).toBe(200);
    const versions = await x.orgVersions(org.id);

    await x.runScheduler(`${LATER}T02:00:00Z`);
    const [head] = (await x.records()).items;
    expect(head).toMatchObject({ status: 0, transferTime: null });
    expect(head!.failure).toEqual(DUTY_FAILURE);
    expect(await storedRule(x, head!.id)).toBe('TRANSFER_ORG_DISABLED');
    expect(await x.orgVersions(org.id)).toEqual(versions);
  });
});

describe('F-408 迟到执行按执行日校验接收人（DT-R6，第 2 轮 P2-4）', () => {
  it('接收人在转交日期之后、执行日之前离职 / 退休：该条失败；同批其他接收人照常成功、启用日仍取转交日期', async () => {
    const x = await world('due-late');
    await x.setHead(x.from.id, x.employee.id);
    const left = await x.subordinateOf(x.employee.id, '下属甲');
    const retired = await x.subordinateOf(x.employee.id, '下属乙');
    const leaver = await x.peer('离职接收人');
    const retiree = await x.peer('退休接收人');
    const steady = await x.peer('在职接收人');
    await x.submitted(x.employee.id, {
      timing: 'scheduled',
      transferDate: LATER,
      items: [
        subordinateItem(left.id, leaver.id),
        subordinateItem(retired.id, retiree.id),
        headItem(x.from.id, steady.id),
      ],
    });

    // 调度延迟到 10-22：两名接收人最后工作日 = 转交日期，10-21 起不在职。
    x.setNow('2026-10-22T02:00:00Z');
    await x.effectiveExit(leaver.id, LATER);
    await x.effectiveRetire(retiree.id, LATER);
    await x.runScheduler('2026-10-22T02:00:00Z');

    const rows = (await x.records()).items;
    const failed = rows.filter((row) => row.dutyType === 2);
    expect(failed.map((row) => [row.status, row.failure])).toEqual([
      [0, DUTY_FAILURE],
      [0, DUTY_FAILURE],
    ]);
    for (const row of failed) expect(await storedRule(x, row.id)).toBe('TRANSFER_PERSON_NOT_ELIGIBLE');
    expect(await x.managerOf(left.id, '2026-10-22')).toBe(x.employee.id);
    expect(await x.managerOf(retired.id, '2026-10-22')).toBe(x.employee.id);

    expect(rows.find((row) => row.dutyType === 1)).toMatchObject({ status: 1, failure: null, transferDate: LATER });
    expect((await x.orgVersions(x.from.id)).at(-1)).toEqual({ start: LATER, head: steady.id });
  });
});

describe('F-408 到期失败的形态与恢复（DEC-052，第 2 轮 P3-6）', () => {
  it('失败：未完成、带原因、次数 1；重跑不重试；菜单覆盖后清掉失败，到期正常执行', async () => {
    const x = await world('due-failure');
    const subordinate = await x.subordinateOf(x.employee.id, '下属');
    const receiver = await x.peer('接收人');
    const other = await x.peer('新接收人');
    await x.submitted(x.employee.id, {
      timing: 'scheduled',
      transferDate: LATER,
      items: [subordinateItem(subordinate.id, receiver.id)],
    });
    x.setNow('2026-10-17T02:00:00Z');
    await x.effectiveExit(receiver.id, '2026-10-15');

    await x.runScheduler(`${LATER}T02:00:00Z`);
    const [failed] = (await x.records('tab=pending')).items;
    expect(failed).toMatchObject({ status: 0, transferTime: null, receiverId: receiver.id });
    expect(failed!.failure).toEqual(DUTY_FAILURE);
    expect(await storedRule(x, failed!.id)).toBe('TRANSFER_PERSON_NOT_ELIGIBLE');
    expect(await x.ledger(failed!.id)).toMatchObject({ attempts: 1, failure: 'VALIDATION_FAILED' });
    expect(await x.managerOf(subordinate.id, LATER)).toBe(x.employee.id);

    await x.runScheduler(`${LATER}T05:00:00Z`);
    expect(await x.ledger(failed!.id)).toMatchObject({ attempts: 1 });
    expect((await x.records('tab=pending')).items).toEqual([failed]);

    x.setNow(`${LATER}T06:00:00Z`);
    const pending = (await x.duties(x.employee.id)).items[0]!.pending!;
    expect(pending.recordId).toBe(failed!.id);
    const retry = await x.submitted(x.employee.id, {
      timing: 'scheduled',
      transferDate: '2026-10-25',
      items: [subordinateItem(subordinate.id, other.id, pending.revision)],
    });
    expect(retry.records[0]).toMatchObject({ id: failed!.id, status: 0, failure: null, receiverId: other.id });

    await x.runScheduler('2026-10-25T02:00:00Z');
    expect((await x.records('tab=completed')).items.map((row) => [row.id, row.receiverId])).toEqual([
      [failed!.id, other.id],
    ]);
    expect(await x.managerOf(subordinate.id, '2026-10-25')).toBe(other.id);
  });
});
