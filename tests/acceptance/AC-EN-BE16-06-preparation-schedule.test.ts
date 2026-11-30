/**
 * BE-16 16a-3b2 第 2 轮 P2-1：到期重试不被当日扫描标记挡住，配置变更后受影响阶段当日可重新入选（生产轮询回归）。
 * 失败与扫描都靠阶段行上的持久化调度状态；全程只经真实配置接口与生产定时器，不碰内部函数。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { runPreparationSlot } from '../../apps/api/src/modules/onboarding/preparation-remind.js';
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

// 本用例的时钟序列按调用次序消费，须排在文件首位：此时库里只有它自己的租户
it('AC-EN-02 P2-4 上海租户跨午夜：入职日当天最后一秒取到的业务日，不能用来给次日的候选排催办', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R6_MIDNIGHT');
  expect(w.session.tenant.timezone).toBe('Asia/Shanghai');
  const a = await w.member(ZZ + 'MA');
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.pending(ZZ + 'MIDNIGHT', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
  // 同一轮里时钟走过当地 10-08 23:59:59 → 10-09 00:00:01：租户循环开头取业务日，之后每次取时间都已是次日
  const ticks = [new Date('2026-10-08T15:59:59Z')];
  const clock = () => ticks.shift() ?? new Date('2026-10-08T16:00:01Z');
  await runPreparationSlot(w.db, clock, (error) => expect(error).toBeUndefined());
  const urged = (await w.notices()).filter((row) => row.recipientUserId === a.id && row.kind === 'urge');
  expect(urged.map((row) => (row.payload as { key: string }).key)).toEqual([]);
  expect((await w.tasks()).map((row) => row.nextRemindOn)).toEqual([null]);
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

// 第 3 轮 P2-1：再选看配置版本是否变了，不比时间戳（同一毫秒、先取时间后提交都不能漏）
it('AC-EN-02 P2-1 同一毫秒保存：扫描后同刻保存立即规则，下一轮即生成待办', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R6_SAMEMS');
  const a = await w.member(ZZ + 'SA');
  await w.pending(ZZ + 'SAMEMS', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00.000Z');
  await w.poll();
  expect(await w.tasks()).toEqual([]);
  await w.configure([{ kind: 'member', id: a.id }]);
  await w.poll();
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
});

it('AC-EN-02 P2-1 配置请求先取时间、扫描之后才提交（迟交）：下一轮即生成待办', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R6_LATE');
  const a = await w.member(ZZ + 'LA');
  await w.pending(ZZ + 'LATE', '2026-10-08');
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  expect(await w.tasks()).toEqual([]);
  // 请求在 11:59:59 取时间，扫描事务在 12:00 已经走完，请求随后才提交：落库的 updated_at 早于扫描时刻
  w.clock.now = new Date('2026-10-05T11:59:59Z');
  await w.configure([{ kind: 'member', id: a.id }]);
  w.clock.now = new Date('2026-10-05T12:01:00Z');
  await w.poll();
  expect((await w.tasks()).map((row) => row.status)).toEqual(['open']);
});

it('AC-EN-02 P2-1 无变更的阶段同一业务日只扫描一次', async () => {
  const w = await prepWorld(testDb().db, 'ZZ_BE16_R6_ONCE');
  await w.pending(ZZ + 'ONCE', '2026-10-08');
  const checkedAt = () =>
    withTenant(w.db, w.tenant, async (tx) => {
      const [row] = rowsOf<{ at: string }>(
        await tx.execute(
          sql`SELECT prep_checked_at::text AS at FROM onboarding_entry_cases WHERE tenant_id=${w.tenant}`,
        ),
      );
      return row!.at;
    });
  w.clock.now = new Date('2026-10-05T12:00:00Z');
  await w.poll();
  const first = await checkedAt();
  w.clock.now = new Date('2026-10-05T14:00:00Z');
  await w.poll();
  expect(await checkedAt()).toBe(first);
});
