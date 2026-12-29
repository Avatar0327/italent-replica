/** AC-OA-08 / 15 / 35 / 39 / 42，DEC-1566：同键复核首次引用，业务行只通过各入口原有的当前行检查。 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { addDays, ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { partTimeNotFound } from '../../apps/api/src/modules/employment/part-time/read.js';
import { applyPartTimeItem } from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { deactivationWorld, type DeactivationWorld } from './AC-OA-33-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { ALL, BASE, only } from './AC-OA-head-support.js';
import { newOrg, rename } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

const testDb = useTestDb();
const routes = ['submit', 'rebase', 'single', 'resubmit', 'edit'] as const;
type Route = (typeof routes)[number];
const dept = 'partTimeItems.departmentId';
const position = 'partTimeItems.positionId';
const end = 'partTimeItems.endDate';
const parent = 'orgItems.parentOrgId';
const owner = 'positionItems.orgId';
const cell = (itemId: string, value: unknown) => [{ itemId, value }];
const absent = (message: string) => ({ error: { code: 'NOT_FOUND', message } });
const adjustmentMissing = absent('组织调整申请不存在');
const rowMissing = absent('组织调整明细不存在');
const { code, message, details } = partTimeNotFound();
const editMissing = { error: { code, message, details } };

async function success(response: Response, status = 200) {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as Record<string, unknown>;
}

async function result(response: Response) {
  return [response.status, await response.json()];
}

// 片 5 前不挂载兼职增删路由。只有造行、删行用同租户写服务，五种命令和重放均走 HTTP。
async function partTime(w: DeactivationWorld, input: object, itemId: string | null = null) {
  const { id } = w.view;
  const ctx = { ...w.jobContext(), expectedRevision: await w.revisionOf(id) };
  const applied = await w.inTenant((tx) =>
    applyPartTimeItem(tx, w, ctx, { id, itemId, input, operation: itemId ? 'delete' : 'add' }),
  );
  expect(applied.status).toBe(itemId ? 200 : 201);
  return itemId ?? (applied.body as { change: { after: { id: string } } }).change.after.id;
}

async function fixture(kind: 'department' | 'position' | 'both' | 'new', viaOrg = false, db = testDb().db) {
  const editableFields = [dept, position, end, parent, owner];
  const nodes = oaNodes([{ editableFields }]);
  const w = await deactivationWorld(db, 'f773b', { nodes });
  const { id, effectiveDate } = w.view;
  const org = (await w.item(id, newOrg(kind === 'position' ? w.a : w.src))).items[0]!.id;
  const path = `${BASE}/${id}/position-items`;
  // 单验职位引用时，首次的 src 只通过上级职位可达，收回它不会同时收回兼职部门。
  const parentOrg = kind === 'both' ? w.sub : w.src;
  const parentPositionId =
    kind === 'both' || kind === 'position' ? (await w.position(parentOrg, '合成上级职位')).id : undefined;
  const orgId = kind === 'new' ? w.src : w.a;
  const target = viaOrg || kind === 'both' ? { orgItemId: org } : { orgId };
  const body = { adjustType: 1, name: '合成明细职位', postId: w.post.id, parentPositionId, ...target };
  const made = await success(await w.call('POST', path, { ifMatch: await w.revisionOf(id), body }), 201);
  const pos = (made.items as { id: string }[])[0]!.id;
  const pt = await partTime(w, {
    operation: 1,
    employeeId: await w.staff(w.a),
    ...(kind === 'department' || kind === 'both' ? { departmentItemId: org } : { departmentId: w.a }),
    ...((kind === 'position' || kind === 'both') && { positionItemId: pos }),
  });
  const change = { [end]: cell(pt, addDays(effectiveDate, 3)) };
  const move =
    kind === 'position' ? { [owner]: cell(pos, w.sub), [dept]: cell(pt, w.sub) } : { [parent]: cell(org, w.sub) };
  const scope = (allowed: string) => {
    w.access.org = only(w.subject, w.a, w.b, allowed);
  };
  return { w, id, org, pos, pt, path, move, change, scope, parentPositionId };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function run(f: Fixture, route: Route, fields: object = f.change) {
  const { w, id, pt } = f;
  const edit = route === 'edit';
  const user = edit ? w.hrbp.userId : w.hr.id;
  if (edit || route === 'resubmit') await w.submitted(id);
  if (route === 'resubmit') await w.acted(id, w.hrbp, 'reject');
  const instance = edit || route === 'resubmit' ? await w.instance(id) : undefined;
  const task = instance?.tasks.find((t) => t.status === 'pending');
  const suffix = route === 'single' ? `items/partTime/${pt}/rebase` : route;
  let path = `${BASE}/${id}/${suffix}`;
  if (edit) path = `/api/tenant/approval/tasks/${task!.id}/edit`;
  else if (instance) path = `/api/tenant/approval/instances/${instance.id}/resubmit`;
  const key = randomUUID();
  const ifMatch = instance?.revision ?? (await w.revisionOf(id));
  const body = edit ? { fields } : {};
  const send = (idempotencyKey = key) => w.call('POST', path, { ifMatch, idempotencyKey, body }, user);
  const first = await success(await send());
  const summary = () => w.call('GET', `/api/tenant/commands/${key}/result`, {}, user).then((res) => success(res));
  const stored = () =>
    w.inTenant(
      async (tx) =>
        resultRows<{ body: unknown }>(
          await tx.execute(sql`SELECT response_body AS body FROM command_ledger WHERE command_id=${key}`),
        )[0]!.body,
    );
  const incomplete = async (path: string) => {
    const bad = randomUUID();
    await w.inTenant((tx) =>
      tx.execute(sql`INSERT INTO command_ledger (tenant_id,command_id,request_hash,response_status,response_body)
        SELECT tenant_id,${bad},request_hash,response_status,response_body #- ${'{' + path + '}'}::text[]
        FROM command_ledger WHERE command_id=${key}`),
    );
    const wholeMissing = route === 'single' ? rowMissing : adjustmentMissing;
    const missing = edit ? editMissing : wholeMissing;
    expect(await result(await send(bad)), path).toEqual([404, missing]);
  };
  return { key, send, first, summary, stored, incomplete };
}

for (const kind of ['department', 'position'] as const) {
  it.each(routes)(`DEC-1566 b1/b2/b4 %s ${kind} 改挂后分别保留首次和当前范围`, async (route) => {
    const f = await fixture(kind);
    const { w, id, pt, path, pos, org, scope } = f;
    const { send, first, stored } = await run(f, route);
    const original = await stored();
    if (route === 'submit') await success(await w.withdraw(id));
    if (route === 'resubmit') await w.acted(id, w.hrbp, 'reject');
    if (route === 'edit') await success(await w.act(id, w.hrbp, 'edit', { fields: f.move }));
    else if (kind === 'department') await success(await w.patchItem(id, org, { parent: { orgId: w.sub } }));
    else {
      await w.editPosition(f.parentPositionId!, { orgId: w.sub, effectiveDate: w.view.effectiveDate });
      await success(
        await w.call('PATCH', `${path}/${pos}`, { ifMatch: await w.revisionOf(id), body: { orgId: w.sub } }),
      );
    }

    const whole = route !== 'single' && route !== 'edit';
    if (whole) {
      // 整单仍判当前行。改挂后当前行不可见须拒绝，移除后才能单独验证首次引用不会误拒。
      scope(w.src);
      expect((await send()).status).toBe(404);
      scope(w.sub);
      expect((await send()).status).toBe(404);
      w.access.org = ALL;
      await partTime(w, {}, pt);
      await success(await w.call('DELETE', `${path}/${pos}`, { ifMatch: await w.revisionOf(id) }));
      await success(await w.deleteItem(id, org));
    }
    const before = await w.stored(id);
    scope(w.src);
    const retained = await send();
    scope(w.sub);
    const lost = await send();
    expect([retained.status, lost.status]).toEqual([200, 404]);
    if (route === 'single' || route === 'submit' || route === 'rebase') expect(await retained.json()).toEqual(first);
    if (!whole) expect(await lost.json()).toEqual(route === 'edit' ? editMissing : rowMissing);
    expect(await w.stored(id)).toEqual(before);
    expect(await stored()).toEqual(original);
  });

  it(`DEC-1566 b3 ${kind} 审批中同批新引用、改挂，单独撤销编辑前范围`, async () => {
    const f = await fixture('new', true);
    const { w, pt, org, pos, move, scope } = f;
    const attach = {
      [dept]: cell(pt, { itemRef: org }),
      ...(kind === 'position' && { [position]: cell(pt, { itemRef: pos }) }),
    };
    const { send, incomplete } = await run(f, 'edit', { ...attach, ...move });
    await success(await send());
    scope(w.sub);
    expect(await result(await send())).toEqual([404, editMissing]);
    w.access.org = ALL;
    await incomplete('editRecords,0,previewRefs');
  });
}

it.each(routes)('DEC-1566 b5 %s 缺引用、锚点少一条或行标识缺失，与已有缺依据错误一致', async (route) => {
  const f = await fixture('both');
  const { incomplete } = await run(f, route);
  const prefixes =
    route === 'edit' ? ['editRecords,0,beforeRefs', 'editRecords,0,afterRefs'] : ['partTime,entries,0,refs'];
  for (const prefix of prefixes) {
    for (const key of ['rowId', 'department', 'department,id', 'position,id', 'position,anchors,1', 'position,count']) {
      await incomplete(`${prefix},${key}`);
    }
    await incomplete(prefix);
  }
});

it.each(routes)('DEC-1566 b6 %s 职位归属与上级组织都入台账，首次、重放、命令回查均不外传依据', async (route) => {
  const f = await fixture('both');
  const { w, pt, pos, org } = f;
  const { first, send, summary, stored } = await run(f, route);
  const receipt = await summary();
  expect(receipt).toMatchObject({ status: 'succeeded', httpStatus: 200 });
  for (const body of [first, await success(await send()), receipt]) {
    expect(JSON.stringify(body)).not.toMatch(
      /"(editRecords|partTime|refs|beforeRefs|afterRefs|previewRefs|anchors|basis|sourceOrg)":/,
    );
  }
  const refs = {
    rowId: pt,
    department: { id: org, anchors: [w.src], count: 1 },
    position: { id: pos, anchors: [w.src, w.sub], count: 2 },
  };
  expect(await stored()).toMatchObject(
    route === 'edit'
      ? { editRecords: [{ beforeRefs: refs, afterRefs: refs, previewRefs: null }] }
      : { partTime: { entries: [{ refs }] } },
  );
  for (const section of ['positionItems', 'orgItems'] as const) {
    w.access.hiddenFields = new Set(ORG_ADJUSTMENT_SECTION_FIELDS[section]);
    if (section === 'orgItems' && route !== 'edit') {
      // DEC-1573：重提成功后按现权重读审批详情，只允许这三个组织字段消失。
      const expected = route === 'resubmit' ? structuredClone(first) : first;
      if (route === 'resubmit') {
        const { values } = expected.form as { values: Record<string, unknown> };
        for (const key of ['orgItems.adjustType', 'orgItems.name', 'orgItems.parentOrgId']) {
          expect(first).toHaveProperty(['form', 'values', key]);
          delete values[key];
        }
      }
      const replay = await success(await send());
      expect(JSON.stringify(replay)).not.toMatch(
        /"(editRecords|partTime|refs|beforeRefs|afterRefs|previewRefs|anchors|basis|sourceOrg)":/,
      );
      if (route === 'resubmit') {
        expect(replay).toStrictEqual(expected);
        expect(JSON.stringify(replay)).not.toMatch(/"orgItems\.[^"]*":/);
        continue;
      }
      expect(replay).toStrictEqual(first);
      continue;
    }
    expect((await send()).status, section).toBe(404);
  }
});

it('DEC-1566 b2 单行刷新按复制职位的来源、基线、目标和上级组织复核，不跟随之后的正式职位版本', async () => {
  const f = await fixture('new');
  const { w, id, pt, path } = f;
  const source = await w.position(w.src, '合成复制来源');
  const parentPositionId = (await w.position(w.sub, '合成上级')).id;
  const body = { adjustType: 4, sourcePositionId: source.id, orgId: w.b, parentPositionId };
  const made = await success(await w.call('POST', path, { ifMatch: await w.revisionOf(id), body }), 201);
  const positionItemId = (made.items as { id: string }[])[0]!.id;
  const ctx = { ...w.jobContext(), expectedRevision: await w.revisionOf(id) };
  await w.inTenant((tx) =>
    applyPartTimeItem(tx, w, ctx, { id, operation: 'patch', itemId: pt, input: { departmentId: w.b, positionItemId } }),
  );
  const { send, stored } = await run(f, 'single');
  await w.editPosition(parentPositionId, { orgId: w.a });
  await success(await send());
  f.scope(w.src);
  expect(await result(await send())).toEqual([404, rowMissing]);
  const position = { id: positionItemId, anchors: [w.src, w.src, w.b, w.sub], count: 4 };
  expect(await stored()).toMatchObject({ partTime: { entries: [{ refs: { position } }] } });
});

it.each(['name', 'orgItems.name'])('DEC-1566 b7 撤回删两行，调动目标范围先于 %s 写权', async (field) => {
  const w = await transferWorld(testDb().db, 'f773b-order');
  const renamed = await w.org('合成改名组织', w.a);
  const target = await w.org('合成调入组织', w.a);
  const { id, itemId } = await w.draft(rename(renamed));
  const body = w.transferBody(await w.staff(w.a), { orgId: target }, { reasonCode: 'lateral' });
  const transferId = (await w.transfer(id, body)).items[0]!.id;
  const key = randomUUID();
  const ifMatch = await w.revisionOf(id);
  const send = (idempotencyKey = key) => w.call('POST', `${BASE}/${id}/submit`, { ifMatch, idempotencyKey, body: {} });
  const revoke = () => {
    w.access.org = only(w.subject, w.a, w.b, renamed);
    w.access.deniedFields.add(field);
  };
  revoke();
  const denied = await result(await send(randomUUID()));
  expect(denied).toEqual([404, absent('组织不存在')]);
  w.access.org = ALL;
  w.access.deniedFields.clear();
  const first = await success(await send());
  await success(await w.withdraw(id));
  await success(await w.deleteTransfer(id, transferId));
  await success(await w.deleteItem(id, itemId));
  expect(await success(await send())).toEqual(first);
  revoke();
  expect(await result(await send())).toEqual(denied);
});

it('DEC-1566 b7 组织首次范围先于兼职写权，保留范围时仍查兼职写权', async () => {
  const f = await fixture('new');
  const { w, id, org, pt } = f;
  const { send } = await run(f, 'submit');
  await success(await w.withdraw(id));
  await partTime(w, {}, pt);
  await success(await w.deleteItem(id, org));
  await success(await w.call('DELETE', `${f.path}/${f.pos}`, { ifMatch: await w.revisionOf(id) }));
  w.access.deniedFields.add(end);
  expect((await send()).status).toBe(403);
  f.scope(w.sub);
  expect(await result(await send())).toEqual([404, adjustmentMissing]);
});

it('DEC-1566 b2 审批编辑取消职位后再改挂旧职位，仍须复核旧侧首次组织', async () => {
  const f = await fixture('position');
  const { w, id, pt, move } = f;
  const { send } = await run(f, 'edit', { [position]: cell(pt, null) });
  await success(await w.act(id, w.hrbp, 'edit', { fields: move }));
  f.scope(w.sub);
  expect(await result(await send())).toEqual([404, editMissing]);
});

it('DEC-1566 b6 整单刷新取持锁判权的上级职位组织，不能存命令前快照', async () => {
  const { db } = testDb();
  let afterSnapshot: (() => Promise<void>) | undefined;
  const traced = new Proxy(db, {
    get(target, key, receiver) {
      if (key !== 'transaction') return Reflect.get(target, key, receiver);
      return async (work: (tx: Tx) => Promise<unknown>, config?: Parameters<typeof db.transaction>[1]) => {
        const value = await target.transaction(work, config);
        if (config?.accessMode === 'read only' && config.isolationLevel === 'repeatable read' && afterSnapshot) {
          const move = afterSnapshot;
          afterSnapshot = undefined;
          await move();
        }
        return value;
      };
    },
  });
  const f = await fixture('both', false, traced);
  const { w, parentPositionId } = f;
  afterSnapshot = async () => {
    const moved = await w.editPosition(parentPositionId!, { orgId: w.a });
    expect(moved.orgId).toBe(w.a);
  };
  const { stored, send } = await run(f, 'rebase');
  expect(afterSnapshot).toBeUndefined();
  const position = { anchors: [w.src, w.a], count: 2 };
  expect(await stored()).toMatchObject({ partTime: { entries: [{ refs: { position } }] } });
  f.scope(w.src);
  await success(await send());
});

it.each(['rebase', 'single'] as const)(
  'DEC-1566 F-773b r1 %s 首次已无组织明细查看权，原键原版本仍回首次刷新结果',
  async (route) => {
    const f = await fixture('department');
    const { w, id } = f;
    w.access.hiddenFields = new Set(ORG_ADJUSTMENT_SECTION_FIELDS.orgItems);
    const { key, first, send } = await run(f, route);
    const snapshot = () =>
      w.inTenant(async (tx) =>
        resultRows(
          await tx.execute(sql`
            SELECT to_jsonb(a) AS head, to_jsonb(l) AS ledger,
              (SELECT jsonb_agg(o ORDER BY seq)
               FROM org_adjustment_org_items o WHERE adjustment_id=a.id) AS orgs,
              (SELECT jsonb_agg(p ORDER BY seq)
               FROM org_adjustment_position_items p WHERE adjustment_id=a.id) AS positions,
              (SELECT jsonb_agg(t ORDER BY seq)
               FROM org_adjustment_part_time_items t WHERE adjustment_id=a.id) AS part_times
            FROM org_adjustments a JOIN command_ledger l ON l.tenant_id=a.tenant_id
            WHERE a.id=${id} AND l.command_id=${key}
          `),
        ),
      );
    const before = await snapshot();
    expect(before).toHaveLength(1);
    expect(await result(await send())).toEqual([200, first]);
    expect(await snapshot()).toEqual(before);
  },
);

it.each(['submit', 'resubmit'] as const)(
  'DEC-1566 F-773b r1 %s 隐藏组织明细后，重放与新键同报组织字段写权不足',
  async (route) => {
    const f = await fixture('department');
    const { w, id, org, pt } = f;
    const { send } = await run(f, route);
    if (route === 'submit') await success(await w.withdraw(id));
    else await w.acted(id, w.hrbp, 'reject');

    const revoke = () => {
      w.access.hiddenFields = new Set(ORG_ADJUSTMENT_SECTION_FIELDS.orgItems);
      w.access.deniedFields.add('orgItems.name');
    };
    revoke();
    const fresh = route === 'submit' ? await w.submit(id) : await w.instanceAction(id, 'resubmit');
    const denied = await result(fresh);
    expect(denied).toMatchObject([403, { error: { code: 'FORBIDDEN' } }]);

    // 移除当前行，确保重放的拒绝来自首次记录的写字段。
    w.access.hiddenFields.clear();
    w.access.deniedFields.clear();
    await partTime(w, {}, pt);
    await success(await w.deleteItem(id, org));
    revoke();
    expect(await result(await send())).toEqual(denied);
  },
);

it.each(['submit', 'resubmit'] as const)(
  'DEC-1570 %s 仅收回组织明细查看权，新键首次成功且不返回组织明细',
  async (route) => {
    const { w, id, org } = await fixture('both');
    if (route === 'resubmit') {
      await w.submitted(id);
      await w.acted(id, w.hrbp, 'reject');
    }
    const item = (await w.rows(id)).find((row) => row.id === org)!;
    expect(item.name).toBeTruthy();
    w.access.hiddenByUser.set(w.hr.id, new Set(ORG_ADJUSTMENT_SECTION_FIELDS.orgItems));
    const fresh = route === 'submit' ? await w.submit(id) : await w.instanceAction(id, 'resubmit');
    const body = JSON.stringify(await success(fresh));
    // §4.5：兼职部门的 itemRef 和职位所属组织仍有查看权，检查组织分区自身的字段和行。
    expect(body).not.toMatch(/"orgItems[."]/);
    expect(body).not.toContain(`"itemId":"${org}"`);
    expect(body).not.toContain(`"id":"${org}"`);
    expect(body).not.toContain(item.name);
    expect(body).not.toContain('"parentOrgId"');
  },
);
