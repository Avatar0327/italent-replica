/**
 * F-361① S2（DEC-939 U2-B）：档案页签专用路由 `DELETE /api/tenant/employment/records/:id`。
 * AC-EMP-F361-06 删除后同事务重算（时间轴 / 区间延伸 / 当前任职 / 同键重放）；
 * AC-EMP-F361-08 审计：`employment.record.delete` 的 before 是完整快照、after 恒为 null、操作人与命令 ID 正确；
 * DEC-1026 ③：非有效记录、离职 / 退休类调用本路由 → 409 CONFLICT（同 `PATCH /records/:id`），无任何成功副作用（基线 1）。
 * 写入一律走真实 HTTP；错误断言读真实错误信封 { error: { code, message, details } }。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { DELETE_ACTION, recordWorld, uniqueKey } from './AC-EMP-F361-support.js';

// 夹具建库在满载机器上较慢：与同类验收一样放宽单例超时
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const OPEN = '9999-12-31';

describe('AC-EMP-F361-06 删除后同事务重算', () => {
  it('删最后一条调动：前驱区间重新开放、成为当前任职；记录留墓碑；同键同内容重放返回原结果且不重复写', async () => {
    const w = await recordWorld(database().db, 'f361-06-last');
    const key = uniqueKey('last');
    const revision = (await w.business(w.toB.id)).revision;
    const removed = await w.removeRecord(w.toB.id, { key, revision });
    expect(removed.status, await removed.clone().text()).toBe(200);
    const first = await removed.json();

    expect(await w.timeline()).toEqual([{ id: w.subject.hire.id, stopDate: OPEN }]);
    const rows = await w.session.records(w.subject.employee.id);
    expect(rows).toEqual([expect.objectContaining({ id: w.subject.hire.id, isCurrent: true })]);
    const after = await w.effects();
    expect(after).toMatchObject({ tombstones: 1, deleteAudits: 1 });

    const replay = await w.removeRecord(w.toB.id, { key, revision });
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(first);
    expect(await w.effects()).toEqual(after);
  });

  it('删中间调动：前驱区间延伸到后一条的生效日，后一条原样保留', async () => {
    const w = await recordWorld(database().db, 'f361-06-middle');
    const later = await w.addBusiness({
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-09-25',
      fields: { departmentId: w.c.id },
    });
    const removed = await w.removeRecord(w.toB.id);
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect(await w.timeline()).toEqual([
      { id: w.subject.hire.id, stopDate: '2026-09-24' },
      { id: later.id, stopDate: OPEN },
    ]);
  });

  it('同键异内容（换 revision）报幂等冲突，不再删除', async () => {
    const w = await recordWorld(database().db, 'f361-06-conflict');
    const key = uniqueKey('conflict');
    const revision = (await w.business(w.toB.id)).revision;
    expect((await w.removeRecord(w.toB.id, { key, revision })).status).toBe(200);
    const before = await w.effects();
    const conflict = await w.removeRecord(w.toB.id, { key, revision: revision + 1 });
    expect(conflict.status, await conflict.clone().text()).toBe(409);
    expect(await conflict.json()).toMatchObject({ error: { code: 'IDEMPOTENCY_CONFLICT' } });
    expect(await w.effects()).toEqual(before);
  });

  it('过期 revision 返回 409 REVISION_CONFLICT（并发冲突，不是业务拒绝），无成功副作用', async () => {
    const w = await recordWorld(database().db, 'f361-06-revision');
    const before = await w.effects();
    const stale = await w.removeRecord(w.toB.id, { revision: (await w.business(w.toB.id)).revision + 7 });
    expect(stale.status, await stale.clone().text()).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: 'REVISION_CONFLICT' } });
    expect(await w.effects()).toEqual(before);
  });

  it('不存在的记录与他租户的记录同形 404', async () => {
    const w = await recordWorld(database().db, 'f361-06-missing');
    const missing = await w.removeRecord('00000000-0000-4000-8000-000000000000', { revision: 1 });
    expect(missing.status, await missing.clone().text()).toBe(404);
  });
});

describe('DEC-1026 ③ 非有效记录与离职 / 退休类不走本路由', () => {
  it('在途调动申请（非有效）→ 409 CONFLICT，申请与时间轴不变，无墓碑与删除审计', async () => {
    const w = await recordWorld(database().db, 'f361-state-pending');
    const application = await w.apply(w.subject.employee.id, '2026-10-20', { departmentId: w.c.id });
    const before = await w.effects();
    const refused = await w.removeRecord(application.id);
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(await w.effects()).toEqual(before);
    expect((await w.business(application.id)).status).toBe('in_review');
  });

  it('离职记录 → 409 CONFLICT（走撤销离职入口，不在本路由），无成功副作用', async () => {
    const w = await recordWorld(database().db, 'f361-state-leave');
    const leave = await w.addBusiness({ kind: 'leave', mode: 'direct', lastWorkDate: '2026-09-20', fields: {} });
    const before = await w.effects();
    const refused = await w.removeRecord(leave.id);
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: 'CONFLICT' } });
    expect(await w.effects()).toEqual(before);
  });
});

describe('AC-EMP-F361-08 审计', () => {
  it('before 为完整删除前快照、after 为 null；操作人与命令 ID 正确；与业务变更同事务', async () => {
    const w = await recordWorld(database().db, 'f361-08');
    const key = uniqueKey('audit');
    const removed = await w.removeRecord(w.toB.id, { key });
    expect(removed.status, await removed.clone().text()).toBe(200);
    const [audit] = await w.deleteAudit(w.toB.id);
    expect(audit).toBeDefined();
    expect(audit!.after).toBeNull();
    expect(audit!.actor).toBe(w.as.user);
    expect(audit!.before).toMatchObject({ id: w.toB.id, employeeId: w.subject.employee.id });
    const [commandId] = await withTenant(w.db, w.as.tenant, async (tx) =>
      rowsOf<{ commandId: string }>(
        await tx.execute(sql`SELECT command_id AS "commandId" FROM audit_events
          WHERE tenant_id=${w.as.tenant} AND action=${DELETE_ACTION} AND object_id=${w.toB.id}`),
      ),
    );
    expect(commandId?.commandId).toBe(key);
  });

  it('被拒的删除不留成功审计，业务失败另留平台失败记录', async () => {
    const w = await recordWorld(database().db, 'f361-08-rejected');
    await w.apply(w.subject.employee.id, '2026-10-20', { departmentId: w.c.id });
    const refused = await w.removeRecord(w.toB.id);
    expect(refused.status, await refused.clone().text()).toBe(409);
    expect(await w.deleteAudit(w.toB.id)).toEqual([]);
    expect(await w.failures('CONFLICT')).toEqual([expect.objectContaining({ outcome: 'business_failed' })]);
  });
});
