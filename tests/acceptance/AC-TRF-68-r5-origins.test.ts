/**
 * AC-TRF-68（F-640 第 5 轮 P2-1，DEC-746 / DEC-1143②）：字段来源接口对受限读者的来源元数据投影。
 * 来源行的创建时间（`at`）随“链上有没有读者看不见的 D”而变：D 在 L 之后落地时，L 的来源行被重写。
 * 受限读者（范围不是“看全部”）看到的来源元数据（时间等）必须是固定投影：同权限、同值，有 D / 没有 D 的整个 HTTP
 * 返回逐字相同，不再抹任何键（设计 §11.13）。有权者（看全部）路径不变，仍返回真实时间。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { employeeRevision, knownIds, normalizedKnown } from './AC-TRF-68-receipt-support.js';
import { operatorScene } from './AC-TRF-73-support.js';

const database = useTestDb();
const db = () => database().db;
type Scene = Awaited<ReturnType<typeof operatorScene>>;
type Origins = { fields: { fieldCode: string; origin: { at: string | null } | null }[] };

/** 受限审批人同意、L 生效后，读者按给定范围读 L 的字段来源（整个 HTTP 返回，状态码与正文）。 */
async function originsView(x: Scene, label: string, readerOrgs: readonly string[]) {
  const base = await employeeRevision(x);
  x.restrict([x.to]);
  x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
  expect(await x.business()).toMatchObject({ status: 'effective' });
  x.restrict(readerOrgs, { currentEmployment: false, entry: true });
  const response = await x.read(`/businesses/${x.application.id}/field-origins`);
  const body = (await response.json()) as Origins;
  return { body, whole: normalizedKnown({ status: response.status, body }, label, await knownIds(x), base) };
}

describe('AC-TRF-68 第 5 轮 P2-1：受限读者的字段来源元数据不随隐藏的 D 变化', () => {
  it.each([
    ['H 可见、D 不可见', { elsewhere: true } as const, (x: Scene) => [x.from, x.to]],
    ['H、D 都不可见（D 与 L 前驱同值）', { place: '原地点' } as const, (x: Scene) => [x.to]],
  ])(
    '%s：有 D / 无 D 的字段来源整个 HTTP 返回逐字相同（含 at）',
    async (name, landed, readerOrgs) => {
      const label = `f640-r5-1-${name.length}`;
      const bareScene = await operatorScene(db(), `${label}-bare`, true, false, 'none', false);
      const bare = await originsView(bareScene, `${label}-bare`, readerOrgs(bareScene));
      const dScene = await operatorScene(db(), `${label}-d`, true, false, 'none', landed);
      const withD = await originsView(dScene, `${label}-d`, readerOrgs(dScene));
      expect(
        withD.body.fields.some(({ origin }) => origin !== null),
        '前提：来源行存在',
      ).toBe(true);
      expect(withD.whole).toEqual(bare.whole);
    },
    240_000,
  );

  it('有权者（看全部）：来源时间照旧返回真实值', async () => {
    const x = await operatorScene(db(), 'f640-r5-1-auth', true, false, 'none', { elsewhere: true });
    x.restrict([x.to]);
    x.expectApproved(await x.w.json<InstanceView>(await x.approve()));
    const response = await x.w.request(
      x.w.hr.id,
      'GET',
      `/api/tenant/employment/businesses/${x.application.id}/field-origins`,
    );
    const body = (await response.json()) as Origins;
    const times = body.fields.flatMap(({ origin }) => (origin ? [origin.at] : []));
    expect(times.length).toBeGreaterThan(0);
    expect(times.every((at) => typeof at === 'string' && at.endsWith('Z'))).toBe(true);
  }, 240_000);
});
