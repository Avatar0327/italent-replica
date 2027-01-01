/**
 * F-807 职责转交记录（DEC-1641）：菜单、离职 / 退休联动子项、落地清空三种写入来源的失败原因同一口径遮。
 * 两个内容字段（dutyType、dutyDetails）都看得到给统一文案，缺任一给通用提示；EXECUTION_ERROR 保留原文案。
 */
import './support/exit-gate-enforced.js';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { dutyExitWorld, type ExitKind, TODAY } from './AC-DT-exit-support.js';
import { subordinateItem } from './AC-DT-menu-support.js';
import {
  body,
  DUTY_FAILURE,
  DUTY_REASONS,
  DUTY_RECORDS,
  expectNoSpecificReason,
  GENERAL_FAILURE,
  realPermission,
  realReader,
} from './AC-DT-F807-support.js';

const database = useTestDb();
const LATER = '2026-10-20';
const NOT_ELIGIBLE = { rule: 'TRANSFER_PERSON_NOT_ELIGIBLE', message: DUTY_REASONS.TRANSFER_PERSON_NOT_ELIGIBLE };
const EXECUTION_ERROR = { code: 'EXECUTION_ERROR', message: '多次执行出错，已停止重试', rule: null };
const READERS = [
  { name: '两个内容字段都看得到', deny: [] as string[], failure: DUTY_FAILURE },
  { name: '看不到职责类型', deny: ['dutyType'], failure: GENERAL_FAILURE },
  { name: '看不到职责描述', deny: ['dutyDetails'], failure: GENERAL_FAILURE },
  { name: '两个都看不到', deny: ['dutyType', 'dutyDetails'], failure: GENERAL_FAILURE },
];
type Row = { id: string; source: number; status: number; failure: unknown };
type World = Awaited<ReturnType<typeof dutyExitWorld>>;

async function expectMasked(x: World, label: string, now: string, sources: readonly number[]) {
  const permission = await realPermission(database().db, x.session.tenant, x.session.user, () => new Date(now));
  for (const [index, { name, deny, failure }] of READERS.entries()) {
    const read = await realReader(permission, `${label}-${index}`, { deny });
    const { text, value } = await body<{ items: Row[] }>(await read('GET', DUTY_RECORDS));
    expectNoSpecificReason(text);
    const failed = value.items.filter((row) => row.status === 0);
    expect(
      failed.map((row) => [row.source, row.failure]),
      name,
    ).toEqual(sources.map((source) => [source, failure]));
  }
  return permission;
}
const menuRows = (x: World) =>
  x.sqlRows<{ rule: string; message: string }>(sql`SELECT failure_rule AS rule, failure_message AS message
    FROM duty_transfer_records WHERE tenant_id=${x.tenantId} AND status=0`);

describe('F-807（DEC-1641）转交记录列表', () => {
  it('来源为菜单：到期失败按读者遮，库里仍是具体原因；EXECUTION_ERROR 原样显示', async () => {
    const x = await dutyExitWorld(database().db, 'f807-menu');
    const subordinate = await x.subordinateOf(x.employee.id, '合成下属');
    const receiver = await x.peer('合成接收人');
    const scheduled = await x.submitted(x.employee.id, {
      timing: 'scheduled',
      transferDate: LATER,
      items: [subordinateItem(subordinate.id, receiver.id)],
    });
    // 菜单转交响应与列表走同一处裁剪；刚提交的记录还没有执行，失败原因为空。
    expect(scheduled.records.map((row) => row.failure)).toEqual([null]);
    x.setNow('2026-10-17T02:00:00Z');
    await x.effectiveExit(receiver.id, '2026-10-15');
    await x.runScheduler(`${LATER}T02:00:00Z`);
    const permission = await expectMasked(x, 'f807-menu', `${LATER}T03:00:00Z`, [1]);
    expect(await menuRows(x)).toEqual([NOT_ELIGIBLE]);

    // “下属不存在”只带通用码（DEC-1647）：真实执行走不到，按落库形态写入，只验读取投影。
    await x.sqlRows(sql`UPDATE duty_transfer_records SET failure_code='NOT_FOUND', failure_message='下属不存在',
      failure_rule=NULL WHERE tenant_id=${x.tenantId} AND status=0`);
    for (const { deny, failure } of READERS) {
      const read = await realReader(permission, `f807-menu-missing-${deny.join('-')}`, { deny });
      const { text, value } = await body<{ items: Row[] }>(await read('GET', DUTY_RECORDS));
      expect(text).not.toContain('下属不存在');
      expect(value.items.filter((row) => row.status === 0).map((row) => row.failure)).toEqual([failure]);
    }

    // 连续执行出错的落库形态（AC-DT-menu-due-faults 有真实触发用例），这里只验两类读者看到的都是原码原文。
    await x.sqlRows(sql`UPDATE duty_transfer_records SET failure_code=${EXECUTION_ERROR.code},
      failure_message=${EXECUTION_ERROR.message}, failure_rule=NULL WHERE tenant_id=${x.tenantId} AND status=0`);
    for (const deny of [[], ['dutyType', 'dutyDetails']]) {
      const read = await realReader(permission, `f807-menu-error-${deny.length}`, { deny });
      const { value } = await body<{ items: Row[] }>(await read('GET', DUTY_RECORDS));
      expect(value.items.filter((row) => row.status === 0).map((row) => row.failure)).toEqual([EXECUTION_ERROR]);
    }
  });

  it.each([
    { kind: 'leave', source: 2 },
    { kind: 'retirement', source: 4 },
  ] as const satisfies readonly { kind: ExitKind; source: number }[])(
    '来源为 $kind：联动子项失败与落地清空失败同一口径，库里仍是具体原因',
    async ({ kind, source }) => {
      const label = `f807-rec-${kind}`;
      const x = await dutyExitWorld(database().db, label);
      const subordinate = await x.subordinateOf(x.employee.id, '合成下属');
      const receiver = await x.peer('合成接收人');
      const dutyTransfer = x.plan({ subordinates: [{ employeeId: subordinate.id, receiverId: receiver.id }] });
      const exit = await x.createdDirect(kind, '2026-10-05', { dutyTransfer });
      await x.effectiveExit(receiver.id, '2026-10-01');
      // 保存之后才新担任的负责人不在转交计划里，落地时被清空，写一条没有接收人的转交记录（exit-duty-clear.ts）。
      const org = await x.headedOrg('合成新负责部门');
      expect(await x.activate(exit.id, TODAY)).toMatchObject({ outcome: 'effective' });
      const [cleared] = await x.sqlRows<{ id: string; receiver: string | null }>(sql`SELECT id,
        receiver_id AS receiver FROM duty_transfer_records WHERE tenant_id=${x.tenantId}
        AND org_id=${org.id}::uuid AND source=${source}`);
      expect(cleared).toMatchObject({ receiver: null });
      // 清空失败时把具体原因写进这一行；自然失败难以稳定造出，按它的落库形态补上原因（可信夹具）。
      await x.sqlRows(sql`UPDATE duty_transfer_records SET failure_code='VALIDATION_FAILED',
        failure_message=${NOT_ELIGIBLE.message}, failure_rule=${NOT_ELIGIBLE.rule}
        WHERE tenant_id=${x.tenantId} AND id=${cleared!.id}::uuid`);

      await expectMasked(x, label, `${TODAY}T03:00:00Z`, [source, source]);
      expect(await menuRows(x)).toEqual([NOT_ELIGIBLE]);
      expect(await x.items(exit.id)).toEqual([expect.objectContaining({ status: 'failed', rule: NOT_ELIGIBLE.rule })]);
    },
  );
});
