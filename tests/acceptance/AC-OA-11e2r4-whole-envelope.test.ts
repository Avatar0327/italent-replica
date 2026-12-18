/** BE-11e-2 第 4 轮 P2-2：节点隐藏组织分区时，两种隐藏问题不改变同一待办的公开信封。 */
import { sql } from '@italent/db';
import { ORG_ADJUSTMENT_SECTION_FIELDS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import type { InstanceView } from './AC-APV-support.js';
import { estWorld, EST } from './AC-OA-11e-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { BASE } from './AC-OA-head-support.js';

const testDb = useTestDb();

it('同意前可见编制基线变化：隐藏组织目标基线变化或新上级停用，409 正文逐字节相同', async () => {
  const nodes = oaNodes([
    { formFields: ORG_ADJUSTMENT_SECTION_FIELDS.establishmentItems, editableFields: [], editMode: 'none' },
  ]);
  const w = await estWorld(testDb().db, 'r4-whole-envelope', {}, { nodes });
  const parent = await w.orgOn('合成新上级', w.b, '2020-01-01');
  const capacity = await w.capacity(w.a, 5);
  const visibleId = await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  const added = await w.item(w.view.id, {
    entry: 'detail.change',
    adjustType: 2,
    targetOrgId: w.src,
    parent: { orgId: parent },
    addEmployment: false,
  });
  const hiddenId = added.items[0]!.id;
  const current = await w.detail(capacity.id);
  const { revision } = (await current.json()) as { revision: number };
  await w.submitted(w.view.id);
  const instance = await w.instance(w.view.id);
  const response = await w.call('GET', `/api/tenant/approval/instances/${instance.id}`, {}, w.hrbp.userId);
  expect(response.status, await response.clone().text()).toBe(200);
  const view = (await response.json()) as InstanceView;
  expect(view.form.values['establishmentItems.delta']).toEqual([{ itemId: visibleId, value: -1 }]);
  expect(view.form.values).not.toHaveProperty('orgItems.targetOrgId');
  const staleCapacity = await w.call('PATCH', `${EST}/capacities/${capacity.id}`, {
    ifMatch: revision,
    body: { effectiveDate: '2026-05-01', localCapacity: 6, inclusiveCapacity: 6 },
  });
  expect(staleCapacity.status, await staleCapacity.clone().text()).toBe(200);
  await w.touchOrg(w.src);
  const staleOrg = await w.act(w.view.id, w.hrbp, 'approve');
  const staleOrgText = await staleOrg.text();

  // 恢复同一目标组织的测试 revision，再停用新上级。单据、待办和可见编制明细均用同一份 ID。
  await w.inTenant((tx) => tx.execute(sql`UPDATE org_objects SET revision = revision - 1 WHERE id = ${w.src}`));
  await w.disable(parent);
  const inactiveParent = await w.act(w.view.id, w.hrbp, 'approve');
  const inactiveText = await inactiveParent.text();

  expect(staleOrg.status, staleOrgText).toBe(409);
  expect(inactiveParent.status, inactiveText).toBe(409);
  expect(staleOrgText).toBe(inactiveText);
  expect(JSON.parse(staleOrgText)).toMatchObject({
    error: {
      details: {
        reason: 'ORG_ADJUSTMENT_BASELINE_CHANGED',
        items: [
          { section: 'establishment', itemId: visibleId, reason: 'ORG_ADJUSTMENT_BASELINE_CHANGED' },
          { reason: 'ORG_ADJUSTMENT_HIDDEN_ROW_INVALID' },
        ],
      },
    },
  });
  for (const id of [hiddenId, w.src, parent]) expect(staleOrgText).not.toContain(id);
  expect(staleOrgText).not.toContain('truncated');
});

const onlyEstablishment = () =>
  oaNodes([{ formFields: ORG_ADJUSTMENT_SECTION_FIELDS.establishmentItems, editableFields: [], editMode: 'none' }]);

it('同意前可见编制基线变化：隐藏调动员工基线变化或调出调整范围，409 正文逐字节相同', async () => {
  const w = await estWorld(testDb().db, 'r4-whole-transfer', {}, { nodes: onlyEstablishment() });
  const employee = await w.staff(w.a);
  const { items } = await w.transfer(w.view.id, w.transferBody(employee, { orgId: w.b }));
  const transfer = items[0]!.id;
  const changeCapacity = await visibleBaseline(w);
  await w.submitted(w.view.id);
  await changeCapacity();
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE employment_employees SET revision = revision + 1 WHERE id = ${employee}`),
  );
  const stale = await w.act(w.view.id, w.hrbp, 'approve');
  const staleText = await stale.text();
  await w.inTenant(async (tx) => {
    await tx.execute(sql`UPDATE employment_employees SET revision = revision - 1 WHERE id = ${employee}`);
    await tx.execute(sql`UPDATE org_adjustment_transfer_items SET department_id = ${w.subject} WHERE id = ${transfer}`);
  });
  const outOfRange = await w.act(w.view.id, w.hrbp, 'approve');
  const outOfRangeText = await outOfRange.text();
  expect(stale.status, staleText).toBe(409);
  expect(outOfRange.status, outOfRangeText).toBe(409);
  expect(staleText).toBe(outOfRangeText);
  expect(staleText).toContain('ORG_ADJUSTMENT_HIDDEN_ROW_INVALID');
  expect(staleText).not.toContain(transfer);
});

it('同意前：同单职位与隐藏调动冲突时，合并到其余隐藏问题；相同可见基线的 409 正文同形', async () => {
  const w = await estWorld(testDb().db, 'r4-whole-moved-reference', {}, { nodes: onlyEstablishment() });
  const position = await w.position(w.b, '合成调动目标职位');
  const employee = await w.staff(w.a);
  const transfer = await w.seed(w.view.id, employee, { departmentId: w.b, positionId: position.id });
  const made = await w.call('POST', `${BASE}/${w.view.id}/position-items`, {
    ifMatch: (await w.stored(w.view.id))!.revision,
    body: { adjustType: 2, targetPositionId: position.id, orgId: w.b, name: '调整后职位名称' },
  });
  expect(made.status, await made.clone().text()).toBe(201);
  const changeCapacity = await visibleBaseline(w);
  await w.submitted(w.view.id);
  await changeCapacity();
  await w.editPosition(position.id, { orgId: w.a });
  const referenced = await w.act(w.view.id, w.hrbp, 'approve');
  const referencedText = await referenced.text();
  await w.inTenant((tx) =>
    tx.execute(sql`UPDATE org_adjustment_transfer_items SET position_id = NULL WHERE id = ${transfer}`),
  );
  const unreferenced = await w.act(w.view.id, w.hrbp, 'approve');
  const unreferencedText = await unreferenced.text();
  expect(referenced.status, referencedText).toBe(409);
  expect(unreferenced.status, unreferencedText).toBe(409);
  expect(referencedText).toBe(unreferencedText);
  expect(referencedText).toContain('ORG_ADJUSTMENT_HIDDEN_ROW_INVALID');
});

async function visibleBaseline(w: Awaited<ReturnType<typeof estWorld>>) {
  const capacity = await w.capacity(w.a, 5);
  await w.estAdd({ operation: 2, orgId: w.a, delta: -1 });
  const { revision } = (await (await w.detail(capacity.id)).json()) as { revision: number };
  return async () => {
    const res = await w.call('PATCH', `${EST}/capacities/${capacity.id}`, {
      ifMatch: revision,
      body: { effectiveDate: '2026-05-01', localCapacity: 6, inclusiveCapacity: 6 },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  };
}
