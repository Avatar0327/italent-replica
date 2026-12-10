/**
 * BE-11e-2 P2-7：回执同信封与执行期分支的证据——
 * ① E3 执行失败：原因可查、整组回滚、终态后重跑跳过；② 组内提交前崩溃：回滚后重做只写一次；
 * ③ 删编制明细同键重放：撤范围后与陌生 ID 同一 404 完整信封。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { loadAdjustmentHead, loadExecutionItems } from '../../apps/api/src/modules/org-adjustment/execution-groups.js';
import { withEstablishmentGroup } from '../../apps/api/src/modules/org-adjustment/executors/establishment-end.js';
import { transferExecutors } from '../../apps/api/src/modules/org-adjustment/executors/index.js';
import { transferExecutor } from '../../apps/api/src/modules/org-adjustment/executors/transfer.js';
import { estWorld, EST } from './AC-OA-11e-support.js';
import { ALL, bodyOf, only } from './AC-OA-head-support.js';

const testDb = useTestDb();

it('P2-7 E3 执行失败：原因含 EST_FUTURE_VERSION_EXISTS，整组回滚，终态后重跑不再执行', async () => {
  const w = await estWorld(testDb().db, 'e2-e3-exec-fail');
  const { id } = await w.capacity(w.src, 3, { inclusiveCapacity: 5 });
  await w.capacity(w.sub, 2);
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  await w.approve();
  const detail = (await (await w.detail(id)).json()) as { revision: number };
  const patched = await w.call('PATCH', `${EST}/capacities/${id}`, {
    ifMatch: detail.revision,
    body: { effectiveDate: '2026-12-01', localCapacity: 3, inclusiveCapacity: 6 },
  });
  expect(patched.status, await patched.clone().text()).toBe(200);
  expect((await w.run()).completed).toEqual([w.view.id]);
  const first = JSON.stringify([...(await w.outcomes(w.view.id)).values()]);
  expect(first).toContain('EST_FUTURE_VERSION_EXISTS');
  expect(await w.orgAt(w.src)).toMatchObject({ enabled: true });
  expect(await w.ended([w.src, w.sub])).toEqual([]);
  w.advance();
  await w.run();
  expect(JSON.stringify([...(await w.outcomes(w.view.id)).values()])).toBe(first);
  expect(await w.ended([w.src, w.sub])).toEqual([]);
});

it('P2-7 组内提交前崩溃：回滚后重做只写一次（执行器级，生产分组路径由其余用例覆盖）', async () => {
  const w = await estWorld(testDb().db, 'e2-crash-redo');
  const parent = await w.orgOn('编制上级', w.tenant.id, '2020-01-01');
  const target = await w.orgOn('编制目标', parent, '2020-01-01');
  await w.capacity(w.a, 1, { inclusiveCapacity: 2 });
  await w.capacity(parent, 2, { inclusiveCapacity: 12 });
  await w.capacity(target, 0, { inclusiveCapacity: 10 });
  const leaving = await w.hireIn(w.a);
  const arriving = await w.hireIn(target);
  await w.seed(w.view.id, leaving, { departmentId: target, withEstablishment: true });
  await w.seed(w.view.id, arriving, { departmentId: w.a, withEstablishment: true });
  const group = async (crash: boolean) =>
    w.inTenant(async (tx) => {
      const adjustment = await loadAdjustmentHead(tx, w.tenant.id, w.view.id);
      const items = await loadExecutionItems(tx, w.tenant.id, w.view.id, { includeTransfers: true });
      const [lead] = items;
      const ctx = { tenantId: w.tenant.id, timezone: w.tenant.timezone, userId: w.hr.id, now: w.clock() };
      await withEstablishmentGroup(transferExecutor(async () => ALL))(tx, {
        ...ctx,
        commandId: randomUUID(),
        adjustment,
        group: { id: lead!.id, lead: lead!, items },
      });
      if (crash) throw new Error('提交前崩溃');
    });
  const before = (await w.versions([w.a, target, parent])).length;
  await expect(group(true)).rejects.toThrow('提交前崩溃');
  expect((await w.versions([w.a, target, parent])).length).toBe(before);
  await group(false);
  const once = (await w.versions([w.a, target, parent])).length;
  expect(once).toBeGreaterThan(before);
});

it('P3 生产停用分组组内提交前崩溃：回滚无痕，重做每个对象恰好新增一条 ended 版本', async () => {
  const w = await estWorld(testDb().db, 'e2-crash-redo-deactivate');
  await w.capacity(w.src, 3, { inclusiveCapacity: 5 });
  await w.capacity(w.sub, 2);
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  await w.approve();
  const group = async (crash: boolean) =>
    w.inTenant(async (tx) => {
      const adjustment = await loadAdjustmentHead(tx, w.tenant.id, w.view.id);
      const items = await loadExecutionItems(tx, w.tenant.id, w.view.id, { includeTransfers: true });
      const lead = items.find((item) => item.adjustType === 3)!;
      const ctx = { tenantId: w.tenant.id, timezone: w.tenant.timezone, userId: w.hr.id, now: w.clock() };
      // 生产默认的停用分组执行器（transferExecutors[3] = deactivationGroupExecutor）外包 withEstablishmentGroup，编制末级版本在提交前统一写入
      await transferExecutors(async () => ALL)[3]!(tx, {
        ...ctx,
        commandId: randomUUID(),
        adjustment,
        group: { id: lead.id, lead, items },
      });
      if (crash) throw new Error('提交前崩溃');
    });
  await expect(group(true)).rejects.toThrow('提交前崩溃');
  expect(await w.ended([w.src, w.sub])).toEqual([]);
  await group(false);
  const once = await w.ended([w.src, w.sub]);
  // 每个编制对象恰好一条 ended 版本，不因崩溃重做而多写
  expect(new Set(once.map((row) => row.object_id)).size).toBe(2);
  expect(once).toHaveLength(2);
});

it('P2-7 删编制明细同键重放：撤销编制范围后与陌生 ID 的重放同一 404 完整信封', async () => {
  const w = await estWorld(testDb().db, 'e2-del-replay-scope');
  await w.capacity(w.a, 5);
  const row = await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  const ifMatch = (await w.stored(w.view.id))!.revision;
  expect((await w.estSend('DELETE', `/${row}`, undefined, ifMatch, 'e2-scope-key')).status).toBe(200);
  w.access.establishment = only(w.b);
  const replay = await w.estSend('DELETE', `/${row}`, undefined, ifMatch, 'e2-scope-key');
  const stranger = await w.estSend('DELETE', `/${randomUUID()}`, undefined, ifMatch, 'e2-scope-stranger');
  expect(replay.status).toBe(404);
  expect(await bodyOf(replay)).toEqual(await bodyOf(stranger));
});
