/**
 * F-087-A 〔10〕后半（BE-10c R2 返工项 7，R2-T08 §6.3 “组织明细”行 提交 / 重提列）：
 * 提交、重放、审批中心重提都要对明细行写过的字段重判**组织对象**的 create / update 字段写权
 * （保存时判过，之后被收回的写权在提交时同样拒绝）；此前只重判了 OrganizationApproval 的 `orgItems.*`。
 * 前半（重提错误按字段查看权裁剪）已由 F-427 修掉，回归见 AC-OA-F427-resubmit-error-trim。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { flowWorld } from './AC-OA-approval-support.js';
import { BASE, bodyOf, expectError, only } from './AC-OA-head-support.js';
import { newOrg, rename } from './AC-OA-items-support.js';

const testDb = useTestDb();

type FlowWorld = Awaited<ReturnType<typeof flowWorld>>;

async function drafted(label: string, item: (w: FlowWorld) => Record<string, unknown>) {
  const w = await flowWorld(testDb().db, label);
  const view = await w.created();
  await w.item(view.id, item(w));
  const revision = (await w.stored(view.id))!.revision;
  const submit = (id: string, idempotencyKey?: string) =>
    w.call('POST', `${BASE}/${id}/submit`, { ifMatch: revision, body: {}, idempotencyKey });
  return { w, view, submit };
}

describe('F-087-A 〔10〕 提交重判组织对象字段写权', () => {
  it('改名行保存后组织对象 name 写权被收回：提交 403、单据仍为草稿；只收回 code 不影响（正向对照）', async () => {
    const { w, view, submit } = await drafted('f087a-submit-name', (x) => rename(x.a));
    w.access.deniedFields = new Set(['code']);
    // 此刻单据未提交，先用无关字段被拒验证正向：提交成功会改状态，所以正向放在新单上
    const control = await drafted('f087a-submit-name-ok', (x) => rename(x.a));
    control.w.access.deniedFields = new Set(['code']);
    const ok = await control.submit(control.view.id);
    expect(ok.status, await ok.clone().text()).toBe(200);

    w.access.deniedFields = new Set(['name']);
    await expectError(await submit(view.id), 403, 'FORBIDDEN');
    expect((await w.stored(view.id))!.approvalStatus).toBe(0);
  });

  it('新增行的上级（组织对象 parents）写权被收回：提交 403；改为只收回 shortName 则照常 200', async () => {
    const { w, view, submit } = await drafted('f087a-submit-parents', (x) => newOrg(x.a));
    w.access.deniedFields = new Set(['parents']);
    await expectError(await submit(view.id), 403, 'FORBIDDEN');
    expect((await w.stored(view.id))!.approvalStatus).toBe(0);
    w.access.deniedFields = new Set(['shortName']);
    expect((await submit(view.id)).status).toBe(200);
  });

  it('同键重放：首次提交成功后收回 name 写权，重放同一命令 403，不回放旧回执', async () => {
    const { w, view, submit } = await drafted('f087a-submit-replay', (x) => rename(x.a));
    const key = randomUUID();
    expect((await submit(view.id, key)).status).toBe(200);
    w.access.deniedFields = new Set(['name']);
    await expectError(await submit(view.id, key), 403, 'FORBIDDEN');
  });

  it('隐藏行（涉及的组织在组织范围外）：收回 name 写权与未收回时同为不存在的 404，与随机单据 ID 逐字节相同', async () => {
    const w = await flowWorld(testDb().db, 'f087a-submit-hidden');
    const child = await w.org(`下级${randomUUID()}`, w.a);
    const view = await w.created();
    await w.item(view.id, rename(w.a));
    await w.item(view.id, rename(child));
    const revision = (await w.stored(view.id))!.revision;
    const submit = (id: string) => w.call('POST', `${BASE}/${id}/submit`, { ifMatch: revision, body: {} });
    w.access.org = only(w.a);
    const missing = await submit(randomUUID());
    const unrevoked = await submit(view.id);
    w.access.deniedFields = new Set(['name']);
    const revoked = await submit(view.id);
    for (const res of [missing, unrevoked, revoked]) await expectError(res, 404, 'NOT_FOUND');
    expect((await bodyOf(revoked)).error).toEqual((await bodyOf(missing)).error);
    expect((await bodyOf(unrevoked)).error).toEqual((await bodyOf(missing)).error);
    expect((await w.stored(view.id))!.revision).toBe(revision);
  });

  it('审批中心重提：驳回后收回 name 写权，重提 403、单据仍为已驳回；未收回时重提成功', async () => {
    const denied = await flowWorld(testDb().db, 'f087a-resubmit-denied');
    const rejectedOf = async (w: typeof denied) => {
      const { id } = await w.draft();
      await w.submitted(id);
      await w.acted(id, w.hrbp, 'reject');
      return id;
    };
    const id = await rejectedOf(denied);
    denied.access.deniedFields = new Set(['name']);
    await expectError(await denied.instanceAction(id, 'resubmit'), 403, 'FORBIDDEN');
    expect((await denied.state(id)).approval).toBe(6);

    const allowed = await flowWorld(testDb().db, 'f087a-resubmit-allowed');
    const okId = await rejectedOf(allowed);
    const res = await allowed.instanceAction(okId, 'resubmit');
    expect(res.status, await res.clone().text()).toBe(200);
  });
});
