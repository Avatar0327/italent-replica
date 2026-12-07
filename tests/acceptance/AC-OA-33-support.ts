/**
 * BE-11d2 非空部门停用转移世界：源部门（含子部门）、目标部门各有同名同职务职位，源部门与子部门各有在职员工。
 * 读写租户表一律在对应租户的 withTenant 内（F-212）。
 */
import { randomUUID } from 'node:crypto';
import { type Db, sql } from '@italent/db';
import { expect } from 'vitest';
import type { JobInput } from '../../apps/api/src/modules/job/types.js';
import { loadJobObject } from '../../apps/api/src/modules/job/read-model.js';
import type { JobPatch } from '../../apps/api/src/modules/job/types.js';
import { createJobObject, updateJobObject } from '../../apps/api/src/modules/job/write-service.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { stop } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

export type Json = Record<string, unknown>;

export async function deactivationWorld(
  db: Db,
  label: string,
  options: Parameters<typeof transferWorld>[2] = {},
) {
  const w = await transferWorld(db, label, options);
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
        position_item_id: string | null;
        direct_manager_id: string | null;
        dotted_manager_id: string | null;
        generated_by_item_id: string | null;
        generated_reason: string | null;
        execution_result: number | null;
        execution_reason: string | null;
      }>(
        await tx.execute(sql`SELECT id, employee_id, department_id, position_id, position_item_id,
            direct_manager_id, dotted_manager_id, generated_by_item_id, generated_reason,
            execution_result, execution_reason
          FROM org_adjustment_transfer_items
          WHERE adjustment_id = ${view.id} ORDER BY seq`),
      ),
    );
  const positionRows = () =>
    w.inTenant(async (tx) =>
      resultRows<{
        id: string;
        adjust_type: number;
        target_position_id: string | null;
        source_position_id: string | null;
        org_id: string | null;
        created_position_id: string | null;
        generated_by_item_id: string | null;
        execution_result: number | null;
        execution_reason: string | null;
      }>(
        await tx.execute(sql`SELECT id, adjust_type, target_position_id, source_position_id, org_id,
            created_position_id, generated_by_item_id, execution_result, execution_reason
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
  /** 单据当前的可观察状态：版本号、组织明细行数、目标部门里的职位版本数（失败的命令不得改动其中任何一项）。 */
  const mark = async () =>
    w.inTenant(async (tx) => {
      const [head] = resultRows<{ revision: number; items: number; positions: number }>(
        await tx.execute(sql`SELECT a.revision,
            (SELECT count(*) FROM org_adjustment_org_items i WHERE i.adjustment_id = a.id)::int AS items,
            (SELECT count(*) FROM job_position_versions v WHERE v.org_id = ${w.b})::int AS positions
          FROM org_adjustments a WHERE a.id = ${view.id}`),
      );
      return head!;
    });
  const untouched = async (before: Awaited<ReturnType<typeof mark>>) => {
    expect(await transfers()).toEqual([]);
    expect(await positionRows()).toEqual([]);
    expect(await mark()).toEqual(before);
  };
  return {
    ...w,
    jobContext: ctx,
    /** 审批后外部直接改职位（走职位写端口，带当前 revision）：让职位出新版本。 */
    editPosition: (id: string, patch: Json) =>
      w.inTenant(async (tx) => {
        const current = await loadJobObject(tx, w.tenant.id, 'positions', id, '2026-10-15', true);
        return updateJobObject(tx, { ...ctx(), expectedRevision: current!.revision }, 'positions', id, {
          effectiveDate: '2026-10-15',
          ...patch,
        } as JobPatch);
      }),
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
    mark,
    untouched,
    job,
  };
}

export type DeactivationWorld = Awaited<ReturnType<typeof deactivationWorld>>;

/** 源部门 + 子部门各一个职位与一名员工；目标部门（B）有同名同职务职位。 */
export async function populatedWorld(db: Db, label: string) {
  const w = await deactivationWorld(db, label);
  const pSrc = await w.position(w.src, '职位甲');
  const pSub = await w.position(w.sub, '职位乙');
  const tSrc = await w.position(w.b, '职位甲');
  const tSub = await w.position(w.b, '职位乙');
  const e1 = await w.hireIn(w.src, pSrc.id);
  const e2 = await w.hireIn(w.sub, pSub.id);
  return { w, pSrc, pSub, tSrc, tSub, e1, e2 };
}

/** 打开“允许职位重名”，用来造出多个同名同职务的候选。 */
export async function allowDuplicateNames(w: DeactivationWorld) {
  const res = await w.call('PUT', '/api/tenant/job/settings', {
    ifMatch: 0,
    body: { allowDuplicatePositionNames: true, adjustEmployeeDirectManager: false, startDate: '2020-01-01' },
  });
  expect(res.status, await res.clone().text()).toBe(200);
}

/** 可信夹具：按模板职位批量复制出 count 个同组织填充职位，ID 全部小于随机 UUID，用来把真实候选挤出前 N 行。 */
export async function fillPositions(w: DeactivationWorld, templateId: string, count: number) {
  await w.inTenant(async (tx) => {
    const rows = sql`generate_series(1, ${count}) AS g`;
    const id = sql`('00000000-0000-4000-8000-' || lpad(g::text, 12, '0'))::uuid`;
    await tx.execute(sql`INSERT INTO job_position_objects
      SELECT (jsonb_populate_record(NULL::job_position_objects, to_jsonb(s) || jsonb_build_object('id', ${id}))).*
      FROM job_position_objects s CROSS JOIN ${rows}
      WHERE s.tenant_id = ${w.tenant.id} AND s.id = ${templateId}::uuid`);
    await tx.execute(sql`INSERT INTO job_position_versions
      SELECT (jsonb_populate_record(NULL::job_position_versions, to_jsonb(s) || jsonb_build_object(
        'id', gen_random_uuid(), 'object_id', ${id}, 'code', 'ZZF' || g, 'name', '填充职位' || g,
        'version_no', 1, 'previous_version_id', NULL))).*
      FROM job_position_versions s CROSS JOIN ${rows}
      WHERE s.tenant_id = ${w.tenant.id} AND s.object_id = ${templateId}::uuid AND s.version_no = 1`);
  });
}

/** 业务落库足迹：回滚后各表行数与非组织调整类审计须与执行前一致（含各 outbox 表）。 */
export async function footprint(w: DeactivationWorld) {
  return w.inTenant(async (tx) => {
    const tables = [
      'employment_records',
      'employment_payload_versions',
      'employment_business_objects',
      'job_position_versions',
      'org_versions',
    ];
    const outboxes = resultRows<{ table_name: string }>(
      await tx.execute(sql`SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE '%outbox%' ORDER BY 1`),
    ).map((row) => row.table_name);
    const counts: Record<string, number> = {};
    for (const table of [...tables, ...outboxes]) {
      const [row] = resultRows<{ n: number }>(
        await tx.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(table)}`),
      );
      counts[table] = row!.n;
    }
    const [audit] = resultRows<{ n: number }>(
      await tx.execute(sql`SELECT count(*)::int AS n FROM audit_events WHERE action NOT LIKE 'org-adjustment.%'`),
    );
    return { ...counts, audit: audit!.n };
  });
}
