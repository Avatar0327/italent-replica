import { randomUUID } from 'node:crypto';
import { createTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJobFailureMonitor } from '../../apps/api/src/job-failure-alert.js';
import {
  monitoredSlot,
  tagTenant,
  type SlotOutcome,
  type TenantErrorSink,
} from '../../apps/api/src/modules/employment/slot-monitor.js';

const testDb = useTestDb();
let a: string;
let b: string;
beforeEach(async () => {
  const seed = () =>
    createTenant(
      testDb().db,
      { code: randomUUID(), name: '封装测试租户' },
      { actorUserId: null, commandId: randomUUID() },
    );
  a = (await seed()).id;
  b = (await seed()).id;
});
afterEach(() => (vi.restoreAllMocks(), vi.unstubAllEnvs()));

function setup() {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const onError = vi.fn();
  const monitor = createJobFailureMonitor(testDb().db);
  const job = `employment.test-slot-${randomUUID()}`; // 平台级计数按任务名存，每个用例独立一份
  const slot = (body: (fail: TenantErrorSink) => Promise<SlotOutcome>, slotId?: number) =>
    monitoredSlot(testDb().db, monitor, job, onError, body, slotId);
  const seen = () => log.mock.calls.map(([line]) => JSON.parse(line as string));
  const counts = (level = 'error') =>
    seen()
      .filter((r) => r.level === level)
      .map((r) => [r.tenantId, r.count]);
  return { slot, onError, seen, counts };
}
const boom = Object.assign(new Error('员工 E-001 合成业务值'), { code: 'SERVICE_UNAVAILABLE' });

describe('AC-DEP-jia5a3a 槽封装', () => {
  it('每槽每租户只计一次失败，平台级用 null；每次仍回调原 onError', async () => {
    const { slot, onError, seen, counts } = setup();
    await slot(async (fail) => (fail(boom, a), fail(boom, a), fail(boom), fail(boom)));
    expect(counts()).toEqual([
      [a, 1],
      [null, 1],
    ]);
    expect(onError).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(seen())).not.toContain('E-001');
  });

  it('正常结束后清零没出错的租户，租户之间互不影响，连续失败到阈值恰一条 alert', async () => {
    const { slot, counts } = setup();
    const both = (fail: TenantErrorSink) => (fail(boom, a), fail(boom, b));
    await slot(async (fail) => both(fail));
    await slot(async (fail) => both(fail)); // a=2 b=2
    await slot(async (fail) => fail(boom, b)); // b=3 并报 alert，a 被清零
    await slot(async (fail) => both(fail)); // a=1 b=4
    expect(counts()).toEqual([
      [a, 1],
      [b, 1],
      [a, 2],
      [b, 2],
      [b, 3],
      [a, 1],
      [b, 4],
    ]);
    expect(counts('alert')).toEqual([[b, 3]]);
  });

  it('提前退出（partial）不清零没处理到的租户', async () => {
    const { slot, counts } = setup();
    await slot(async (fail) => fail(boom, a));
    await slot(async () => 'partial');
    await slot(async (fail) => fail(boom, a));
    expect(counts()).toEqual([
      [a, 1],
      [a, 2],
    ]);
  });

  it('槽抛出带租户标记的错误：记到该租户、原样抛出、不回调 onError、不做成功清零', async () => {
    const { slot, onError, counts } = setup();
    await slot(async (fail) => fail(boom, a));
    const thrown = tagTenant(new Error('明细'), b);
    await expect(slot(async () => Promise.reject(thrown))).rejects.toBe(thrown);
    await slot(async (fail) => fail(boom, a));
    expect(counts()).toEqual([
      [a, 1],
      [b, 1],
      [a, 2],
    ]);
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it('平台级失败：成功槽复位平台计数，失败 / 成功交替五轮计数为 1、1、1 且无 alert', async () => {
    const { slot, counts } = setup();
    const platformFail = (fail: TenantErrorSink) => fail(boom);
    for (const ok of [false, true, false, true, false])
      await slot(async (fail) => (ok ? undefined : platformFail(fail)));
    expect(counts()).toEqual([
      [null, 1],
      [null, 1],
      [null, 1],
    ]);
    expect(counts('alert')).toEqual([]);
  });

  it('partial 与平台失败的槽不复位平台计数', async () => {
    const { slot, counts } = setup();
    await slot(async (fail) => fail(boom));
    await slot(async () => 'partial');
    await slot(async (fail) => fail(boom));
    expect(counts()).toEqual([
      [null, 1],
      [null, 2],
    ]);
  });

  it('带槽编号时，同槽的失败在库里原子登记：另一个实例、并发实例同槽都不再计数，下一槽照常累计', async () => {
    const { slot, onError, counts } = setup();
    const both = (fail: TenantErrorSink) => (fail(boom, a), fail(boom));
    await slot(async (fail) => both(fail), 7);
    await Promise.all([slot(async (fail) => both(fail), 7), slot(async (fail) => both(fail), 7)]);
    expect(counts()).toEqual([
      [a, 1],
      [null, 1],
    ]);
    expect(onError).toHaveBeenCalledTimes(6); // 原 onError 每次照常回调
    await slot(async (fail) => both(fail), 8);
    await slot(async (fail) => both(fail), 6); // 更早的槽（落后的实例）视为已登记
    expect(counts()).toEqual([
      [a, 1],
      [null, 1],
      [a, 2],
      [null, 2],
    ]);
  });

  // 较新槽的成功要原子推进 last_slot（DEC-1304）：迟到的旧槽失败不得在成功清零之后又被登记
  describe.each([
    ['租户路径', (fail: TenantErrorSink) => fail(boom, a), () => a],
    ['平台扫描路径', (fail: TenantErrorSink) => fail(boom), () => null],
  ])('较新槽成功后，迟到的旧槽失败不计数（%s）', (_name, failIt, whoOf) => {
    // whoOf 延迟取值：租户 id 在 beforeEach 里才有，收集阶段还是 undefined
    const failedAt = async (slot: ReturnType<typeof setup>['slot'], n: number) => slot(async (fail) => failIt(fail), n);
    const okAt = (slot: ReturnType<typeof setup>['slot'], n: number) => slot(async () => undefined, n);

    it('计数行不存在：槽 8 成功后，槽 7 迟到的失败不计，槽 9 失败才计 1', async () => {
      const { slot, counts } = setup();
      await okAt(slot, 8);
      await failedAt(slot, 7);
      expect(counts()).toEqual([]);
      await failedAt(slot, 9);
      expect(counts()).toEqual([[whoOf(), 1]]);
    });

    it('计数已为 0：槽 6 成功清零、槽 7 再成功后，槽 6 迟到的失败不计', async () => {
      const { slot, counts } = setup();
      await failedAt(slot, 5);
      await okAt(slot, 6);
      await okAt(slot, 7);
      await failedAt(slot, 6);
      expect(counts()).toEqual([[whoOf(), 1]]);
      await failedAt(slot, 8);
      expect(counts()).toEqual([
        [whoOf(), 1],
        [whoOf(), 1],
      ]);
    });

    it('已有正计数：槽 6 失败计 1，槽 8 成功清零，槽 7 迟到的失败不计；槽 9、10 失败计到 2 且无 alert', async () => {
      const { slot, counts } = setup();
      await failedAt(slot, 6);
      await okAt(slot, 8);
      await failedAt(slot, 7);
      await failedAt(slot, 9);
      await failedAt(slot, 10);
      expect(counts()).toEqual([
        [whoOf(), 1],
        [whoOf(), 1],
        [whoOf(), 2],
      ]);
      expect(counts('alert')).toEqual([]);
    });

    it('较早槽的成功不得清掉较新槽已登记的失败', async () => {
      const { slot, counts } = setup();
      await failedAt(slot, 9);
      await okAt(slot, 8);
      await failedAt(slot, 10);
      expect(counts()).toEqual([
        [whoOf(), 1],
        [whoOf(), 2],
      ]);
    });
  });
});
