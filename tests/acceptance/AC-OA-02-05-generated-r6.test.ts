/**
 * BE-11c2-a 第 6 轮（审查 P2-11 / P2-02）：
 *  - P2-11：同一审批编辑请求里改上级负责人、同时只改下级名称等非联动字段，下级照样按新默认经理重生成（F-604）；
 *  - P2-02：用真实授权器与管理员保存的字段授权、数据范围固化“有权 → 413、撤查看权 → 403（先于 413）”；
 *    整区不披露时 413 不回显行数，在上限校验处单独验证（真实权限下可编辑字段必须可查看，到不了这一步）。
 */
import { bootstrapTenantAdmin } from '@italent/api';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import type { AppError } from '../../apps/api/src/errors.js';
import { assertTransferLimit } from '../../apps/api/src/modules/org-adjustment/transfer-items.js';
import { setup, storedRows } from './AC-OA-02-05-support.js';
import { oaNodes } from './AC-OA-approval-support.js';
import { cloneStaff } from './AC-OA-exec-support.js';
import { BASE, bodyOf, expectError, MAIN } from './AC-OA-head-support.js';
import { newOrg } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import {
  addMember,
  createProfile,
  grant,
  makeGrantable,
  type PermissionWorld,
  setObjectPermission,
} from './AC-PRM-support.js';
import { HR } from './support/f061.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
type Ctx = Awaited<ReturnType<typeof setup>>;

const LIMIT = 'ORG_ADJUSTMENT_LIMIT_EXCEEDED';
const [HEAD, NAME] = ['orgItems.personInChargeId', 'orgItems.name'];

/** 组织行落库内容（含负责人与名称），用于“拒绝后未写入”的比对。 */
const orgItems = (c: Ctx) =>
  c.w.inTenant(async (tx) =>
    resultRows<{ id: string; name: string; person_in_charge_id: string | null }>(
      await tx.execute(sql`SELECT id, seq, adjust_type, target_org_id, parent_item_id, is_staged, name,
          person_in_charge_id FROM org_adjustment_org_items WHERE adjustment_id = ${c.view.id} ORDER BY seq`),
    ),
  );

describe('P2-11 审批编辑：同一请求只改了名称的下级行，照样比较它的实际默认经理', () => {
  const approving = (label: string) =>
    setup(testDb().db, label, { nodes: oaNodes([{ editableFields: [HEAD, NAME, 'orgItems.addEmployment'] }]) });
  /** 一次审批编辑：上级行换负责人 + 下级行只改名称（正式组织改名须同时选是否新增任职，也是非联动字段）。 */
  const editBoth = (c: Ctx, upper: string, head: string, lower: string, formal: boolean) =>
    c.w.act(c.view.id, c.w.hrbp, 'edit', {
      fields: {
        [HEAD]: [{ itemId: upper, value: head }],
        [NAME]: [{ itemId: lower, value: `ZZ_改名${uniqueSuffix()}` }],
        ...(formal ? { 'orgItems.addEmployment': [{ itemId: lower, value: false }] } : {}),
      },
    });
  /** 提交后一起改，生成行取最终候选状态里的上级负责人。 */
  async function regenerated(c: Ctx, upper: string, head: string, lower: string, planned: string, formal = false) {
    expect((await storedRows(c.w, c.view.id)).map((row) => row.direct_manager_id)).toEqual([planned]);
    await c.w.submitted(c.view.id);
    const res = await editBoth(c, upper, head, lower, formal);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await storedRows(c.w, c.view.id)).toMatchObject([{ generated_by_item_id: lower, direct_manager_id: head }]);
    const items = await orgItems(c);
    expect(items.find((item) => item.id === upper)?.person_in_charge_id).toBe(head);
    expect(items.find((item) => item.id === lower)?.name).toMatch(/^ZZ_改名/);
  }

  it('正式行：top 换负责人甲→乙，同时只改 unit 行名称，生成行经理改为乙', async () => {
    const c = await approving('r6-edit-formal');
    const [first, second] = [await c.w.staff(c.top), await c.w.staff(c.top)];
    const superior = {
      ...{ entry: 'detail.change', adjustType: 2, targetOrgId: c.top, personInChargeId: first },
      ...{ transferOldHeadSubordinates: false, adjustNewHeadManager: false },
    };
    const upper = (await c.w.item(c.view.id, superior)).items[0]!.id;
    const lower = (await c.w.item(c.view.id, c.headChange({ transferOldHeadSubordinates: false }))).items[0]!.id;
    await regenerated(c, upper, second, lower, first, true);
  });

  it('暂存行：暂存上级负责人甲→乙，同时只改经 parentItemId 引用它的暂存下级名称，生成行经理改为乙', async () => {
    const c = await approving('r6-edit-staged');
    const [first, second] = [await c.w.staff(c.top), await c.w.staff(c.top)];
    const upper = (await c.w.item(c.view.id, newOrg(c.top, { isStaged: true, personInChargeId: first }))).items[0]!.id;
    const staged = { isStaged: true, transferOldHeadSubordinates: false, parent: { itemId: upper } };
    const lower = (await c.w.item(c.view.id, c.headChange(staged))).items[0]!.id;
    await regenerated(c, upper, second, lower, first);
  });
});

/**
 * 把申请人改成真实授权：另开一名租户管理员，经管理员接口建身份、按标准人事管理员身份保存全部对象权限、授给申请人，
 * 数据范围为主体 / 甲 / 乙三棵组织。请求走 `authorize: undefined` 的真实授权器，字段与范围都从库里读。
 */
async function realHr(c: Ctx) {
  const db = testDb().db;
  const tenant = c.w.tenant.id;
  const api = tenantApi(db, { authorize: undefined, clock: c.w.clock });
  // 支持函数只用到 world 的 db 与 tenant.id
  const base = { db, tenant: c.w.tenant } as unknown as PermissionWorld;
  const admin = await addMember(base, 'r6-admin');
  const adminRecord = await bootstrapTenantAdmin(db, { tenantId: tenant, userId: admin.id }, cmd());
  const world: PermissionWorld = { ...base, admin, adminRecord, api, asAdmin: { user: admin.id, tenant } };
  const profile = await createProfile(world, `r6-hr-${uniqueSuffix()}`);
  for (const { objectCode, dataOperations, fields, buttons } of HR.objects) {
    const res = await setObjectPermission(
      world,
      profile,
      { dataOperations, fields: [...fields], buttons: [...buttons] },
      objectCode,
    );
    expect(res.status, await res.clone().text()).toBe(200);
  }
  await makeGrantable(world, [profile.id]);
  const user = c.w.hr;
  expect((await grant(world, user.id, profile.id)).status).toBe(201);
  const orgRanges = [c.w.subject, c.w.a, c.w.b].map((orgId) => ({ orgId, includeDescendants: true }));
  const scope = await api.request('PUT', `/api/tenant/permission/scopes/${user.id}/TenantBase`, {
    ...world.asAdmin,
    ifMatch: 0,
    body: { kind: 'org_range', orgRanges },
  });
  expect(scope.status, await scope.clone().text()).toBe(200);
  /** 管理员把该身份在申请单对象上全部 transferItems.* 的查看权撤掉（编辑勾选原样保存）。 */
  const revokeTransferView = async () => {
    const { dataOperations, fields, buttons } = HR.objects.find((object) => object.objectCode === MAIN)!;
    const hidden = fields.map((f) => (f.fieldCode.startsWith('transferItems.') ? { ...f, view: false } : f));
    const res = await setObjectPermission(
      world,
      profile,
      { dataOperations, fields: hidden, buttons: [...buttons] },
      MAIN,
    );
    expect(res.status, await res.clone().text()).toBe(200);
  };
  const as = { user: user.id, tenant };
  return { api, as, revokeTransferView };
}

describe('P2-02 手写新增的 413 与授权顺序（真实权限配置）', () => {
  it('同一张 500 条生成行的单据：有权时 413 带 count 501；撤全部 transferItems.* 查看权后明细 404、新增 403', async () => {
    const c = await setup(testDb().db, 'r6-limit-real');
    await cloneStaff(testDb().db, c.w.tenant.id, c.sub1, 498);
    await c.w.item(c.view.id, c.headChange({ adjustNewHeadManager: false }));
    expect(await storedRows(c.w, c.view.id)).toHaveLength(500);
    const hr = await realHr(c);
    const mine = await c.w.staff(c.w.a);
    const add = async () =>
      hr.api.request('POST', `${BASE}/${c.view.id}/transfer-items`, {
        ...hr.as,
        ifMatch: (await c.w.stored(c.view.id))!.revision,
        body: c.w.transferBody(mine, { orgId: c.w.b }),
      });

    expect((await hr.api.request('GET', `${BASE}/${c.view.id}/items/transfer`, hr.as)).status).toBe(200);
    const granted = await add();
    await expectError(granted, 413, 'PAYLOAD_TOO_LARGE', LIMIT);
    expect((await bodyOf(granted)).error?.details?.count).toBe(501);

    await hr.revokeTransferView();
    expect((await hr.api.request('GET', `${BASE}/${c.view.id}/items/transfer`, hr.as)).status).toBe(404);
    const denied = await add();
    const text = await denied.clone().text();
    await expectError(denied, 403, 'FORBIDDEN');
    expect(text).not.toContain('501');
    expect((await bodyOf(denied)).error?.details ?? {}).not.toHaveProperty('count');
    expect(await storedRows(c.w, c.view.id)).toHaveLength(500);
  }, 240_000);

  it('上限校验：可见行数缺省（调动分区整区不披露）时 413 不带 count；给出时 count 为可见行数', () => {
    expect(() => assertTransferLimit(500)).not.toThrow();
    const thrown = (fn: () => void) => {
      try {
        fn();
      } catch (error) {
        expect((error as AppError).code).toBe('PAYLOAD_TOO_LARGE');
        return (error as AppError).details as Record<string, unknown>;
      }
      throw new Error('应当抛出 413');
    };
    const hidden = thrown(() => assertTransferLimit(501));
    expect(hidden).toMatchObject({ reason: LIMIT, section: 'transfer', limit: 500 });
    expect(hidden).not.toHaveProperty('count');
    expect(thrown(() => assertTransferLimit(501, 3))).toMatchObject({ reason: LIMIT, count: 3 });
  });
});
