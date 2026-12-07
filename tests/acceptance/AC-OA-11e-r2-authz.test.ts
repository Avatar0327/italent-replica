/**
 * BE-11e 第 2 轮授权类返工（DEC-1016 自检）：P1-2 提交 / 重提 / 重放走同一份提交授权（含编制写权）、P1-3 改绑本单新增组织
 * 判 orgId 字段写权、P2-2 E3 回执只列当前读授权下可读的对象且不带隐藏数量、P2-3 审批编辑两条拒绝同信封与删组织行的出口。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { oaNodes } from './AC-OA-approval-support.js';
import { estWorld, EST, type EstWorld } from './AC-OA-11e-support.js';
import { BASE, bodyOf, expectError, only } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';

const testDb = useTestDb();
const EST_FIELDS = ['delta', 'orgId', 'operation', 'targetOrgId'].map((name) => `establishmentItems.${name}`);

async function withRow(label: string) {
  const w = await estWorld(testDb().db, label);
  await w.capacity(w.a, 5);
  await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  return w;
}

it('P1-2 路由 10：保存后撤销编制对象字段写权，再提交 → 403，单据不变', async () => {
  const w = await withRow('r2-submit-revoked');
  const before = (await w.stored(w.view.id))!;
  w.access.deniedFields.add('localCapacity');
  await expectError(await w.submit(w.view.id), 403, 'FORBIDDEN');
  expect(await w.stored(w.view.id)).toEqual(before);
});

it('P1-2 路由 10 同键重放：首次成功后撤销编制写权再重放 → 403，不回放旧回执', async () => {
  const w = await withRow('r2-submit-replay');
  const ifMatch = (await w.stored(w.view.id))!.revision;
  const send = () =>
    w.call('POST', `${BASE}/${w.view.id}/submit`, { ifMatch, body: {}, idempotencyKey: 'r2-submit-replay-key' });
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  w.access.deniedFields.add('localCapacity');
  await expectError(await send(), 403, 'FORBIDDEN');
});

it('P1-2 审批中心重提：驳回后撤销编制写权再重提 → 403，单据仍是已驳回', async () => {
  const w = await withRow('r2-resubmit-revoked');
  await w.submitted(w.view.id);
  expect((await w.act(w.view.id, w.hrbp, 'reject')).status).toBe(200);
  const before = (await w.stored(w.view.id))!;
  w.access.deniedFields.add('localCapacity');
  await expectError(await w.instanceAction(w.view.id, 'resubmit'), 403, 'FORBIDDEN');
  expect(await w.stored(w.view.id)).toEqual(before);
});

it('P1-3 两个本单新增组织间改绑：范围都够、只缺 establishmentItems.orgId 写权 → 403，行不变', async () => {
  const w = await estWorld(testDb().db, 'r2-rebind-new-orgs');
  const orgItem = async () => (await w.item(w.view.id, newOrg(w.a, { code: `EST-${randomUUID()}` }))).items[0]!.id;
  const [first, second] = [await orgItem(), await orgItem()];
  const row = await w.estAdd({ operation: 1, orgItemId: first, delta: 3 });
  const before = await w.estRows();
  w.access.deniedFields.add('establishmentItems.orgId');
  await expectError(await w.estSend('PATCH', `/${row}`, { orgItemId: second }), 403, 'FORBIDDEN');
  expect(await w.estRows()).toEqual(before);
});

const FUTURE = '2026-12-01';

/** 停用源组织的单据；源与子组织各有编制，外部在生效日之后追加了 V2（E3）。 */
async function laterVersions(label: string, objects: readonly ('src' | 'sub')[]) {
  const w = await estWorld(testDb().db, label);
  const created = { src: await w.capacity(w.src, 3, { inclusiveCapacity: 5 }), sub: await w.capacity(w.sub, 2) };
  expect((await w.addItem(w.view.id, w.stop(w.src))).status).toBe(201);
  for (const key of objects) {
    const id = created[key].id;
    const revision = ((await (await w.detail(id)).json()) as { revision: number }).revision;
    const res = await w.call('PATCH', `${EST}/capacities/${id}`, {
      ifMatch: revision,
      body: { effectiveDate: FUTURE, localCapacity: 3, inclusiveCapacity: key === 'src' ? 6 : 3 },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  }
  return { w, ids: { src: created.src.id, sub: created.sub.id, srcOrg: w.src, subOrg: w.sub } };
}

/** 提交被 E3 拒绝时的完整错误信封（把对象 ID 换成占位，便于不同夹具对照）。 */
async function receipt(w: EstWorld, ids: Record<string, string>) {
  const res = await w.submit(w.view.id);
  await expectError(res, 409, 'EST_FUTURE_VERSION_EXISTS');
  return JSON.parse(
    Object.entries(ids).reduce((text, [name, id]) => text.replaceAll(id, `<${name}>`), await res.clone().text()),
  ) as { error: { details: { objects: unknown[]; hidden?: number } } };
}

it('P2-2 E3 回执：没有编制对象查看权 → 仍拒绝，对象清单为空且不带隐藏数量', async () => {
  const { w, ids } = await laterVersions('r2-e3-noview', ['src', 'sub']);
  w.access.establishmentViewDenied = true;
  const body = await receipt(w, ids);
  expect(body.error.details.objects).toEqual([]);
  expect(body.error.details).not.toHaveProperty('hidden');
});

it('P2-2 E3 回执：对象在编制数据范围外与无查看权同一信封', async () => {
  const noView = await laterVersions('r2-e3-cmp-noview', ['src', 'sub']);
  noView.w.access.establishmentViewDenied = true;
  const scoped = await laterVersions('r2-e3-cmp-scope', ['src', 'sub']);
  scoped.w.access.establishment = only(scoped.w.b);
  expect(await receipt(scoped.w, scoped.ids)).toEqual(await receipt(noView.w, noView.ids));
});

it('P2-2 E3 回执：只列可读对象；另一个对象范围外与它根本没有后续版本，信封相同', async () => {
  const hidden = await laterVersions('r2-e3-partial-hidden', ['src', 'sub']);
  hidden.w.access.establishment = only(hidden.w.src);
  const absent = await laterVersions('r2-e3-partial-absent', ['src']);
  const body = await receipt(hidden.w, hidden.ids);
  expect(body).toEqual(await receipt(absent.w, absent.ids));
  expect(body.error.details.objects).toEqual([{ objectId: '<src>', orgId: '<srcOrg>' }]);
});

async function approvalEditWorld(label: string) {
  const nodes = oaNodes([{ editableFields: ['establishmentItems.delta'] }]);
  const w = await estWorld(testDb().db, label, {}, { nodes });
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  const rows = [
    await w.estAdd({ operation: 2, orgId: w.a, delta: 1 }),
    await w.estAdd({ operation: 2, orgId: w.b, delta: 1 }),
  ];
  await w.submitted(w.view.id);
  const edit = (itemId: string) =>
    w.act(w.view.id, w.hrbp, 'edit', { fields: { 'establishmentItems.delta': [{ itemId, value: 2 }] } });
  return { w, rows, edit };
}

it('P2-3 审批编辑编制行：范围外的行与不存在的行同一 400 信封（字段、原因、文案全部相同）', async () => {
  const { w, rows, edit } = await approvalEditWorld('r2-edit-envelope');
  const before = await w.estRows();
  w.access.establishment = only(w.a);
  const hidden = await edit(rows[1]!);
  const missing = await edit(randomUUID());
  await expectError(hidden, 400, 'VALIDATION_FAILED');
  expect(await bodyOf(hidden)).toEqual(await bodyOf(missing));
  expect(await w.estRows()).toEqual(before);
});

/** 同单新增组织被编制行引用：删组织行的 409 信封。 */
async function referenced(label: string) {
  const w = await estWorld(testDb().db, label);
  const orgItemId = (await w.item(w.view.id, newOrg(w.a, { code: `EST-${randomUUID()}` }))).items[0]!.id;
  const row = await w.estAdd({ operation: 1, orgItemId, delta: 3 });
  return { w, orgItemId, row };
}

it('P2-3 删组织行：引用的编制行看得见 → 409 带行 ID 与分区；看不见则只给原因', async () => {
  const shown = await referenced('r2-delete-shown');
  const res = await shown.w.deleteItem(shown.w.view.id, shown.orgItemId);
  await expectError(res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_REFERENCED');
  expect((await bodyOf(res)).error?.details).toMatchObject({ itemId: shown.row, section: 'establishment' });
});

it('P2-3 删组织行：编制分区字段整段被遮蔽时只给原因，不带行 ID、分区与“编制”字样', async () => {
  const { w, orgItemId, row } = await referenced('r2-delete-masked');
  for (const field of EST_FIELDS) w.access.hiddenFields.add(field);
  const res = await w.deleteItem(w.view.id, orgItemId);
  await expectError(res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_REFERENCED');
  const text = await res.clone().text();
  for (const leaked of [row, '"section"', '"itemId"', '编制']) expect(text).not.toContain(leaked);
});
