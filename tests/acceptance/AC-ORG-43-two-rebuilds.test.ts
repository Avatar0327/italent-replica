/**
 * AC-ORG-43（F-036 S6′，设计 §6.5.2 第 1 步、§6.7、DEC-1128 去掉条件 g）：删除来源前后各有一次迟到重建。
 * 同一任职周期的两笔迟到：L1 在删除来源 S 之前落地（第一次重建），L2 在删除之后落地（第二次重建）。
 * 夹具：H 入职；S 是 09-20 的直接调动（工作地“来源地点”）；I 是 10-07 的组织调整（复制 S）；T 是 10-11 的组织调整；
 * HR 在 09-25 把 S 的工作地改成“保留地点”，向后传播给 I、T（T 此时复制 S）。L1 计划日 10-05，L2 计划日 10-06，都在 10-10 落地。
 * - 含之前重建的结果：L1 显式写工作地“落地一”。第一次重建把 T 接到 L1 之后，工作地改成“落地一”；删除 S 时 I 依赖 S，
 *   留下 retain 行“保留地点”；第二次重建（L2 显式“落地二”）不改 I 的值、版本和 retain 行，T 复制 L2 得“落地二”。
 * - 重建后才开始依赖它的也算：L1 不写工作地。第一次重建后 L1 继承 I（值“保留地点”，源头是 S）；删除 S 后第二次重建
 *   不改 I 的 retain 行，L1 继承的值仍是“保留地点”，T 复制最终前驱 L2 的“落地二”。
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

describe('AC-ORG-43 删除来源前后各一次迟到重建', () => {
  it.each([
    { name: '含之前重建的结果', firstPlace: '落地一', l1Place: '落地一' },
    { name: '重建后才开始依赖它的也算', firstPlace: null, l1Place: '保留地点' },
  ])('$name', async ({ firstPlace, l1Place }) => {
    const s = await scene(`f036-s6p-43-${crypto.randomUUID()}`, firstPlace);
    const { w, source, l1, inside, target } = s;
    // 第一次重建：只有 L1 已批准，10-10 迟到落地。
    expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ activated: [l1.id], failed: [], errors: [] });
    expect((await w.session.record(l1.id, '2026-10-13')).fields.place).toBe(l1Place);
    const deleted = await w.session.request('DELETE', `/businesses/${source.id}`, {
      ifMatch: (await w.business(source.id)).revision,
    });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const before = await stateOf(s);
    // I 依赖 S：删除时留下 retain 行，值是删除时的“保留地点”。
    expect(retainedOf(before, inside.id).map(({ field, value }) => [field, value])).toEqual(
      expect.arrayContaining([['preset:place', '保留地点']]),
    );
    // 第二次重建：L2 在删除之后才申请并批准（计划日 10-06），同日（10-10）迟到落地。I 的值、载荷版本、retain 行都不变。
    w.session.setNow('2026-10-10T02:00:00Z');
    const l2 = await w.apply(s.employee.id, '2026-10-06', { place: '落地二' });
    const landed = await w.approve(l2, '2026-10-10T03:00:00Z');
    expect(landed.activation?.failureReason ?? null).toBeNull();
    expect(landed.status).toBe('effective');
    const after = await stateOf(s);
    expect((await w.session.record(inside.id, '2026-10-13')).fields).toMatchObject({
      place: '保留地点',
      employType: 'internal',
    });
    expect(payloadsOf(after, inside.id)).toEqual(payloadsOf(before, inside.id));
    expect(retainedOf(after, inside.id)).toEqual(retainedOf(before, inside.id));
    // L1 的值不因第二次重建改变；T 复制最终前驱 L2。
    expect((await w.session.record(l1.id, '2026-10-13')).fields.place).toBe(l1Place);
    expect((await w.session.record(target.id, '2026-10-13')).fields.place).toBe('落地二');
  });
});
