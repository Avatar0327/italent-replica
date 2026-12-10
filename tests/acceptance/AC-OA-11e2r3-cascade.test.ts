/**
 * BE-11e-2 第 3 轮 P2-5 / P2-6（DEC-1149③、DEC-1204 ⓐ）：删本单新增组织行时的级联删除。
 * - 免写权级联的“看不见”只按申请单明细可见性判：申请详情里看得见的编制引用，不因底层编制读权被撤就当隐藏引用删掉；
 * - 职位级联逐条复核职位范围与字段写权，不再 reached=true 短路：范围外的隐藏职位引用不能被删；
 * - 删除命令的内部回执保存首次级联判过的职位依据：保权原键重放 200，撤职位写权后原键重放拒绝。
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { createJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { estWorld } from './AC-OA-11e-support.js';
import { BASE, expectError, only } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();

/** 同单新增组织（上级 a）+ 锚在它上面的职位行 / 编制行（按需）；尚未删除。 */
async function world(label: string, refs: { position: boolean; establishment: boolean }) {
  const w = await estWorld(testDb().db, label);
  const orgItemId = (await w.item(w.view.id, newOrg(w.a, { code: `CR3-${randomUUID()}` }))).items[0]!.id;
  if (refs.position) {
    const res = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
      ifMatch: (await w.stored(w.view.id))!.revision,
      body: { adjustType: 1, name: '合成职位', postId: w.post.id, orgItemId },
    });
    expect(res.status, await res.clone().text()).toBe(201);
  }
  const establishment = refs.establishment ? await w.estAdd({ operation: 1, orgItemId, delta: 3 }) : undefined;
  return { w, orgItemId, establishment };
}

type World = Awaited<ReturnType<typeof world>>;

const count = (x: World, table: 'org_adjustment_position_items' | 'org_adjustment_establishment_items') =>
  x.w.inTenant(
    async (tx) =>
      resultRows<{ n: number }>(
        await tx.execute(sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE adjustment_id = ${x.w.view.id}`),
      )[0]!.n,
  );

const hide = (w: World['w'], section: 'positionItems' | 'establishmentItems') => {
  for (const field of ORG_ADJUSTMENT_SECTION_FIELDS[section]) w.access.hiddenFields.add(field);
};

/** 带原键删除组织行；ifMatch 固定为首次删除前的 revision，重放与首次请求逐字节相同。 */
async function keyedDelete(x: World, key: string) {
  const ifMatch = (await x.w.stored(x.w.view.id))!.revision;
  return () => x.w.call('DELETE', `${BASE}/${x.w.view.id}/org-items/${x.orgItemId}`, { ifMatch, idempotencyKey: key });
}

it('P2-5 申请详情看得见的编制引用 + 撤编制读权：不当隐藏引用免写权删除，按可见引用拦（409 带行 ID）', async () => {
  const x = await world('e2r3-cas-est-detail', { position: false, establishment: true });
  x.w.access.establishment = only(x.w.b);
  x.w.access.deniedFields.add('localCapacity');
  const res = await x.w.deleteItem(x.w.view.id, x.orgItemId);
  expect(res.status, await res.clone().text()).toBe(409);
  expect(await res.json()).toMatchObject({
    error: { details: { reason: 'ORG_ADJUSTMENT_ITEM_REFERENCED', itemId: x.establishment, section: 'establishment' } },
  });
  expect(await count(x, 'org_adjustment_establishment_items')).toBe(1);
});

it('P2-5 对照（DEC-1149③）：申请详情里看不见的编制引用，无编制写权也免写权级联删除（200）', async () => {
  const x = await world('e2r3-cas-est-hidden', { position: false, establishment: true });
  hide(x.w, 'establishmentItems');
  x.w.access.deniedFields.add('localCapacity');
  const res = await x.w.deleteItem(x.w.view.id, x.orgItemId);
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await count(x, 'org_adjustment_establishment_items')).toBe(0);
});

it('P2-5 隐藏职位引用锚在职位范围外、字段写权保留：不得级联删除，组织行与职位行都保留', async () => {
  const x = await world('e2r3-cas-pos-scope', { position: true, establishment: false });
  hide(x.w, 'positionItems');
  x.w.access.position = only(x.w.b);
  const res = await x.w.deleteItem(x.w.view.id, x.orgItemId);
  expect(res.status, await res.clone().text()).toBe(409);
  const body = (await res.json()) as { error: { details: Record<string, unknown> } };
  expect(body.error.details).toEqual({ reason: 'ORG_ADJUSTMENT_ITEM_REFERENCED' });
  expect(await count(x, 'org_adjustment_position_items')).toBe(1);
});

it('P2-5 对照：职位范围与字段写权都保留，隐藏职位引用随组织行级联删除（200）', async () => {
  const x = await world('e2r3-cas-pos-scope-kept', { position: true, establishment: false });
  hide(x.w, 'positionItems');
  const res = await x.w.deleteItem(x.w.view.id, x.orgItemId);
  expect(res.status, await res.clone().text()).toBe(200);
  expect(await count(x, 'org_adjustment_position_items')).toBe(0);
});

async function replayed(label: string, revoke: boolean) {
  const x = await world(label, { position: true, establishment: false });
  hide(x.w, 'positionItems');
  const send = await keyedDelete(x, `${label}-key`);
  const first = await send();
  expect(first.status, await first.clone().text()).toBe(200);
  expect(await count(x, 'org_adjustment_position_items')).toBe(0);
  if (revoke) x.w.access.deniedFields.add('startDate');
  return { first, replay: await send() };
}

it('P2-6 首次级联删除隐藏职位引用后撤职位写权：原键重放按首判依据复核 → 403，不回放旧回执', async () => {
  const { replay } = await replayed('e2r3-cas-replay-revoked', true);
  await expectError(replay, 403, 'FORBIDDEN');
});

it('P2-6 对照：职位写权保留 → 原键重放回放首次回执（200，正文与首次相同；台账 JSONB 不保键序）', async () => {
  const { first, replay } = await replayed('e2r3-cas-replay-kept', false);
  expect(replay.status, await replay.clone().text()).toBe(200);
  expect(await replay.json()).toEqual(await first.json());
});

it.each([
  ['name', 'new'],
  ['postId', 'new'],
  ['positionItems.name', 'new'],
  ['positionItems.postId', 'new'],
  ['positionItems.parentPositionId', 'new'],
  ['parents', 'new'],
  ['positionItems.sourcePositionId', 'copy'],
  ['workLocation', 'copy'],
  ['positionItems.targetPositionId', 'update'],
  ['effectiveDate', 'update'],
] as const)('第 4 轮 P2-3 仅撤 %s：有无隐藏职位引用的删除 403 正文逐字节相同', async (field, kind) => {
  async function run(withRef: boolean) {
    const x = await world(`r4-cascade-${field}-${withRef}`, { position: false, establishment: false });
    const { w, orgItemId } = x;
    if (withRef) await addCascadePosition(x, kind);
    hide(w, 'positionItems');
    w.access.deniedFields.add(field);
    const res = await w.deleteItem(w.view.id, orgItemId);
    return { status: res.status, text: await res.text() };
  }
  const absent = await run(false);
  const hidden = await run(true);
  expect(hidden.status, hidden.text).toBe(403);
  expect(absent).toEqual(hidden);
});

async function addCascadePosition({ w, orgItemId }: World, kind: 'new' | 'copy' | 'update') {
  const makeBody = async () => {
    if (kind === 'new') {
      const parent = await w.position(w.a, '合成上级职位');
      return { adjustType: 1, name: '合成新职位', postId: w.post.id, parentPositionId: parent.id };
    }
    const source = await w.inTenant((tx) =>
      createJobObject(tx, w.jobContext(), 'positions', {
        name: '合成来源职位',
        orgId: w.a,
        postId: w.post.id,
        workLocation: '合成地点',
        startDate: '2020-01-01',
      }),
    );
    return kind === 'copy'
      ? { adjustType: 4, sourcePositionId: source.id }
      : { adjustType: 2, targetPositionId: source.id };
  };
  const res = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
    ifMatch: (await w.stored(w.view.id))!.revision,
    body: { ...(await makeBody()), orgItemId },
  });
  expect(res.status, await res.clone().text()).toBe(201);
}

it('第 4 轮 P2-3 有权对照：隐藏复制职位可级联；无引用、有引用的原键重放均复核固定字段写权', async () => {
  async function run(withRef: boolean) {
    const x = await world(`r4-cascade-replay-${withRef}`, { position: false, establishment: false });
    if (withRef) await addCascadePosition(x, 'copy');
    hide(x.w, 'positionItems');
    const send = await keyedDelete(x, randomUUID());
    const first = await send();
    expect(first.status, await first.clone().text()).toBe(200);
    expect(await count(x, 'org_adjustment_position_items')).toBe(0);
    expect(await (await send()).json()).toEqual(await first.json());
    x.w.access.deniedFields.add('workLocation');
    const replay = await send();
    return { status: replay.status, text: await replay.text() };
  }
  const absent = await run(false);
  const hidden = await run(true);
  expect(hidden.status, hidden.text).toBe(403);
  expect(absent).toEqual(hidden);
});

it('第 4 轮 P2-3 复制的其余可写字段：有无隐藏引用一律复核，包括来源值为空的字段', async () => {
  const absent = await world('r4-cascade-fields-none', { position: false, establishment: false });
  const hidden = await world('r4-cascade-fields-copy', { position: false, establishment: false });
  await addCascadePosition(hidden, 'copy');
  hide(absent.w, 'positionItems');
  hide(hidden.w, 'positionItems');
  const fields = [
    'stopDate',
    'enabled',
    'establishedOn',
    'displayOrder',
    'levelTypeId',
    'minLevelId',
    'maxLevelId',
    'minGradeId',
    'maxGradeId',
    'sequenceId',
    'professionalLineId',
    'isKey',
    'isConfidential',
    'responsibilities',
    'requirements',
    'standardPositionId',
  ];
  for (const field of fields) {
    for (const x of [absent, hidden]) x.w.access.deniedFields.add(field);
    const [left, right] = await Promise.all([
      absent.w.deleteItem(absent.w.view.id, absent.orgItemId),
      hidden.w.deleteItem(hidden.w.view.id, hidden.orgItemId),
    ]);
    expect(left.status, field).toBe(403);
    expect(right.status, field).toBe(403);
    expect(await left.text(), field).toBe(await right.text());
    for (const x of [absent, hidden]) x.w.access.deniedFields.delete(field);
  }
  const permitted = await hidden.w.deleteItem(hidden.w.view.id, hidden.orgItemId);
  expect(permitted.status, await permitted.clone().text()).toBe(200);
  expect(await count(hidden, 'org_adjustment_position_items')).toBe(0);
}, 60_000);

it('第 4 轮 P2-3 仅撤申请单编辑按钮：有无隐藏职位引用的删除 403 正文逐字节相同', async () => {
  const absent = await world('r4-cascade-button-none', { position: false, establishment: false });
  const hidden = await world('r4-cascade-button-ref', { position: true, establishment: false });
  const results = [];
  for (const x of [absent, hidden]) {
    hide(x.w, 'positionItems');
    x.w.access.deniedButtons.add('EditAdjustOrgDetailBtn');
    const res = await x.w.deleteItem(x.w.view.id, x.orgItemId);
    results.push({ status: res.status, text: await res.text() });
  }
  expect(results[1]!.status).toBe(403);
  expect(results[0]).toEqual(results[1]);
});
