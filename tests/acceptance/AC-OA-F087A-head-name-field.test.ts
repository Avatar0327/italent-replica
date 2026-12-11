/**
 * F-087-A 〔11〕（BE-10e，Sol P1-F1 / C 审 P2-A）：预览里既有组织的负责人姓名，除“调整范围可见”外
 * 还要看 `orgItems.personInChargeId` 的字段披露（HR 按字段查看权，审批人按 节点 formFields ∩ 可见集）；
 * 看不到该字段时，有负责人与没有负责人的节点响应形状相同，不泄露“有无负责人”和姓名。
 * 〔9〕回归（已被他单修掉的部分，DEC-745 / F-412）：审批人预览里被明细指向的节点不带人数，属性只按披露集给。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { itemsWorld, rename } from './AC-OA-items-support.js';
import { approvalFixture, flatten, orgName, reader } from './AC-OA-read-support.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();

/** 范围甲有负责人（合成姓名）、范围乙没有负责人；调整范围只选甲与乙。 */
async function headedWorld(label: string) {
  const w = await itemsWorld(testDb().db, label);
  const headName = `负责人${uniqueSuffix()}`;
  const head = await w.person(headName, w.a);
  await w.setOrgRoles(w.a, { head: head.employeeId });
  const view = await w.created(w.head({ adjustmentRange: [w.a, w.b] }));
  return { w, r: reader(w), view, headName };
}

const nodeOf = (nodes: ReturnType<typeof flatten>, orgId: string) => nodes.find((node) => node.orgId === orgId)!;

async function expectSamePreview(actual: Response, control: Response) {
  expect(control.status).toBe(200);
  expect(actual.status).toBe(control.status);
  expect(new Uint8Array(await actual.arrayBuffer())).toEqual(new Uint8Array(await control.arrayBuffer()));
}

describe('F-087-A 〔11〕 HR 预览：既有负责人姓名按 orgItems.personInChargeId 披露', () => {
  it('字段可见：甲给出负责人姓名（正向对照）', async () => {
    const { w, r, view, headName } = await headedWorld('f087a-head-hr-pos');
    const nodes = flatten((await r.preview(view.id)).roots);
    expect(nodeOf(nodes, w.a)).toMatchObject({ personInChargeName: headName });
  });

  it('字段不可见（调整范围仍可见）：甲的负责人姓名为 null，有无负责人时完整响应逐字节相同', async () => {
    const { w, r, view, headName } = await headedWorld('f087a-head-hr-neg');
    w.access.hiddenFields = new Set(['orgItems.personInChargeId']);
    const response = await r.previewRes(view.id);
    const preview = (await response.clone().json()) as Awaited<ReturnType<typeof r.preview>>;
    const nodes = flatten(preview.roots);
    expect(nodeOf(nodes, w.a)).toMatchObject({ personInChargeName: null });
    expect(JSON.stringify(preview)).not.toContain(headName);
    // 同一个组织、单据和查看人，保持字段不可见，只清除组织的负责人。
    await w.setOrgRoles(w.a, { head: null });
    await expectSamePreview(response, await r.previewRes(view.id));
  });
});

describe('F-087-A 〔11〕〔9〕 审批人预览：按节点 formFields ∩ 可见集', () => {
  const rangeFields = ['adjustmentRange', 'orgItems.adjustType', 'orgItems.targetOrgId', 'orgItems.name'];

  async function approverPreview(label: string, formFields: readonly string[]) {
    const ctx = await headedWorld(label);
    const { w, view } = ctx;
    const approver = await w.member('合成审批人');
    await w.item(view.id, rename(w.a));
    await approvalFixture(w, view.id, approver, formFields);
    // 审批人不要求对象权限与范围（§4.5 第二行）：把 HR 侧的范围与查看权全部收回，只剩披露集
    w.access.viewDenied = true;
    w.access.main = EMPTY_SCOPE;
    w.access.org = EMPTY_SCOPE;
    const response = await ctx.r.previewRes(view.id, approver);
    expect(response.status).toBe(200);
    const preview = (await response.clone().json()) as Awaited<ReturnType<typeof ctx.r.preview>>;
    return { ...ctx, approver, response, preview, nodes: flatten(preview.roots) };
  }

  it('节点勾了负责人字段：甲给出负责人姓名，节点不带人数（正向对照）', async () => {
    const { w, nodes, headName } = await approverPreview('f087a-head-ap-pos', [
      ...rangeFields,
      'orgItems.personInChargeId',
    ]);
    const a = nodeOf(nodes, w.a);
    expect(a).toMatchObject({ personInChargeName: headName });
    for (const node of nodes) {
      expect(node).not.toHaveProperty('onDutyCount');
      expect(node).not.toHaveProperty('partTimeCount');
    }
  });

  it('节点没勾负责人字段（调整范围勾了）：负责人姓名为 null，有无负责人时完整响应逐字节相同', async () => {
    const { w, r, view, approver, response, preview, nodes, headName } = await approverPreview(
      'f087a-head-ap-neg',
      rangeFields,
    );
    expect(nodeOf(nodes, w.a)).toMatchObject({ personInChargeName: null });
    expect(JSON.stringify(preview)).not.toContain(headName);
    await w.setOrgRoles(w.a, { head: null });
    await expectSamePreview(response, await r.previewRes(view.id, approver));
  });

  it('〔9〕被明细指向的节点（调整范围没勾）：名称与编制按披露集给，仍不带人数，负责人姓名不给', async () => {
    const { w, nodes, headName, preview } = await approverPreview('f087a-9-targeted', [
      'orgItems.adjustType',
      'orgItems.targetOrgId',
    ]);
    const a = nodeOf(nodes, w.a);
    expect(a.name).toBe(await orgName(w, w.a));
    expect(a).toMatchObject({ personInChargeName: null });
    expect(a).not.toHaveProperty('onDutyCount');
    expect(a).not.toHaveProperty('partTimeCount');
    expect(JSON.stringify(preview)).not.toContain(headName);
    // 没被指向、调整范围也没勾的乙：名称整体遮住
    expect(nodeOf(nodes, w.b)).toMatchObject({ name: null, personInChargeName: null });
  });
});
