/**
 * F-361① S2（删除任职记录后端）验收共用夹具：在 R1-T11 删除范围夹具上加新路由 `DELETE /records/:id` 的请求封装，
 * 以及“成功副作用”快照（审计、墓碑、台账、时间轴），供基线 1 / 基线 2 断言（设计 §9.1）。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { scopedWorld } from './AC-TRF-delete-support.js';
import { controlledApi, everyField } from './AC-LNK-support.js';
import type { ControlledGrants } from './AC-LNK-support.js';
import type { DataChangeDetail, DataChangeLog } from './AC-AUD-support.js';
import type { RequestOptions, tenantApi } from './support/tenant-api.js';

export const EMPLOYMENT = MODULE_OBJECTS.employmentRecord.code;
export const REASON_FIELD = 'deleteReason';
export const DELETE_ACTION = 'employment.record.delete';
export const AT = '2026-10-01T01:00:00Z';

export type RecordWorld = Awaited<ReturnType<typeof recordWorld>>;
type Api = Pick<ReturnType<typeof tenantApi>, 'request'>;

export interface RemoveOptions {
  readonly body?: object;
  readonly key?: string;
  /** 缺省取业务当前 revision；重放必须带首次同一份。 */
  readonly revision?: number;
}

/** 唯一后缀：不截断，防同库并行用例撞键（tests/guard-unique-suffix）。 */
export const uniqueKey = (label: string) => `${label}-${randomUUID()}`;

export async function recordWorld(db: Parameters<typeof scopedWorld>[0], label: string) {
  const w = await scopedWorld(db, label);
  const as = { user: w.session.user.id, tenant: w.session.tenant.id };

  /** 以指定接口（缺省会话用户）调新路由；重放时显式传 key 与 revision。 */
  async function removeRecord(id: string, options: RemoveOptions = {}, api?: Api) {
    const send = {
      ifMatch: options.revision ?? (await w.business(id)).revision,
      idempotencyKey: options.key ?? uniqueKey('rm'),
      ...(options.body ? { body: options.body } : {}),
    };
    return api
      ? api.request('DELETE', `/api/tenant/employment/records/${id}`, { ...as, ...send })
      : w.session.request('DELETE', `/records/${id}`, send);
  }

  /** 成功副作用快照：基线 1 要求为空，基线 2 要求重提前后相等。 */
  async function effects() {
    const timeline = await w.timeline();
    return withTenant(w.db, as.tenant, async (tx) => {
      const [row] = rowsOf<Record<string, unknown>>(
        await tx.execute(sql`SELECT
          (SELECT count(*)::int FROM audit_events
            WHERE tenant_id=${as.tenant} AND action=${DELETE_ACTION}) AS "deleteAudits",
          (SELECT count(*)::int FROM audit_events WHERE tenant_id=${as.tenant}) AS audits,
          (SELECT count(*)::int FROM employment_record_tombstones WHERE tenant_id=${as.tenant}) AS tombstones,
          (SELECT count(*)::int FROM command_ledger WHERE tenant_id=${as.tenant}) AS ledger,
          (SELECT count(*)::int FROM employment_state_events WHERE tenant_id=${as.tenant}) AS events`),
      );
      return { ...row, timeline };
    });
  }

  /** 删除审计行（before / after 原文），按记录 id。 */
  async function deleteAudit(recordId: string) {
    return withTenant(w.db, as.tenant, async (tx) => {
      const rows = rowsOf<{ id: string; before: Record<string, unknown> | null; after: unknown; actor: string | null }>(
        await tx.execute(sql`SELECT id, before, after, actor_user_id AS actor FROM audit_events
          WHERE tenant_id=${as.tenant} AND action=${DELETE_ACTION} AND object_id=${recordId} ORDER BY occurred_at, id`),
      );
      return rows;
    });
  }

  /** 以受控字段权限经真实审计 HTTP 读回；listAll 取该记录的 `employment.record.delete` 日志详情。 */
  function auditReader(grants: ControlledGrants = {}) {
    const request = controlledApi(w.db, as.tenant, as.user, grants, '2026-10-30T02:00:00Z');
    return {
      request,
      async deleteDetail(recordId: string): Promise<DataChangeDetail | undefined> {
        const query = new URLSearchParams({ objectType: 'employment-record', objectId: recordId, limit: '100' });
        const list = await request('GET', `/api/tenant/audit/data-changes?${query}`);
        if (list.status !== 200) return undefined;
        const items = ((await list.json()) as { items: DataChangeLog[] }).items;
        const log = items.find((item) => item.action === DELETE_ACTION);
        if (!log) return undefined;
        const detail = await request('GET', `/api/tenant/audit/data-changes/${log.id}`);
        return detail.status === 200 ? ((await detail.json()) as DataChangeDetail) : undefined;
      },
    };
  }

  /** 业务失败留的平台失败记录（执行器内失败才有）。 */
  async function failures(code?: string) {
    const request = controlledApi(w.db, as.tenant, as.user, {}, '2026-10-30T02:00:00Z');
    const response = await request('GET', '/api/tenant/audit/command-failures?limit=100');
    const items = ((await response.json()) as { items: { outcome: string; errorCode: string; path: string | null }[] })
      .items;
    return items.filter((item) => item.path?.includes('/records/') && (!code || item.errorCode === code));
  }

  return { ...w, as, removeRecord, effects, deleteAudit, auditReader, failures };
}

/** controlledApi 返回的是函数，适配成 removeRecord 要的 { request }。 */
export function asApi(request: ReturnType<typeof controlledApi>): Api {
  return {
    request: (method: string, path: string, options: RequestOptions = {}) =>
      request(method, path, {
        ...(options.body ? { body: options.body as object } : {}),
        ...(options.ifMatch === undefined ? {} : { ifMatch: Number(options.ifMatch) }),
        ...(options.idempotencyKey ? { key: options.idempotencyKey } : {}),
      }),
  };
}

export const ORGANIZATION = MODULE_OBJECTS.organization.code;
/** 删除按钮被收回：Employment.Delete 按钮项一律拒绝。 */
export const denyDeleteButton: ControlledGrants['deny'] = (request) =>
  request.action === 'object.button' && String(request.resource).includes('Employment.Delete');

export const employmentFieldsWithout = (...hidden: string[]): ControlledGrants => ({
  fields: { [EMPLOYMENT]: [...everyField(EMPLOYMENT), REASON_FIELD].filter((field) => !hidden.includes(field)) },
});
export const employmentFieldsAll: ControlledGrants = employmentFieldsWithout();
