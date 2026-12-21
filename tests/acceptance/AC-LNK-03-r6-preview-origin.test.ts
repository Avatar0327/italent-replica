/**
 * AC-LNK-03（F-640 第 6 轮 P2-2，DEC-746 / DEC-1143② / DEC-1190）：调动预览给联动的“原部门”不得带出读者看不到的历史记录。
 * 第 5 轮为了让“转交部门负责人”拿到原部门，预览对受限读者保留了真实 `before`（按生效日取到的真实前驱）；
 * 范围只含“使用用户”（创建人）维度的 HR 预览自己创建的员工，生效日落在别的 HR 创建的历史记录 D 的区间里时，
 * `before.fields.departmentId` 就是 D 的部门——D 对该 HR 不可见，部门也不该外露。
 * 预览给联动的原部门只取读者读得到的最近前驱（与历史记录列表同一判定），且不随链上有没有隐藏的 D 而变化。
 */
import { randomUUID } from 'node:crypto';
import { createUser, grantMembership } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { sourceDepartment } from '../../apps/web/src/transfer/linkage-api.js';
import type { TransferFormModel } from '../../apps/web/src/transfer/types.js';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { controlledApi, linkageWorld } from './AC-LNK-support.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb();
const EMP = MODULE_OBJECTS.employmentRecord.code;
const EMPLOYMENT = '/api/tenant/employment';
const TRANSFERS = `${EMPLOYMENT}/transfers/employees`;

/** 范围只含“使用用户”：只看得到该用户自己创建的记录与员工（无任何组织维度）。 */
const creatorScope = (creatorId: string) => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [{ dimension: 'using_user' as const, orgIds: [], personIds: [], creatorId }],
});

async function world(label: string, withD: boolean) {
  const w = await linkageWorld(database().db, label);
  const person = await w.hire('原部门员工');
  const hidden = await w.session.org('隐藏部门', { establishedOn: '2026-01-01' });
  const target = await w.session.org('目标部门', { establishedOn: '2026-01-01' });
  if (withD) {
    // D：别的 HR（另一个用户）创建的、已生效的直接调动，落在隐藏部门；创建人不是读者。
    const otherHr = await createUser(
      w.db,
      { email: `other-hr-${randomUUID()}@example.com`, displayName: '另一位 HR' },
      cmd(),
    );
    await grantMembership(w.db, { tenantId: w.as.tenant, userId: otherHr.id, expectedRevision: 0 }, cmd());
    const other = controlledApi(w.db, w.as.tenant, otherHr.id, {}, '2026-10-06T01:00:00Z');
    const created = await other('POST', `${EMPLOYMENT}/employees/${person.employee.id}/businesses`, {
      ifMatch: (await w.session.getEmployee(person.employee.id)).revision,
      body: { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { departmentId: hidden.id } },
    });
    expect(created.status, await created.clone().text()).toBe(201);
  }
  const reader = controlledApi(
    w.db,
    w.as.tenant,
    w.as.user,
    { scopes: { [EMP]: creatorScope(w.as.user) } },
    '2026-10-07T01:00:00Z',
  );
  const preview = async (effectiveDate: string) => {
    const response = await reader('POST', `${TRANSFERS}/${person.employee.id}/preview`, {
      body: {
        initiator: 'hr',
        transferTypeCode: 'cross_department',
        mode: 'application',
        effectiveDate,
        fields: { departmentId: target.id },
      },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const text = await response.text();
    return { text, preview: JSON.parse(text) as TransferFormModel['preview'] };
  };
  return { w, person, hidden, preview };
}

describe('AC-LNK-03 第 6 轮 P2-2：预览不带出读者看不到的历史记录的部门', () => {
  it('生效日落在隐藏记录 D 的区间：预览里没有 D 的部门，联动取的原部门是读者读得到的前驱（H）的部门', async () => {
    const x = await world('f640-r6-2-d', true);
    const { text, preview } = await x.preview('2026-10-10');
    expect(text, 'D 的部门不得出现在预览里的任何位置').not.toContain(x.hidden.id);
    expect(sourceDepartment({ preview } as TransferFormModel)).toBe(x.w.from.id);
  }, 240_000);

  it('成对：没有 D 的世界里，同一生效日预览给出的原部门与有 D 的世界相同', async () => {
    const bare = await world('f640-r6-2-bare', false);
    const withD = await world('f640-r6-2-withd', true);
    const a = await bare.preview('2026-10-10');
    const b = await withD.preview('2026-10-10');
    expect(sourceDepartment({ preview: a.preview } as TransferFormModel)).toBe(bare.w.from.id);
    expect(sourceDepartment({ preview: b.preview } as TransferFormModel)).toBe(withD.w.from.id);
    expect(Object.keys(b.preview ?? {}).sort()).toEqual(Object.keys(a.preview ?? {}).sort());
    expect(b.preview?.before ?? null).toEqual(a.preview?.before ?? null);
  }, 240_000);

  it('生效日在 D 之前（前驱就是 H）：原部门照常给出', async () => {
    const x = await world('f640-r6-2-before', true);
    const { preview } = await x.preview('2026-10-03');
    expect(sourceDepartment({ preview } as TransferFormModel)).toBe(x.w.from.id);
  }, 240_000);
});
