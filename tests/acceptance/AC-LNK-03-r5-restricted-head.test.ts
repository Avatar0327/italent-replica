/**
 * AC-LNK-03（F-640 第 5 轮 P2-2，DEC-1143②）：受限 HR 勾选“转交部门负责人”，保存后联动不能悄悄丢掉。
 * 第 4 轮的前驱投影（DEC-1190）把调动预览里的 `before` 一并抹成 null，前端取原部门的位置
 * （`sourceDepartment(model)`，apps/web/src/transfer/linkage-api.ts）因此拿不到原部门，`orgRoles` 不进载荷。
 * 预览是业务写入上下文，不是给读者看的前驱详情：它必须能给出经过业务授权的原部门，
 * 用同一份前端载荷构造函数保存后，调动生效时部门负责人转交给接收人（docs/02_业务建模/21 §4）。
 */
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { linkagePayload, sourceDepartment, emptyLinkage } from '../../apps/web/src/transfer/linkage-api.js';
import type { TransferFormModel } from '../../apps/web/src/transfer/types.js';
import { controlledApi, linkageWorld } from './AC-LNK-support.js';
import { orgScope } from './support/revocable-rights.js';

const database = useTestDb();
const EMP = MODULE_OBJECTS.employmentRecord.code;
const D = '2026-10-10';
const TRANSFERS = '/api/tenant/employment/transfers/employees';

describe('AC-LNK-03 第 5 轮 P2-2：受限 HR 预览 → 保存 → 生效，部门负责人转交照常登记', () => {
  it('受限 HR（范围含调出、调入部门）勾选转交部门负责人：预览给出原部门，保存带上 orgRoles，生效后负责人换成接收人', async () => {
    const w = await linkageWorld(database().db, 'f640-r5-2');
    const manager = await w.hire('部门负责人');
    await w.setHead(w.from, manager.employee.id);
    const receiver = await w.hire('接收人');
    const hr = controlledApi(
      w.db,
      w.as.tenant,
      w.as.user,
      { scopes: { [EMP]: orgScope(w.as.tenant, D, w.from.id, w.to.id) } },
      '2026-10-01T01:00:00Z',
    );
    const body = {
      initiator: 'hr',
      transferTypeCode: 'cross_department',
      mode: 'application',
      effectiveDate: D,
      fields: { departmentId: w.to.id },
    };
    const previewed = await hr('POST', `${TRANSFERS}/${manager.employee.id}/preview`, { body });
    expect(previewed.status, await previewed.clone().text()).toBe(200);
    const preview = (await previewed.json()) as TransferFormModel['preview'];
    // 前端取原部门的位置：受限 HR 对调出部门有权，预览必须给出它。
    expect(sourceDepartment({ preview } as TransferFormModel)).toBe(w.from.id);

    const linkage = linkagePayload(
      { ...emptyLinkage, dutyReceiverId: receiver.employee.id, transferDepartmentHead: true },
      sourceDepartment({ preview } as TransferFormModel),
    );
    expect(linkage).toMatchObject({
      dutyTransfer: { orgRoles: [{ orgId: w.from.id, role: 'person_in_charge', receiverId: receiver.employee.id }] },
    });
    const revision = (await w.session.getEmployee(manager.employee.id)).revision;
    const saved = await hr('POST', `${TRANSFERS}/${manager.employee.id}`, {
      ifMatch: revision,
      body: { ...body, submit: true, linkage },
    });
    expect(saved.status, await saved.clone().text()).toBe(201);
    const business = (await saved.json()) as { id: string; revision: number; status: string };
    await w.approve(business, '2026-10-02T01:00:00Z');
    expect(await w.runScheduler('2026-10-10T01:00:00Z')).toMatchObject({ failed: [], errors: [] });
    const view = await w.linkage(business.id);
    expect(view.dutyTransfer).toMatchObject({ orgRoleCount: 1, failedCount: 0 });
    expect((await w.orgPeople(w.from.id)).head).toBe(receiver.employee.id);
  }, 240_000);
});
