/**
 * F-361① S2 AC-EMP-F361-11（DEC-939 U2-B、设计 §1.2）：档案删除的授权口径不宽于编辑。
 * 新路由自带 recordDeleteGuard：按钮 Employment.Delete + 业务写范围（不带调动目标部门例外）+ 前驱可见。
 * 守卫在查命令台账之前跑：撤权后的同键重放必须被拒，且相对重放前无任何新增 / 删除 / 改写（基线 2）。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { asApi, denyDeleteButton, EMPLOYMENT, recordWorld, uniqueKey } from './AC-EMP-F361-support.js';
import { orgScope } from './support/revocable-rights.js';
import { controlledApi } from './AC-LNK-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();

// 范围外与不存在同一个 404「任职业务不存在」；路由缺失的 404 文案是「接口不存在」，靠文案把两者分开
const BUSINESS_MISSING = '任职业务不存在';

async function errorOf(response: Response) {
  const text = await response.clone().text();
  return { status: response.status, message: (JSON.parse(text) as { error?: { message: string } }).error?.message };
}

async function codeOf(response: Response) {
  const text = await response.clone().text();
  return { status: response.status, code: (JSON.parse(text) as { error?: { code: string } }).error?.code, text };
}

describe('AC-EMP-F361-11 数据范围与按钮', () => {
  it('编辑与删除成对：目标部门例外（Switch 31）下，通用路由放行，PATCH 与新路由都按记录部门拒绝（404），无副作用', async () => {
    const w = await recordWorld(database().db, 'f361-11-pair');
    const settings = await w.session.request('PUT', '/transfers/settings', {
      ifMatch: 0,
      body: { unrestrictTargetDepartment: true, autoPopulate: false },
    });
    expect(settings.status, await settings.clone().text()).toBe(200);
    // 记录 R 经调动专用入口建（才有调动单，目标部门例外才会生效），部门是范围外的“调入部门”；
    // 其前驱在 B、其后员工已调到 C（二者都在范围内）
    w.session.setNow('2026-10-20T01:00:00Z');
    const created = await w.session.request('POST', `/transfers/employees/${w.subject.employee.id}`, {
      ifMatch: (await w.session.getEmployee(w.subject.employee.id)).revision,
      body: {
        initiator: 'hr',
        transferTypeCode: 'cross_department',
        mode: 'direct',
        effectiveDate: '2026-10-05',
        fields: { departmentId: w.to.id },
      },
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const transfer = (await created.json()) as { id: string };
    await w.addBusiness({
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-15',
      fields: { departmentId: w.c.id },
    });
    expect((await w.business(transfer.id)).status).toBe('effective');
    const scope = orgScope(w.as.tenant, '2026-10-20', w.b.id, w.c.id);
    const operator = controlledApi(
      w.db,
      w.as.tenant,
      w.as.user,
      { scopes: { [EMPLOYMENT]: scope } },
      '2026-10-20T01:00:00Z',
    );
    const revision = (await w.business(transfer.id)).revision;

    const edit = await operator('PATCH', `/api/tenant/employment/records/${transfer.id}`, {
      ifMatch: revision,
      body: { fields: { remarks: '范围外编辑' } },
    });
    expect(edit.status, await edit.clone().text()).toBe(404);
    const before = await w.effects();
    const refused = await w.removeRecord(transfer.id, { revision }, asApi(operator));
    expect(await errorOf(refused)).toMatchObject({ status: 404, message: BUSINESS_MISSING });
    expect(await w.effects()).toEqual(before);
    expect((await w.business(transfer.id)).status).toBe('effective');

    // 对照：通用 DELETE /businesses/:id 因目标部门例外放行同一记录（本任务不改它，正是新路由要避免的差异）
    const generic = await operator('DELETE', `/api/tenant/employment/businesses/${transfer.id}`, { ifMatch: revision });
    expect(generic.status, await generic.clone().text()).toBe(200);
  });

  it('组织维度看记录部门：只管 A、B，员工已调到 C，要删的 B 记录及其前驱 A 都在范围内 → 新路由可删', async () => {
    const w = await recordWorld(database().db, 'f361-11-allowed');
    await w.addBusiness({
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-09-25',
      fields: { departmentId: w.c.id },
    });
    const deleted = await w.removeRecord(w.toB.id, {}, w.operator([w.a.id, w.b.id]));
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect(await w.timeline()).toEqual([
      { id: w.subject.hire.id, stopDate: '2026-09-24' },
      expect.objectContaining({ stopDate: '9999-12-31' }),
    ]);
  });

  it('前驱不可见（只管 B，前一条在 A）→ 404 LINKED_RECORD_OUT_OF_SCOPE，时间轴不变', async () => {
    const w = await recordWorld(database().db, 'f361-11-predecessor');
    const operator = w.operator([w.b.id]);
    const before = await w.effects();
    const refused = await w.removeRecord(w.toB.id, {}, operator);
    expect(await codeOf(refused)).toMatchObject({ status: 404, code: 'LINKED_RECORD_OUT_OF_SCOPE' });
    expect(await w.effects()).toEqual(before);
  });

  it('数据范围为空（fail-closed）：拒绝，无副作用', async () => {
    const w = await recordWorld(database().db, 'f361-11-empty');
    const before = await w.effects();
    const refused = await w.removeRecord(w.toB.id, {}, w.operator([]));
    expect(await errorOf(refused)).toMatchObject({ status: 404, message: BUSINESS_MISSING });
    expect(await w.effects()).toEqual(before);
  });

  it('没有 Employment.Delete 按钮 → 403，无副作用', async () => {
    const w = await recordWorld(database().db, 'f361-11-button');
    const api = asApi(controlledApi(w.db, w.as.tenant, w.as.user, { deny: denyDeleteButton }, '2026-10-01T01:00:00Z'));
    const before = await w.effects();
    const refused = await w.removeRecord(w.toB.id, {}, api);
    expect(await codeOf(refused)).toMatchObject({ status: 403 });
    expect(await w.effects()).toEqual(before);
  });
});

describe('AC-EMP-F361-11 撤权后的同键重放（基线 2）', () => {
  it('首次成功后收回按钮：同键重放 403，相对重放前无新增 / 删除 / 改写', async () => {
    const w = await recordWorld(database().db, 'f361-11-replay-button');
    const key = uniqueKey('replay-button');
    const revision = (await w.business(w.toB.id)).revision;
    expect((await w.removeRecord(w.toB.id, { key, revision })).status).toBe(200);
    const before = await w.effects();
    const api = asApi(controlledApi(w.db, w.as.tenant, w.as.user, { deny: denyDeleteButton }, '2026-10-01T01:00:00Z'));
    const replay = await w.removeRecord(w.toB.id, { key, revision }, api);
    expect(await codeOf(replay)).toMatchObject({ status: 403 });
    expect(await w.effects()).toEqual(before);
  });

  it('首次成功后数据范围被收回：同键重放被拒（404），相对重放前无新增 / 删除 / 改写', async () => {
    const w = await recordWorld(database().db, 'f361-11-replay-scope');
    const key = uniqueKey('replay-scope');
    const revision = (await w.business(w.toB.id)).revision;
    const granted = w.operator([w.a.id, w.b.id]);
    expect((await w.removeRecord(w.toB.id, { key, revision }, granted)).status).toBe(200);
    const before = await w.effects();
    const revoked = w.operator([w.c.id]);
    const replay = await w.removeRecord(w.toB.id, { key, revision }, revoked);
    expect(await errorOf(replay)).toMatchObject({ status: 404, message: BUSINESS_MISSING });
    expect(await w.effects()).toEqual(before);
  });
});
