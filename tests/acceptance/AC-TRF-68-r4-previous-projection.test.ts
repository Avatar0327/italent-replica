/**
 * AC-TRF-68（F-640 第 4 轮 P2-3，DEC-1190）：详情 / 列表的前驱投影。
 * 读者对员工的任职链不是全程可见（范围不是“看全部”）时，一律不返回前驱标识（previousRecordId）和变更前快照（before）：
 * 同权限、同值，链上有没有读者看不见的 D，HTTP 返回逐字相同；也不能把可见的 H 冒充成真实前驱。
 * “全程可见”只按读者范围判定，不查“链上有没有我看不见的记录”（设计 §11.13）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { employeeRevision, normalized } from './AC-TRF-68-receipt-support.js';
import { operatorScene } from './AC-TRF-73-support.js';

const database = useTestDb();
const db = () => database().db;
type Scene = Awaited<ReturnType<typeof operatorScene>>;
const EMP = '/api/tenant/employment';

/** 递归收集响应里所有的 previousRecordId / before 取值。 */
function projections(node: unknown, found: { key: string; value: unknown }[] = []) {
  if (Array.isArray(node)) node.forEach((item) => projections(item, found));
  else if (node && typeof node === 'object')
    for (const [key, value] of Object.entries(node)) {
      if (key === 'previousRecordId' || key === 'before') found.push({ key, value });
      projections(value, found);
    }
  return found;
}

/** 受限审批人同意、L 生效后，读者（范围含调出、调入部门，不含 D 所在的第三部门）读 L 的详情与员工任职列表。 */
async function readerView(x: Scene, label: string) {
  const base = await employeeRevision(x);
  x.restrict([x.to]);
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  expect(await x.business()).toMatchObject({ status: 'effective' });
  x.restrict([x.from, x.to], { currentEmployment: false, entry: true });
  const detail = await x.read(`/businesses/${x.application.id}`);
  const records = await x.read(`/employees/${x.employee.id}/records`);
  const body = { detail: await detail.json(), records: await records.json() };
  return {
    ...body,
    // 列表里 H 的止日随 D 存在而变，是时间轴本身的事实，不属于前驱投影，不纳入逐字比较。
    receipt: normalized({ status: detail.status, detail: body.detail }, label, base),
  };
}

describe('AC-TRF-68 第 4 轮 P2-3：受限读者的前驱投影不随隐藏的 D 变化', () => {
  it('受限读者：详情做对拍，历史列表只核对前驱字段为空（H 的止日随 D 而变）；两处都不返回前驱标识与变更前快照', async () => {
    const bare = await readerView(
      await operatorScene(db(), 'f640-r4-3-bare', true, false, 'none', false),
      'f640-r4-3-bare',
    );
    const withD = await readerView(
      await operatorScene(db(), 'f640-r4-3-d', true, false, 'none', { elsewhere: true }),
      'f640-r4-3-d',
    );
    for (const side of [bare, withD]) {
      const shown = projections(side.detail).concat(projections(side.records));
      expect(shown.some(({ key }) => key === 'previousRecordId')).toBe(true);
      expect(shown.every(({ value }) => value === null)).toBe(true);
    }
    expect(withD.receipt).toEqual(bare.receipt);
  }, 240_000);

  it('有权者（看全部）：前驱与变更前快照照旧：无 D 指向 H，有 D 指向 D', async () => {
    for (const [label, landed] of [
      ['f640-r4-3-auth-bare', false],
      ['f640-r4-3-auth-d', { elsewhere: true } as const],
    ] as const) {
      const x = await operatorScene(db(), label, true, false, 'none', landed);
      x.restrict([x.to]);
      x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
      const record = (await x.business()).record as {
        previousRecordId: string | null;
        before: { fields: { departmentId: string } } | null;
      };
      expect(record.previousRecordId).not.toBeNull();
      if (landed) {
        expect(record.previousRecordId).toBe(x.landedId);
        expect(record.before?.fields.departmentId).toBe(x.elsewhere);
      } else expect(record.before?.fields.departmentId).toBe(x.from);
      const listed = await x.w.json<{ items: { id: string; previousRecordId: string | null }[] }>(
        await x.w.request(x.w.hr.id, 'GET', `${EMP}/employees/${x.employee.id}/records`),
      );
      expect(listed.items.every(({ previousRecordId }, index) => (index === 0) === (previousRecordId === null))).toBe(
        true,
      );
    }
  }, 240_000);
});
