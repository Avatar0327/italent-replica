/**
 * BE-16 16a-3b2 第 2 轮 P2-1：到期重试不被当日扫描标记挡住，配置变更后受影响阶段当日可重新入选（生产轮询回归）。
 * 失败与扫描都靠阶段行上的持久化调度状态；全程只经真实配置接口与生产定时器，不碰内部函数。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/read-model.js';
import { prepWorld, type PrepWorld } from './AC-EN-BE16-06-support.js';

const testDb = useTestDb();
const ZZ = 'ZZ_BE16_R6_';

const failuresOf = (w: PrepWorld) =>
  withTenant(w.db, w.tenant, async (tx) => {
    const [row] = rowsOf<{ failures: number }>(
      await tx.execute(sql`SELECT prep_failures AS failures FROM onboarding_entry_cases WHERE tenant_id = ${w.tenant}`),
    );
    return row!.failures;
  });

it('AC-EN-02 P2-1 缺办理人发起失败后配好办理人：退避到期的下一轮即生成待办，不被当日扫描标记挡住', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R6_RETRY');
  const a = await w.member(ZZ + 'RA');
  const { rule } = await w.configure([{ kind: 'direct_manager' }]);
  await w.pending(ZZ + 'RETRY', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  expect(await failuresOf(w)).toBe(1);
  expect(await w.tasks()).toEqual([]);
  const fixed = await w.admin('PATCH', `/preparation-rules/${rule.id}`, {
    ifMatch: rule.revision,
    body: { assignees: [{ kind: 'member', id: a.id }] },
  });
  expect(fixed.status, await fixed.clone().text()).toBe(200);
  w.clock.now = new Date('2026-10-05T12:05:00Z');
  await w.poll();
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  expect(await failuresOf(w)).toBe(0);
});

it('AC-EN-02 P2-1 当日已扫描且无匹配规则后新建立即规则：下一轮即生成待办', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R6_FRESH');
  const a = await w.member(ZZ + 'FA');
  await w.pending(ZZ + 'FRESH', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  expect(await w.tasks()).toEqual([]);
  w.clock.now = new Date('2026-10-05T13:00:00Z');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.poll();
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
});
