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
import { BASE, expectError, only } from './AC-OA-head-support.js';
import { newOrg, rename, stop } from './AC-OA-items-support.js';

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

async function expectSameDeniedResponse(actual: Response, control: Response, status: number, code: string) {
  await expectError(control, status, code);
  await expectError(actual, status, code);
  expect(actual.status).toBe(control.status);
  expect(new Uint8Array(await actual.arrayBuffer())).toEqual(new Uint8Array(await control.arrayBuffer()));
}

async function expectFieldDenied(w: FlowWorld, send: () => Promise<Response>, field: string, itemField: string) {
  // 同一单、用户、版本、请求载荷及命令键；用已知会拒绝的单据明细字段作为无权对照。
  w.access.deniedFields = new Set([`orgItems.${itemField}`]);
  const control = await send();
  w.access.deniedFields = new Set([field]);
  await expectSameDeniedResponse(await send(), control, 403, 'FORBIDDEN');
}

const UPDATE_CASES = [
  { label: '改名', item: rename, field: 'name', itemField: 'name' },
  { label: '停用', item: stop, field: 'enabled', itemField: 'adjustType' },
] as const;

async function submittedThenEdited(field: 'name' | 'enabled') {
  const w = await flowWorld(testDb().db, `f087a-original-${field}`);
  const target = await w.org(`下级${randomUUID()}`, w.a);
  const view = await w.created();
  const original = field === 'name' ? rename(target, { shortName: '保留简称' }) : stop(target);
  const item = (await w.item(view.id, original)).items[0]!;
  await w.item(view.id, rename(w.a, { name: undefined, addEmployment: undefined, shortName: '对照简称' }));
  const request = { ifMatch: await w.revisionOf(view.id), body: {}, idempotencyKey: randomUUID() };
  const send = () => w.call('POST', `${BASE}/${view.id}/submit`, request);
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  const receipt: unknown = await first.json();
  expect(receipt).not.toHaveProperty('authorized');

  const withdrawn = await w.withdraw(view.id);
  expect(withdrawn.status, await withdrawn.clone().text()).toBe(200);
  const edited =
    field === 'name'
      ? await w.patchItem(view.id, item.id, { name: null, addEmployment: null })
      : await w.deleteItem(view.id, item.id);
  expect(edited.status, await edited.clone().text()).toBe(200);
  const rows = await w.rows(view.id);
  expect(rows.every((row) => row.name === null && row.adjust_type !== 3)).toBe(true);
  return { w, view, request, send, receipt };
}

describe('F-087-A 〔10〕 提交重判组织对象字段写权', () => {
  it.each(UPDATE_CASES)(
    '$label 明细保存后撤 $field 权：提交 403，恢复后同请求成功',
    async ({ item, field, itemField }) => {
      const { w, view, submit } = await drafted('f087a-submit-update', (x) => item(x.a));
      const key = randomUUID();
      const send = () => submit(view.id, key);
      await expectFieldDenied(w, send, field, itemField);
      expect((await w.state(view.id)).approval).toBe(0);
      w.access.deniedFields = new Set(['code']);
      const ok = await send();
      expect(ok.status, await ok.clone().text()).toBe(200);
    },
  );

  it('新增行的上级（组织对象 parents）写权被收回：提交 403；改为只收回 shortName 则照常 200', async () => {
    const { w, view, submit } = await drafted('f087a-submit-parents', (x) => newOrg(x.a));
    const key = randomUUID();
    const send = () => submit(view.id, key);
    await expectFieldDenied(w, send, 'parents', 'parentOrgId');
    expect((await w.state(view.id)).approval).toBe(0);
    w.access.deniedFields = new Set(['shortName']);
    expect((await send()).status).toBe(200);
  });

  it.each(UPDATE_CASES)(
    '$label 明细同键重放：有权时重放成功，撤 $field 权后 403',
    async ({ item, field, itemField }) => {
      const { w, view, submit } = await drafted('f087a-submit-replay', (x) => item(x.a));
      const key = randomUUID();
      const send = () => submit(view.id, key);
      expect((await send()).status).toBe(200);
      expect((await send()).status).toBe(200);
      await expectFieldDenied(w, send, field, itemField);
    },
  );

  it.each(['name', 'enabled'] as const)(
    'AC-OA-F087A P2-2：首提交判过 %s，明细移除后撤权仍拒绝同键重放',
    async (field) => {
      const { w, view, send, receipt } = await submittedThenEdited(field);
      const before = await w.state(view.id);
      const allowed = await send();
      expect(allowed.status, await allowed.clone().text()).toBe(200);
      expect(await allowed.json()).toEqual(receipt);
      await expectFieldDenied(w, send, field, 'shortName');
      expect(await w.state(view.id)).toEqual(before);
    },
  );

  it('AC-OA-F087A P2-2：原停用行已删除，原锚点失权优先于字段失权且与不存在的申请单同回执', async () => {
    const { w, send, request } = await submittedThenEdited('enabled');
    w.access.org = only(w.a);
    const withoutFieldDenial = await send();
    w.access.deniedFields = new Set(['enabled', 'orgItems.shortName']);
    const missing = await w.call('POST', `${BASE}/${randomUUID()}/submit`, {
      ...request,
      idempotencyKey: randomUUID(),
    });
    await expectSameDeniedResponse(withoutFieldDenial, missing.clone(), 404, 'NOT_FOUND');
    await expectSameDeniedResponse(await send(), missing, 404, 'NOT_FOUND');
  });

  it('AC-OA-F087A P2-2：同键异内容仍先复核当前字段写权', async () => {
    const { w, view, submit } = await drafted('f087a-submit-conflict', (x) => rename(x.a));
    const idempotencyKey = randomUUID();
    expect((await submit(view.id, idempotencyKey)).status).toBe(200);
    const request = { ifMatch: await w.revisionOf(view.id), body: {}, idempotencyKey };
    const conflict = () => w.call('POST', `${BASE}/${view.id}/submit`, request);
    await expectFieldDenied(w, conflict, 'name', 'name');
    w.access.deniedFields.clear();
    await expectError(await conflict(), 409, 'IDEMPOTENCY_CONFLICT');
  });

  it('隐藏行（涉及的组织在组织范围外）：收回 name 写权与未收回时同为不存在的 404，与随机单据 ID 逐字节相同', async () => {
    const w = await flowWorld(testDb().db, 'f087a-submit-hidden');
    const child = await w.org(`下级${randomUUID()}`, w.a);
    const view = await w.created();
    await w.item(view.id, rename(w.a));
    await w.item(view.id, rename(child));
    const revision = (await w.stored(view.id))!.revision;
    const key = randomUUID();
    const submit = (id: string) =>
      w.call('POST', `${BASE}/${id}/submit`, { ifMatch: revision, body: {}, idempotencyKey: key });
    w.access.org = only(w.a);
    const missing = await submit(randomUUID());
    const unrevoked = await submit(view.id);
    w.access.deniedFields = new Set(['name']);
    const revoked = await submit(view.id);
    await expectSameDeniedResponse(revoked, missing.clone(), 404, 'NOT_FOUND');
    await expectSameDeniedResponse(unrevoked, missing, 404, 'NOT_FOUND');
    expect((await w.stored(view.id))!.revision).toBe(revision);
  });

  it.each(UPDATE_CASES)(
    '$label 明细审批中心重提：驳回后撤 $field 权返回 403，恢复后同请求成功',
    async ({ item, field, itemField }) => {
      const w = await flowWorld(testDb().db, 'f087a-resubmit');
      const { id } = await w.draft(item(w.a));
      await w.submitted(id);
      await w.acted(id, w.hrbp, 'reject');
      const instance = await w.instance(id);
      const key = randomUUID();
      const send = () =>
        w.call('POST', `/api/tenant/approval/instances/${instance.id}/resubmit`, {
          ifMatch: instance.revision,
          idempotencyKey: key,
          body: {},
        });
      await expectFieldDenied(w, send, field, itemField);
      expect((await w.state(id)).approval).toBe(6);
      w.access.deniedFields.clear();
      const ok = await send();
      expect(ok.status, await ok.clone().text()).toBe(200);
    },
  );
});
