/**
 * F-036 S5′ 超编警告只读验收的共用场景（AC-TRF-69 / AC-ORG-44，DEC-269、设计 §6.6）。
 *
 * 带编制的世界里，迟到调动 L（A→N，计划日 10-05）在 10-12 落地；区间内已落地的独立业务 B 与 L 的变动前值相同，
 * 落地后被替换成 L 的值，替换后的部门 / 职位要判一次超编警告。警告路径只读：不得重算带编分配，也不得写编制。
 *  - 普通 B：10-08 的普通调动，部门 = A（等于 L 的变动前值），替换后落进 L 的目标；
 *  - 带编 B：10-06 先由普通调动 M 把人调到 Z，10-08 再由 B 带编调回 A（Z→A，写入 Z -1 / A +1 的分配）；
 *    B 的部门 = A 同样等于 L 的变动前值，被替换成 N。
 */
import { sql, withTenant, type Db } from '@italent/db';
import { expect } from 'vitest';
import { carriedWorld } from './AC-TRF-47-EST-08-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { readCapacity } from '../../apps/api/src/modules/establishment/capacity-read.js';
import { seedLegacyOrgDeactivation } from './AC-TRF-activation-support.js';
import { tenantApi } from './support/tenant-api.js';

export const WARNING = 'employment.forward-update.capacity_warning';
export const LAND_AT = '2026-10-12T01:00:00Z';

export type CapacityScene = Awaited<ReturnType<typeof capacityScene>>;

export async function capacityScene(db: Db, label: string, carried: boolean) {
  // 调入部门（T 或 N）都不严格控编：L 自己落地时只超编提示，不被定时任务拒绝。
  const w = await carriedWorld(db, label, { targetStrict: false });
  const person = await w.hired();
  const employeeId = person.employee.id;
  const revision = async () => (await w.session.getEmployee(employeeId)).revision;
  const tenantId = w.session.tenant.id;

  // L 保存、审批时调入部门还没有编制（不触发保存期的超编确认）；随后补一个不严格控编、容量 0 的编制对象，
  // 落地时 L 自己只超编提示，由 B 的替换再判一次。
  const destination = await w.session.org('迟到调入', { establishedOn: '2026-01-01' });
  const destinationPosition = await w.position(destination.id);
  const capacityIds = [w.sourceCapacity, w.targetCapacity];

  // 直接调动（未来生效日）：与 lateScene 同口径，等定时任务落地；已审批待生效的申请会挡住区间内的其他业务。
  const late = await w.session.business(
    employeeId,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-05',
      fields: { departmentId: destination.id, positionId: destinationPosition },
    },
    await revision(),
  );
  capacityIds.push(await w.capacity(destination.id, destinationPosition, 0, 0, false));

  // 区间内已落地的独立业务 B：部门 / 职位都等于 L 的变动前值（调出部门及其职位）。
  let inRange: { id: string };
  if (carried) {
    const middle = await w.session.org('中转部门', { establishedOn: '2026-01-01' });
    const middlePosition = await w.position(middle.id);
    capacityIds.push(await w.capacity(middle.id, middlePosition, 3, 0, true));
    w.session.setNow('2026-10-06T01:00:00Z');
    const moved = await w.session.business(
      employeeId,
      {
        kind: 'transfer',
        mode: 'direct',
        effectiveDate: '2026-10-06',
        fields: { departmentId: middle.id, positionId: middlePosition },
      },
      await revision(),
    );
    expect(moved.status).toBe('effective');
    w.session.setNow('2026-10-08T01:00:00Z');
    const saved = await w.save(person, {
      effectiveDate: '2026-10-08',
      fields: { departmentId: w.from.id, positionId: w.sourcePosition },
    });
    expect(saved.status, await saved.clone().text()).toBe(201);
    inRange = (await saved.json()) as { id: string };
  } else {
    w.session.setNow('2026-10-08T01:00:00Z');
    inRange = await w.session.business(
      employeeId,
      {
        kind: 'transfer',
        mode: 'direct',
        effectiveDate: '2026-10-08',
        fields: { departmentId: w.from.id, positionId: w.sourcePosition, place: '区间内地点' },
      },
      await revision(),
    );
  }

  /** 编制对象的读模型（含修订号与细分）、版本数、带编分配：落地前后逐项对比，证明警告路径零写入。 */
  const trace = () =>
    withTenant(db, tenantId, async (tx) => ({
      capacities: await Promise.all(capacityIds.map((id) => readCapacity(tx, tenantId, id, '2026-10-12'))),
      versions: resultRows<{ objectId: string; versionNo: number; local: number | null; reserved: number }>(
        await tx.execute(sql`SELECT object_id AS "objectId", version_no AS "versionNo",
          local_capacity AS local, reserved_local AS reserved FROM establishment_versions
          WHERE tenant_id=${tenantId} ORDER BY object_id, version_no`),
      ),
      allocations: resultRows<Record<string, unknown>>(
        await tx.execute(sql`SELECT business_id AS "businessId", capacity_id AS "capacityId",
          position_id AS "positionId", local_delta AS "localDelta", inclusive_delta AS "inclusiveDelta",
          reserved_local_delta AS "reservedLocalDelta", reversed FROM transfer_establishment_allocations
          WHERE tenant_id=${tenantId} ORDER BY business_id, capacity_id, created_at, id`),
      ),
    }));

  /** scheduler：定时任务直接落地；retry：L 首次因目标部门停用失败，HR 修正后重试落地（同一落地内核）。 */
  async function land(entry: 'scheduler' | 'retry') {
    if (entry === 'scheduler') return w.runScheduler(LAND_AT);
    const disabled = await seedLegacyOrgDeactivation(w, '2026-10-12', destination);
    expect(await w.runScheduler(LAND_AT)).toMatchObject({ failed: [late.id] });
    const enabled = await tenantApi(db).request('PATCH', `/api/tenant/org/organizations/${destination.id}`, {
      user: w.session.user.id,
      tenant: tenantId,
      ifMatch: disabled.revision,
      body: { enabled: true, effectiveDate: '2026-10-12' },
    });
    expect(enabled.status, await enabled.clone().text()).toBe(200);
    const retried = await w.retry(late, '2026-10-12T03:00:00Z');
    expect(retried.status, await retried.clone().text()).toBe(200);
    return retried;
  }

  return { w, late, inRange, destination, destinationPosition, trace, land };
}
