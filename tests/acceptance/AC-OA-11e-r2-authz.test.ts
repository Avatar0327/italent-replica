/**
 * BE-11e 第 2 轮授权类返工（DEC-1016 自检）：P1-2 提交 / 重提 / 重放走同一份提交授权（含编制写权）、P1-3 改绑本单新增组织
 * 判 orgId 字段写权、P2-2 E3 回执只列当前读授权下可读的对象且不带隐藏数量、P2-3 审批编辑两条拒绝同信封与删组织行的出口。
 * 第 3 轮（DEC-1144）：先授权再判重 / 存在性——批量编辑判重（①）、E3 只看可读对象（②）、删组织行不因隐藏引用改变出口（④）、
 * （⑦ 路由 7 不公开无权编制对象的校验原因，DEC-1149 移入 BE-11e-2。）
 */
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { countingDb, estWorld, EST, type EstWorld } from './AC-OA-11e-support.js';
import { BASE, bodyOf, expectError, only } from './AC-OA-head-support.js';
import { resultRows } from './AC-ORG-people-support.js';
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

/**
 * 响应的状态码与整段文本。点名的 ID（各夹具各自随机、却是被比较对象的那几个）换成名字；
 * 其余各夹具独有的随机 UUID 按出现顺序编号，保留“哪几处是同一个 ID”的结构，不再全部换成同一占位。
 */
async function outcome(res: Response, ids: Record<string, string> = {}) {
  const seen = new Map<string, string>();
  const named = Object.entries(ids).reduce(
    (text, [name, id]) => text.replaceAll(id, `<${name}>`),
    await res.clone().text(),
  );
  const text = named
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
      if (!seen.has(id)) seen.set(id, `<id${seen.size + 1}>`);
      return seen.get(id)!;
    })
    .replace(/"revision":\d+/g, '"revision":0')
    .replace(/组织调整[0-9a-f]{12}/g, '<subject>');
  return { status: res.status, text };
}

it('第 3 轮② E3：没有编制对象查看权时，只有隐藏后续版本与没有后续版本，提交结果相同（均不拦）', async () => {
  const hidden = await laterVersions('r3-e3-noview-hidden', ['src', 'sub']);
  const none = await laterVersions('r3-e3-noview-none', []);
  hidden.w.access.establishmentViewDenied = true;
  none.w.access.establishmentViewDenied = true;
  const [shown, absent] = [await hidden.w.submit(hidden.w.view.id), await none.w.submit(none.w.view.id)];
  expect(shown.status, await shown.clone().text()).toBe(200);
  expect(await outcome(shown, { view: hidden.w.view.id })).toEqual(await outcome(absent, { view: none.w.view.id }));
});

it('第 3 轮② E3：对象在编制数据范围外时，只有隐藏后续版本与没有后续版本，提交结果相同', async () => {
  const hidden = await laterVersions('r3-e3-scope-hidden', ['src', 'sub']);
  const none = await laterVersions('r3-e3-scope-none', []);
  hidden.w.access.establishment = only(hidden.w.b);
  none.w.access.establishment = only(none.w.b);
  const [shown, absent] = [await hidden.w.submit(hidden.w.view.id), await none.w.submit(none.w.view.id)];
  expect(shown.status, await shown.clone().text()).toBe(200);
  expect(await outcome(shown, { view: hidden.w.view.id })).toEqual(await outcome(absent, { view: none.w.view.id }));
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

it('P2-3 删组织行：引用的编制行看得见 → 409 带行 ID 与分区', async () => {
  const shown = await referenced('r2-delete-shown');
  const res = await shown.w.deleteItem(shown.w.view.id, shown.orgItemId);
  await expectError(res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_REFERENCED');
  expect((await bodyOf(res)).error?.details).toMatchObject({ itemId: shown.row, section: 'establishment' });
});

/** 第 3 轮④：同单新增组织 + 编制分区被遮蔽（EST_FIELDS）+ 可选的引用行；调动行 ID 随夹具生成，对照时只点名换成 <transfer>。 */
async function deleteMasked(label: string, refs: { establishment: boolean; transfer: boolean }) {
  const transferRow = randomUUID();
  const w = await estWorld(testDb().db, label);
  const orgItemId = (await w.item(w.view.id, newOrg(w.a, { code: `EST-${randomUUID()}` }))).items[0]!.id;
  const estRow = refs.establishment ? await w.estAdd({ operation: 1, orgItemId, delta: 3 }) : null;
  if (refs.transfer)
    await w.seed(w.view.id, await w.staff(w.a), { id: transferRow, departmentId: null, departmentItemId: orgItemId });
  for (const field of EST_FIELDS) w.access.hiddenFields.add(field);
  return { w, orgItemId, estRow, transferRow, res: await w.deleteItem(w.view.id, orgItemId) };
}

/** 级联删除编制行写下的审计：对象 ID、动作与 before / after 的关键字段。 */
async function deleteAudits(w: EstWorld, rowId: string) {
  return w.inTenant(async (tx) =>
    resultRows<{ action: string; before: { id?: string; orgItemId?: string } | null; after: unknown }>(
      await tx.execute(sql`SELECT action, "before", "after" FROM audit_events
        WHERE object_type = 'org-adjustment-item' AND object_id = ${rowId} AND action LIKE '%.delete'`),
    ),
  );
}

it('第 3 轮④ 删组织行：隐藏编制引用存在与否出口相同（均 200），且不留悬空编制行', async () => {
  const withRef = await deleteMasked('r3-delete-hidden-ref', { establishment: true, transfer: false });
  const without = await deleteMasked('r3-delete-no-ref', { establishment: false, transfer: false });
  expect(withRef.res.status, await withRef.res.clone().text()).toBe(200);
  expect(
    await outcome(withRef.res, { view: withRef.w.view.id, org: withRef.orgItemId, transfer: withRef.transferRow }),
  ).toEqual(
    await outcome(without.res, { view: without.w.view.id, org: without.orgItemId, transfer: without.transferRow }),
  );
  expect(await withRef.w.estRows()).toEqual([]);
  const [audit, ...rest] = await deleteAudits(withRef.w, withRef.estRow!);
  expect(rest).toEqual([]);
  expect(audit).toMatchObject({
    action: 'org-adjustment.item.delete',
    before: { id: withRef.estRow, orgItemId: withRef.orgItemId },
    after: null,
  });
});

it('第 3 轮④ 删组织行：另有可见调动引用时，隐藏编制引用不改变 409 回执（行 ID 与分区）', async () => {
  const withRef = await deleteMasked('r3-delete-transfer-hidden', { establishment: true, transfer: true });
  const without = await deleteMasked('r3-delete-transfer-only', { establishment: false, transfer: true });
  await expectError(withRef.res, 409, 'CONFLICT', 'ORG_ADJUSTMENT_ITEM_REFERENCED');
  expect((await bodyOf(withRef.res)).error?.details).toMatchObject({
    itemId: withRef.transferRow,
    section: 'transfer',
  });
  expect(
    await outcome(withRef.res, { view: withRef.w.view.id, org: withRef.orgItemId, transfer: withRef.transferRow }),
  ).toEqual(
    await outcome(without.res, { view: without.w.view.id, org: without.orgItemId, transfer: without.transferRow }),
  );
  expect(await withRef.w.estRows()).toHaveLength(1);
  expect(await deleteAudits(withRef.w, withRef.estRow!)).toEqual([]);
});

it('第 3 轮① 审批批量编辑：范围外的行借“重复”不得被确认，与陌生 ID 的完整响应逐字节相同', async () => {
  const nodes = oaNodes([{ editableFields: ['establishmentItems.orgId'] }]);
  const w = await estWorld(testDb().db, 'r3-edit-duplicate', {}, { nodes });
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  const rows = [
    await w.estAdd({ operation: 2, orgId: w.a, delta: 1 }),
    await w.estAdd({ operation: 2, orgId: w.b, delta: 1 }),
  ];
  await w.submitted(w.view.id);
  w.access.establishment = only(w.a);
  const before = await w.estRows();
  const edit = (second: string) =>
    w.act(w.view.id, w.hrbp, 'edit', {
      fields: {
        'establishmentItems.orgId': [
          { itemId: rows[0]!, value: w.a },
          { itemId: second, value: w.a },
        ],
      },
    });
  const hidden = await edit(rows[1]!);
  const missing = await edit(randomUUID());
  await expectError(hidden, 400, 'VALIDATION_FAILED');
  expect(await outcome(hidden)).toEqual(await outcome(missing));
  expect(await w.estRows()).toEqual(before);
});

/** 审批人（只看得见 A 的编制）对两行编制明细各给一次 delta 编辑；第二行可以是范围外真实行或陌生 ID。 */
function editTwo(w: EstWorld, first: string, second: string) {
  return w.act(w.view.id, w.hrbp, 'edit', {
    fields: {
      'establishmentItems.delta': [
        { itemId: first, value: 2 },
        { itemId: second, value: 2 },
      ],
    },
  });
}

it('第 4 轮① 审批批量编辑：首行范围内但缺 localCapacity 写权，第二行为范围外真实行与陌生 ID，响应原文相同', async () => {
  const { w, rows } = await approvalEditWorld('r4-edit-mixed-denied');
  w.access.establishment = only(w.a);
  w.access.deniedFields.add('localCapacity');
  const before = await w.estRows();
  const hidden = await editTwo(w, rows[0]!, rows[1]!);
  const missing = await editTwo(w, rows[0]!, randomUUID());
  await expectError(hidden, 400, 'VALIDATION_FAILED');
  expect({ status: hidden.status, text: await hidden.text() }).toEqual({
    status: missing.status,
    text: await missing.text(),
  });
  expect(await w.estRows()).toEqual(before);
});

it('第 4 轮① 审批批量编辑：同一行同时给两种组织引用，范围外真实行与陌生行响应原文相同', async () => {
  const nodes = oaNodes([{ editableFields: ['establishmentItems.orgId'] }]);
  const w = await estWorld(testDb().db, 'r4-edit-both-refs', {}, { nodes });
  await w.capacity(w.a, 5);
  await w.capacity(w.b, 5);
  const hiddenRow = await w.estAdd({ operation: 2, orgId: w.b, delta: 1 });
  await w.submitted(w.view.id);
  w.access.establishment = only(w.a);
  const before = await w.estRows();
  const ref = randomUUID();
  const both = (itemId: string) =>
    w.act(w.view.id, w.hrbp, 'edit', {
      fields: {
        'establishmentItems.orgId': [
          { itemId, value: w.a },
          { itemId, value: { itemRef: ref } },
        ],
      },
    });
  const hidden = await both(hiddenRow);
  const missing = await both(randomUUID());
  await expectError(hidden, 400, 'VALIDATION_FAILED');
  expect((await bodyOf(hidden)).error?.details).toMatchObject({ fields: { orgId: '只能选择一个组织' } });
  expect({ status: hidden.status, text: await hidden.text() }).toEqual({
    status: missing.status,
    text: await missing.text(),
  });
  expect(await w.estRows()).toEqual(before);
});

/** 本单新增组织 X 挂在 A 下并带新建编制行；审批人组织都可改、编制范围由用例给，节点允许改上级与编制增量。 */
async function reparentWorld(label: string) {
  const nodes = oaNodes([{ editableFields: ['orgItems.parentOrgId', 'establishmentItems.delta'] }]);
  const w = await estWorld(testDb().db, label, {}, { nodes });
  const orgItem = (await w.item(w.view.id, newOrg(w.a, { code: `EST-${randomUUID()}` }))).items[0]!.id;
  const row = await w.estAdd({ operation: 1, orgItemId: orgItem, delta: 3 });
  await w.submitted(w.view.id);
  const editBoth = () =>
    w.act(w.view.id, w.hrbp, 'edit', {
      fields: {
        'orgItems.parentOrgId': [{ itemId: orgItem, value: w.b }],
        'establishmentItems.delta': [{ itemId: row, value: 4 }],
      },
    });
  const snapshot = async () => ({
    org: await w.rows(w.view.id),
    est: await w.estRows(),
    stored: await w.stored(w.view.id),
    audits: await w.inTenant(async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT count(*)::int AS n FROM audit_events WHERE object_type LIKE 'org-adjustment%'`),
      ),
    ),
  });
  return { w, orgItem, row, editBoth, snapshot };
}

it('第 5 轮 审批批量编辑：把新增组织的上级改到编制范围外的 B，同批改编制增量 → 同一 400，两项都不落库', async () => {
  const { w, editBoth, snapshot } = await reparentWorld('r5-reparent-denied');
  w.access.establishment = only(w.a);
  const before = await snapshot();
  const res = await editBoth();
  await expectError(res, 400, 'VALIDATION_FAILED');
  expect((await bodyOf(res)).error?.details).toMatchObject({
    fields: { establishmentItems: '组织调整明细不存在或不能单独修改' },
  });
  expect(await snapshot()).toEqual(before);
});

it('第 5 轮 审批批量编辑：B 也在编制范围内 → 同批成功，上级与编制增量都落库', async () => {
  const { w, orgItem, row, editBoth } = await reparentWorld('r5-reparent-allowed');
  w.access.establishment = only(w.a, w.b);
  const res = await editBoth();
  expect(res.status, await res.clone().text()).toBe(200);
  expect((await w.rows(w.view.id)).find((item) => item.id === orgItem)).toMatchObject({ parent_org_id: w.b });
  expect((await w.estRows()).find((item) => item.id === row)).toMatchObject({ delta: 4 });
});

/** A 下新增 Y（带新建编制行）、B 下新增 X（可带编制行）；编制范围只含 A，同次把 X 移到 A 并把 Y 的编制行改绑到 X。 */
async function rebindWorld(label: string, targetHasRow: boolean) {
  const nodes = oaNodes([{ editableFields: ['orgItems.parentOrgId', 'establishmentItems.orgId'] }]);
  const counter = countingDb(testDb().db);
  const w = await estWorld(counter.db, label, {}, { nodes });
  const orgOf = async (parent: string) =>
    (await w.item(w.view.id, newOrg(parent, { code: `EST-${randomUUID()}` }))).items[0]!.id;
  const [y, x] = [await orgOf(w.a), await orgOf(w.b)];
  const row = await w.estAdd({ operation: 1, orgItemId: y, delta: 3 });
  if (targetHasRow) await w.estAdd({ operation: 1, orgItemId: x, delta: 2 });
  await w.submitted(w.view.id);
  w.access.establishment = only(w.a);
  /** 改绑列直接读库：不吞查询错误，查不到就让用例失败。 */
  const bound = () =>
    w.inTenant(async (tx) =>
      resultRows<{ id: string; org_item_id: string | null }>(
        await tx.execute(sql`SELECT id, org_item_id FROM org_adjustment_establishment_items
          WHERE adjustment_id = ${w.view.id} ORDER BY seq`),
      ),
    );
  const before = {
    org: await w.rows(w.view.id),
    est: await w.estRows(),
    bound: await bound(),
    stored: await w.stored(w.view.id),
    audits: await w.inTenant(async (tx) =>
      resultRows(
        await tx.execute(sql`SELECT count(*)::int AS n FROM audit_events WHERE object_type LIKE 'org-adjustment%'`),
      ),
    ),
  };
  const edit = async () => {
    counter.reset();
    const res = await w.act(w.view.id, w.hrbp, 'edit', {
      fields: {
        'orgItems.parentOrgId': [{ itemId: x, value: w.a }],
        'establishmentItems.orgId': [{ itemId: row, value: { itemRef: x } }],
      },
    });
    return { status: res.status, text: await res.text(), statements: counter.count() };
  };
  return { w, x, y, row, edit, bound, before };
}

it('第 6 轮 审批批量编辑：同批把改绑目标 X 从范围外的 B 移到 A 并改绑，X 有无编制行 → 同一 400，不落库', async () => {
  const [withRow, without] = [
    await rebindWorld('r6-rebind-target-row', true),
    await rebindWorld('r6-rebind-target-none', false),
  ];
  // 第 7 轮：状态码与响应原文逐字比较（不经替换），拒绝路径的查询语句条数也不随 X 有无编制行而变（DEC-1143②）
  const [shown, absent] = [await withRow.edit(), await without.edit()];
  expect(shown.status, shown.text).toBe(400);
  expect(JSON.parse(shown.text).error?.code).toBe('VALIDATION_FAILED');
  expect(JSON.parse(shown.text).error?.details).toMatchObject({
    fields: { establishmentItems: '组织调整明细不存在或不能单独修改' },
  });
  expect(shown).toEqual(absent);
  for (const c of [withRow, without]) {
    expect((await c.bound()).find((item) => item.id === c.row)?.org_item_id).toBe(c.y);
    expect({
      org: await c.w.rows(c.w.view.id),
      est: await c.w.estRows(),
      bound: await c.bound(),
      stored: await c.w.stored(c.w.view.id),
      audits: await c.w.inTenant(async (tx) =>
        resultRows(
          await tx.execute(sql`SELECT count(*)::int AS n FROM audit_events WHERE object_type LIKE 'org-adjustment%'`),
        ),
      ),
    }).toEqual(c.before);
  }
});

/** 范围外的真实编制行与不存在的行：同一请求各发一次，返回状态码、响应原文与语句条数（含 Drizzle 构造器查询）。 */
async function rejectionPair(label: string, withCreatorScope: boolean) {
  const counter = countingDb(testDb().db);
  const nodes = oaNodes([{ editableFields: ['establishmentItems.delta'] }]);
  const w = await estWorld(counter.db, label, {}, { nodes });
  const x = (await w.item(w.view.id, newOrg(w.b, { code: `EST-${randomUUID()}` }))).items[0]!.id;
  const hiddenRow = await w.estAdd({ operation: 1, orgItemId: x, delta: 2 });
  await w.submitted(w.view.id);
  w.access.establishment = only(w.a);
  // 组织对象范围含“本人创建”规则：每个被检查的组织要查一次创建人元数据（审查第 7 轮 P2-1）
  if (withCreatorScope) {
    const base = only(w.a, w.b, w.view.approvalSubjectOrgId);
    const creator = { dimension: 'using_user' as const, orgIds: [], personIds: [], creatorId: w.hrbp.userId };
    w.access.org = { ...base, terms: [...base.terms!, creator] };
  }
  const before = await w.estRows();
  const measured = async (itemId: string) => {
    counter.reset();
    const res = await w.act(w.view.id, w.hrbp, 'edit', {
      fields: { 'establishmentItems.delta': [{ itemId, value: 4 }] },
    });
    return { status: res.status, text: await res.text(), statements: counter.count() };
  };
  await measured(randomUUID()); // 预热：两次度量都在同一缓存状态下
  const [shown, absent] = [await measured(hiddenRow), await measured(randomUUID())];
  expect(shown.status, shown.text).toBe(400);
  expect(JSON.parse(shown.text).error?.code).toBe('VALIDATION_FAILED');
  expect(await w.estRows()).toEqual(before);
  return { shown, absent };
}

it('第 7 轮 审批批量编辑：范围外的真实编制行与不存在的行 → 同一 400、响应原文相同、查询语句条数相同', async () => {
  const { shown, absent } = await rejectionPair('r7-reject-statements', false);
  expect(shown).toEqual(absent);
});

it('第 8 轮 组织对象范围含“本人创建”：范围外的真实编制行与不存在的行 → 查询语句条数（含创建人元数据查询）相同', async () => {
  const { shown, absent } = await rejectionPair('r8-reject-creator-scope', true);
  expect(shown).toEqual(absent);
});

it('第 8 轮 只改组织字段（无编制行改动）：不解析编制对象范围，编制范围解析失败也能保存', async () => {
  const nodes = oaNodes([{ editableFields: ['orgItems.name'] }]);
  const w = await estWorld(testDb().db, 'r8-org-only', {}, { nodes });
  const itemId = (await w.item(w.view.id, newOrg(w.a, { code: `EST-${randomUUID()}` }))).items[0]!.id;
  await w.submitted(w.view.id);
  // 编制对象无查看权，且其范围解析会 413（如 HRBP 关联组织超过 200 个）：只改组织名称不该碰它
  w.access.establishmentViewDenied = true;
  Object.defineProperty(w.access, 'establishment', {
    get() {
      throw new AppError('PAYLOAD_TOO_LARGE', '范围根节点最多 200 条');
    },
  });
  const res = await w.act(w.view.id, w.hrbp, 'edit', { fields: { 'orgItems.name': [{ itemId, value: 'R8-改名' }] } });
  expect(res.status, await res.clone().text()).toBe(200);
});
