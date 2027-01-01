/**
 * F-807 出口 B / C（DEC-1642①④）：撤销离职、撤销退休、删除离职与离职改期的下游清单里的职责转交目标。
 * 两类读者都不给失败码与具体原因；看不到任职记录 dutyTransfer 字段的人只留结果标记。库里始终存具体原因。
 * 回执裁剪在租户事务内另开连接判对象查看权（exit-downstream.ts 的 allowed），真实权限内核在 PGlite 单连接上会互等，
 * 所以整组只在设了 TEST_DATABASE_URL 时运行，不拿权限替身代替。
 */
import './support/exit-gate-enforced.js';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { dutyExitWorld, type ExitKind, TODAY } from './AC-DT-exit-support.js';
import {
  body,
  EMPLOYMENT,
  expectNoSpecificReason,
  type Reader,
  realPermission,
  realReader,
} from './AC-DT-F807-support.js';

const database = useTestDb();
type Target = { type: string; id: string; detail?: Record<string, unknown> };
type Downstream = { items: { kind: string; targets: Target[]; hiddenCount: number }[] };

/** 接收人在生效前离职：下属、组织负责人两条转交都失败，单据照常生效。 */
async function failedExit(kind: ExitKind, label: string) {
  const x = await dutyExitWorld(database().db, label);
  const subordinate = await x.subordinateOf(x.employee.id, '合成下属');
  const receiver = await x.peer('合成接收人');
  const org = await x.headedOrg('合成负责部门');
  const dutyTransfer = x.plan({
    subordinates: [{ employeeId: subordinate.id, receiverId: receiver.id }],
    orgRoles: [{ orgId: org.id, receiverId: receiver.id }],
  });
  const exit = await x.createdDirect(kind, '2026-10-05', { dutyTransfer });
  await x.effectiveExit(receiver.id, '2026-10-01');
  expect(await x.activate(exit.id, TODAY)).toMatchObject({ outcome: 'effective' });
  const permission = await realPermission(
    database().db,
    x.session.tenant,
    x.session.user,
    () => new Date(`${TODAY}T02:00:00Z`),
  );
  const stored = () =>
    x.sqlRows<{ rule: string; message: string }>(sql`SELECT failure_rule AS rule, failure_message AS message
      FROM transfer_linkage_items WHERE tenant_id=${x.tenantId} AND business_id=${exit.id}::uuid`);
  const revision = async () => (await x.business(exit.id)).revision;
  return { x, exit, subordinate, receiver, org, permission, stored, revision };
}
type Failed = Awaited<ReturnType<typeof failedExit>>;

/** 库里的具体原因不随响应裁剪改变：联动子项与离职下游台账各存一份。 */
async function expectStored({ x, exit, stored }: Failed) {
  const reason = { rule: 'TRANSFER_PERSON_NOT_ELIGIBLE', message: '接收人不是在职员工' };
  expect(await stored()).toEqual([reason, reason]);
  const effects = (await x.effects(exit.id)).filter((row) => row.kind === 'duty_failed');
  expect(effects.map((row) => (row.detail as Record<string, unknown>).failureRule)).toEqual([reason.rule, reason.rule]);
}

const CASES = [
  { name: '撤销离职', kind: 'leave', action: 'cancel' },
  { name: '删除离职单据', kind: 'leave', action: 'delete' },
  { name: '离职改期', kind: 'leave', action: 'reschedule' },
  { name: '撤销退休', kind: 'retirement', action: 'cancel' },
] as const;

async function send(f: Failed, read: Reader, { kind, action }: (typeof CASES)[number], key: string) {
  const common = { idempotencyKey: key };
  const path = `${EMPLOYMENT}/${kind === 'leave' ? 'exits' : 'retirements'}/${f.exit.id}`;
  const ifMatch = await f.revision();
  const once = () => {
    if (action === 'delete')
      return read('DELETE', `${EMPLOYMENT}/businesses/${f.exit.id}`, {
        ...common,
        ifMatch,
        body: { reason: '合成录入有误' },
      });
    if (action === 'reschedule')
      return read('PATCH', path, { ...common, ifMatch, body: { lastWorkDate: '2026-10-20' } });
    return read('POST', `${path}/cancel`, {
      ...common,
      ifMatch,
      body: kind === 'leave' ? { reason: '合成录入有误' } : { confirmed: true },
    });
  };
  const first = await body<{ downstream?: Downstream; downstreamHints?: Downstream }>(await once());
  const replay = await body<unknown>(await once());
  return { first, replay };
}

describe.runIf(Boolean(process.env.TEST_DATABASE_URL)).each(CASES)(
  'F-807（DEC-1642）$name：下游清单的职责转交目标',
  (testCase) => {
    it.each([
      { reader: '看得到转交内容', deny: [] as string[] },
      { reader: '看不到转交内容', deny: ['dutyTransfer'] },
    ])('$reader：首次与同键重放都没有失败码和具体原因，库里仍是具体原因', async ({ deny }) => {
      const label = `f807-${testCase.kind}-${testCase.action}-${deny.length}`;
      const f = await failedExit(testCase.kind, label);
      const read = await realReader(f.permission, label, { deny });
      const { first, replay } = await send(f, read, testCase, label);

      const list = first.value.downstream ?? first.value.downstreamHints;
      const duty = list?.items.find((item) => item.kind === 'duty_transfer');
      expect(duty, first.text).toMatchObject({ hiddenCount: 0 });
      const details = duty!.targets.map((target) => target.detail);
      const receiverId = f.receiver.id;
      const effectiveDate = '2026-10-06';
      const full = [
        { effect: 'duty_failed', itemType: 'duty_subordinate', subordinateId: f.subordinate.id },
        { effect: 'duty_failed', itemType: 'duty_org_role', orgId: f.org.id, orgRole: 'person_in_charge' },
      ].map((detail) => expect.objectContaining({ ...detail, receiverId, effectiveDate }));
      expect(details).toHaveLength(2);
      expect(details).toEqual(
        expect.arrayContaining(deny.length ? [{ effect: 'duty_failed' }, { effect: 'duty_failed' }] : full),
      );
      for (const { text } of [first, replay]) {
        expectNoSpecificReason(text);
        expect(text).not.toMatch(/failureCode|failureRule/);
        if (!deny.length) continue;
        for (const hidden of [f.subordinate.id, receiverId, f.org.id, 'person_in_charge', 'duty_org_role'])
          expect(text).not.toContain(hidden);
      }
      expect(replay.text).toBe(first.text);
      await expectStored(f);
    });
  },
);
