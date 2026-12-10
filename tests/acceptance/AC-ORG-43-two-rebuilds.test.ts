/**
 * AC-ORG-43（F-036 S6′，设计 §6.5.2 第 1 步、§6.7、DEC-1128 去掉条件 g）：删除来源前后各有一次迟到重建。
 * 同一任职周期的两笔迟到：L1 在删除来源 S 之前落地（第一次重建），L2 在删除之后落地（第二次重建）。
 * 夹具：H 入职；S 是 09-20 的直接调动（工作地“来源地点”）；I 是 10-07 的组织调整（复制 S）；T 是 10-11 的组织调整；
 * HR 在 09-25 把 S 的工作地改成“保留地点”，向后传播给 I、T（T 此时复制 S）。
 * L1 计划日 10-05（10-08 经定时任务迟到落地），L2 计划日 10-09（删除之后申请并批准，10-10 经定时任务迟到落地）。
 * - 含之前重建的结果：L1 显式写工作地“落地一”。第一次重建把 T 接到 L1 之后，工作地改成“落地一”；删除 S 前先断言 T 的实际
 *   最后写入者与值，删除后断言 T 的值保留；第二次重建（L2 显式“落地二”）不改 I、T 之外的行，T 复制 L2 得“落地二”。
 * - 重建后才开始依赖它的也算：L1 不写工作地。第一次重建后 L1 继承 I（值“保留地点”，源头是 S）；删除 S 时 L1 的值经 I 继承（依赖 I，I 留
 *   retain 行，L1 自己没有）；第二次重建不改 I、L1 的值、版本和 retain 行，T 复制最终前驱 L2 的“落地二”。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { edit, landingState, rename } from './AC-ORG-38-support.js';
import { activationWorld } from './AC-TRF-activation-support.js';

const database = useTestDb();

async function scene(label: string, firstPlace: string | null) {
  const { db } = database();
  const w = await activationWorld(db, label);
  const { employee, hire } = await w.hired();
  const source = await w.session.business(
    employee.id,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-09-20', fields: { place: '来源地点' } },
    (await w.session.getEmployee(employee.id)).revision,
  );
  const first = await rename(w, w.from, '2026-10-07');
  await rename(w, first, '2026-10-11');
  const [inside, target] = (await w.session.records(employee.id, '2026-10-12')).filter(
    ({ kind }) => kind === 'org_adjustment',
  );
  w.session.setNow('2026-09-25T01:00:00Z');
  await edit(w, source.id, { place: '保留地点' });
  w.session.setNow('2026-10-02T01:00:00Z');
  const l1 = await w.approve(
    await w.apply(employee.id, '2026-10-05', firstPlace ? { place: firstPlace } : {}),
    '2026-10-02T02:00:00Z',
  );
  return { db, w, employee, hire, source, l1, inside: inside!, target: target! };
}

const stateOf = (s: Awaited<ReturnType<typeof scene>>) => landingState(s.db, s.w.session.tenant.id, s.employee.id);
type State = Awaited<ReturnType<typeof landingState>>;
const payloadsOf = (state: State, id: string) => state.payloads.filter((row) => row.id === id);
const retainedOf = (state: State, id: string) => state.origins.filter((row) => row.id === id && row.kind === 'retain');

// 实际生效的来源：最后一条有值的来源行（fallback 行只是落空记录，不代表值的写入者）。
const lastPlace = (state: State, id: string) =>
  state.origins.filter((row) => row.id === id && row.field === 'preset:place' && row.kind !== 'fallback').at(-1);

describe('AC-ORG-43 删除来源前后各一次迟到重建', () => {
  it.each([
    { name: '含之前重建的结果', firstPlace: '落地一', l1Place: '落地一' },
    { name: '重建后才开始依赖它的也算', firstPlace: null, l1Place: '保留地点' },
  ])('$name', async ({ firstPlace, l1Place }) => {
    const s = await scene(`f036-s6p-43-${crypto.randomUUID()}`, firstPlace);
    const { w, source, l1, inside, target } = s;
    // 第一次重建：只有 L1 已批准，10-08 经定时任务迟到落地（区间 [10-05, 10-08) 含 I）。
    expect(await w.runScheduler('2026-10-08T01:00:00Z')).toMatchObject({ activated: [l1.id], failed: [], errors: [] });
    expect((await w.session.record(l1.id, '2026-10-13')).fields.place).toBe(l1Place);
    const rebuilt = await stateOf(s);
    // 删除前：第一次重建写出的、依赖 S 的值的实际最后写入者。
    if (firstPlace) {
      // T 被第一次重建接到 L1 之后，值“落地一”，最后写入者是复制前驱 L1。
      expect(lastPlace(rebuilt, target.id)).toMatchObject({ kind: 'copy', source: l1.id, value: firstPlace });
    } else {
      // L1 自己没写工作地：第一次重建让它继承前驱 I（值来自 S 的向后更新），最后写入者是继承前驱 I。
      expect(lastPlace(rebuilt, l1.id)).toMatchObject({ kind: 'inherit', source: inside.id, value: '保留地点' });
    }
    // I 是被删除来源 S 的直接依赖：删除前它的工作地最后写入者是 S（不是 L1，也还没有 retain 行）。
    expect(lastPlace(rebuilt, inside.id)).toMatchObject({ source: source.id, value: '保留地点' });
    expect(retainedOf(rebuilt, inside.id)).toEqual([]);
    w.session.setNow('2026-10-08T02:00:00Z');
    const deleted = await w.session.request('DELETE', `/businesses/${source.id}`, {
      ifMatch: (await w.business(source.id)).revision,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const before = await stateOf(s);
    // 删除后：I 依赖 S，留下 retain 行“保留地点”。
    const retainedPlace = (id: string) => retainedOf(before, id).map(({ field, value }) => [field, value]);
    expect(retainedPlace(inside.id)).toEqual(expect.arrayContaining([['preset:place', '保留地点']]));
    // 删除后 I 的工作地最后写入者变成 retain（留值），不再指向已删除的 S。
    expect(lastPlace(before, inside.id)).toMatchObject({ kind: 'retain', value: '保留地点' });
    // L1 的值经 I 继承而来，依赖的是 I（I 自己已留 retain），不直接依赖 S，所以 L1 没有 retain 行。
    expect(retainedPlace(l1.id)).toEqual([]);
    // 第二次重建：L2 在删除之后才申请并批准（计划日 10-09，批准时未到期），10-10 经定时任务迟到一天落地。
    w.session.setNow('2026-10-08T03:00:00Z');
    const l2 = await w.approve(await w.apply(s.employee.id, '2026-10-09', { place: '落地二' }), '2026-10-08T04:00:00Z');
    expect(l2.status).not.toBe('effective');
    expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [l2.id], failed: [], errors: [] });
    const after = await stateOf(s);
    expect((await w.session.record(inside.id, '2026-10-13')).fields).toMatchObject({
      place: '保留地点',
      employType: 'internal',
    });
    // I、L1 的载荷版本与 retain 行不因第二次重建改变，来源行数也不增加。
    for (const id of [inside.id, l1.id]) {
      expect(payloadsOf(after, id), id).toEqual(payloadsOf(before, id));
      expect(retainedOf(after, id), id).toEqual(retainedOf(before, id));
      expect(
        after.origins.filter((row) => row.id === id),
        id,
      ).toHaveLength(before.origins.filter((row) => row.id === id).length);
    }
    // 第二次定时落地之后 I 的最后写入者仍是 retain（值与行数不变）。
    expect(lastPlace(after, inside.id)).toEqual(lastPlace(before, inside.id));
    // L1 的值不因第二次重建改变；T 复制最终前驱 L2。
    expect((await w.session.record(l1.id, '2026-10-13')).fields.place).toBe(l1Place);
    expect((await w.session.record(target.id, '2026-10-13')).fields.place).toBe('落地二');
  });
});
