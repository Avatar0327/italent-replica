/**
 * BE-11d2 非空部门停用转移世界：源部门（含子部门）、目标部门各有同名同职务职位，源部门与子部门各有在职员工。
 * 读写租户表一律在对应租户的 withTenant 内（F-212）。
 */
import { randomUUID } from 'node:crypto';
import { type Db, sql } from '@italent/db';
import { expect } from 'vitest';
import type { JobInput } from '../../apps/api/src/modules/job/types.js';
import { createJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { stop } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

export type Json = Record<string, unknown>;

export async function deactivationWorld(db: Db, label: string) {
  const w = await transferWorld(db, label);
  const ctx = () => ({
    tenantId: w.tenant.id,
    timezone: w.tenant.timezone,
    userId: w.hr.id,
    now: w.clock(),
    expectedRevision: 0,
    commandId: randomUUID(),
  });
  const job = (kind: 'posts' | 'positions', input: Json) =>
    w.inTenant((tx) => createJobObject(tx, ctx(), kind, { startDate: '2020-01-01', ...input } as JobInput));
  const post = await job('posts', { name: '合成职务甲' });
  const otherPost = await job('posts', { name: '合成职务乙' });
  const position = (orgId: string, name: string, postId = post.id) => job('positions', { name, postId, orgId });
  const hireIn = async (orgId: string, positionId?: string) => {
    const created = await w.employee(`ZZ_员工${randomUUID()}`);
    await w.hire(created.id, { departmentId: orgId, ...(positionId ? { positionId } : {}) });
    return created.id;
  };
  const src = await w.orgOn('停用源部门', w.a, '2020-01-01');
  const sub = await w.orgOn('停用子部门', src, '2020-01-01');
  const view = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));

  const stopBody = (over: Json = {}) => stop(src, { transferTo: { orgId: w.b }, batchTransfer: true, ...over });
  const addStop = (over: Json = {}) => w.addItem(view.id, stopBody(over));
  const transfers = () =>
    w.inTenant(async (tx) =>
      resultRows<{
        id: string;
        employee_id: string;
        department_id: string | null;
        position_id: string | null;
        generated_by_item_id: string | null;
        generated_reason: string | null;
        execution_result: number | null;
      }>(
        await tx.execute(sql`SELECT id, employee_id, department_id, position_id, generated_by_item_id,
            generated_reason, execution_result FROM org_adjustment_transfer_items
          WHERE adjustment_id = ${view.id} ORDER BY seq`),
      ),
    );
  const positionRows = () =>
    w.inTenant(async (tx) =>
      resultRows<{
        adjust_type: number;
        target_position_id: string | null;
        generated_by_item_id: string | null;
        execution_result: number | null;
      }>(
        await tx.execute(sql`SELECT adjust_type, target_position_id, generated_by_item_id, execution_result
          FROM org_adjustment_position_items WHERE adjustment_id = ${view.id} ORDER BY seq`),
      ),
    );
  /** 职位在生效日的启用状态（取最新版本）。 */
  const enabledOf = (positionId: string) =>
    w.inTenant(async (tx) => {
      const [row] = resultRows<{ enabled: boolean }>(
        await tx.execute(sql`SELECT enabled FROM job_position_versions WHERE object_id = ${positionId}
          ORDER BY version_no DESC LIMIT 1`),
      );
      return row!.enabled;
    });
  /** 生效日当天的现行任职：取最新业务头的最新载荷版本（同日入职就地改部门只写载荷版本，不新增任职记录）。 */
  const recordOf = (employeeId: string) =>
    w.inTenant(async (tx) => {
      const [row] = resultRows<{ department_id: string | null; position_id: string | null }>(
        await tx.execute(sql`SELECT p.department_id, p.position_id FROM employment_payload_versions p
          WHERE p.employee_id = ${employeeId} AND p.business_id = (SELECT r.id FROM employment_records r
            WHERE r.employee_id = ${employeeId} AND r.start_date <= '2026-11-01'::date
            ORDER BY r.start_date DESC, r.created_at DESC LIMIT 1)
          ORDER BY p.version_no DESC LIMIT 1`),
      );
      return row!;
    });
  const approve = async () => {
    await w.submitted(view.id);
    await w.acted(view.id, w.hrbp, 'approve');
    await w.acted(view.id, w.head, 'approve');
  };
  /** 409 的响应体不得披露候选明细：不含任何给定的职位 ID / 名称。 */
  const expectNoDisclosure = async (res: Response, secrets: readonly string[]) => {
    const text = await res.clone().text();
    expect(res.status, text).toBe(409);
    for (const secret of secrets) expect(text).not.toContain(secret);
  };
  const untouched = async () => {
    expect(await transfers()).toEqual([]);
    expect(await positionRows()).toEqual([]);
  };
  return {
    ...w,
    post,
    otherPost,
    position,
    hireIn,
    src,
    sub,
    view,
    stopBody,
    addStop,
    transfers,
    positionRows,
    enabledOf,
    recordOf,
    approve,
    expectNoDisclosure,
    untouched,
    job,
  };
}

export type DeactivationWorld = Awaited<ReturnType<typeof deactivationWorld>>;
