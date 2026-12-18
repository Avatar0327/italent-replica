/**
 * AC-TRF-73 补充（F-036 S4′ 第 2 轮 P2-1）：重放链路上落成的覆盖行同样要过目标级写权校验。
 * O2 改复制 L 后，命令（乙→丙、丙→原地点）重放回库中值：最终值与库中相同，但覆盖行必须如实落成，
 * 所以工作地属于“实际写入的字段”；审批人没有工作地写权时整体拒绝，不能只因最终值没变就绕过校验。
 */
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { operatorScene, ruleFailure } from './AC-TRF-73-support.js';

const database = useTestDb();

it('AC-TRF-73 重放链路回到库中值：审批人无工作地写权时拒绝落地，三处零写入', async () => {
  const x = await operatorScene(database().db, 'f036-chain-denied', true, true);
  x.restrict([x.from, x.to], { writePlace: false });
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  expect(await x.business()).toMatchObject({
    status: 'approved',
    record: null,
    activation: { status: 'failed', failureCount: 1, failureReason: 'RULE_REJECTED' },
  });
  expect(await x.state()).toEqual(x.before);
  expect(await x.audits()).toEqual([]);
  expect(await x.failures()).toEqual([ruleFailure('REBUILD_FIELD_WRITE_DENIED')]);
});

it('AC-TRF-73 对照：范围与写权都覆盖时重建成功，O2 的工作地来源落成最后一条命令', async () => {
  const x = await operatorScene(database().db, 'f036-chain-permitted', true, true);
  x.restrict([x.from, x.to]);
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  await x.expectRebuilt();
  expect(await x.failures()).toEqual([]);
});
