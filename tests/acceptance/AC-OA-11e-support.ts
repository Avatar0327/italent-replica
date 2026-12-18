/**
 * BE-11e 编制明细世界：在停用转移世界上加编制方案 / 编制夹具、编制明细写入口（路由 25～27）和版本链读库。
 * 读写租户表一律在对应租户的 withTenant 内（F-212）；编制 `ended` 标记用 `to_jsonb(v)->>'ended'` 读取，
 * 列不存在时得到 null，让断言以业务口径失败。
 */
import { sql } from '@italent/db';
import { expect } from 'vitest';
import { deactivationWorld } from './AC-OA-33-support.js';
import { E } from './AC-OA-exec-support.js';
import { stop } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';

export const EST = '/api/tenant/establishment';

const COUNTED = new Set(['execute', 'select', 'selectDistinct', 'insert', 'update', 'delete']);

/** 包一层库连接：数事务（含保存点）里 execute 与构造器查询（select / insert 等）的语句条数（DEC-1143②）。 */
export function countingDb<T extends object>(db: T) {
  let statements = 0;
  const wrapTx = <U extends object>(tx: U): U =>
    new Proxy(tx, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        if (key === 'transaction')
          return (run: (inner: object) => unknown, ...rest: unknown[]) =>
            value.call(target, (inner: object) => run(wrapTx(inner)), ...rest);
        if (!COUNTED.has(String(key))) return value.bind(target);
        return (...args: unknown[]) => {
          statements += 1;
          return value.apply(target, args);
        };
      },
    });
  const counted = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key !== 'transaction') return value.bind(target);
      return (run: (tx: object) => unknown, ...rest: unknown[]) =>
        value.call(target, (tx: object) => run(wrapTx(tx)), ...rest);
    },
  });
  return { db: counted as T, count: () => statements, reset: () => void (statements = 0) };
}

export interface VersionRow {
  org_id: string;
  object_id: string;
  period_start: string;
  version_no: number;
  start_date: string;
  local_capacity: number | null;
  inclusive_capacity: number | null;
  ended: string | null;
}

export async function estWorld(
  db: Parameters<typeof deactivationWorld>[0],
  label: string,
  schemeOver: Record<string, unknown> = {},
  options: Parameters<typeof deactivationWorld>[2] = {},
) {
  const w = await deactivationWorld(db, label, options);
  const post = async (path: string, body: object) => {
    const res = await w.call('POST', `${EST}/${path}`, { ifMatch: 0, body });
    expect(res.status, await res.clone().text()).toBe(201);
    return (await res.json()) as { id: string };
  };
  const scheme = await post('schemes', {
    name: '合成编制方案',
    periodType: 'annual',
    maintenanceMode: 'both',
    startDate: '2026-01-01',
    ...schemeOver,
  });
  /** 年度方案编制：本级 = 含下级 = n。 */
  const capacity = (orgId: string, n: number, over: object = {}) =>
    post('capacities', {
      orgId,
      schemeId: scheme.id,
      periodStart: '2026-01-01',
      effectiveDate: '2026-01-01',
      localCapacity: n,
      inclusiveCapacity: n,
      ...over,
    });
  const url = `${w.view.id}`;
  const estSend = async (method: string, suffix: string, body?: unknown, ifMatch?: number, key?: string) =>
    w.call(method, `/api/tenant/org-adjustment/adjustments/${url}/establishment-items${suffix}`, {
      ifMatch: ifMatch ?? (await w.stored(w.view.id))!.revision,
      body,
      idempotencyKey: key,
    });
  const estAdd = async (body: object) => {
    const res = await estSend('POST', '', body);
    expect(res.status, await res.clone().text()).toBe(201);
    return ((await res.json()) as { items: { id: string }[] }).items[0]!.id;
  };
  const estRows = () =>
    w
      .inTenant(async (tx) =>
        resultRows<{
          id: string;
          operation: number;
          org_id: string | null;
          delta: number | null;
          generated_by_item_id: string | null;
          exec_phase: number;
          execution_result: number | null;
          execution_reason: string | null;
        }>(
          await tx.execute(sql`SELECT id, operation, org_id, delta, generated_by_item_id, exec_phase,
            execution_result, execution_reason
          FROM org_adjustment_establishment_items WHERE adjustment_id = ${w.view.id} ORDER BY seq`),
        ),
      )
      .catch(() => [] as never[]);
  /** 组织全部编制对象的版本链（含 ended 版本）。 */
  const versions = (orgIds: readonly string[]) =>
    w.inTenant(async (tx) =>
      resultRows<VersionRow>(
        await tx.execute(sql`SELECT o.org_id, o.id AS object_id, o.period_start::text AS period_start, v.version_no,
            v.start_date::text AS start_date, v.local_capacity, v.inclusive_capacity, to_jsonb(v)->>'ended' AS ended
          FROM establishment_objects o JOIN establishment_versions v ON v.tenant_id = o.tenant_id AND v.object_id = o.id
          WHERE o.org_id = ANY(${`{${orgIds.join(',')}}`}::uuid[]) ORDER BY o.org_id, o.period_start, v.version_no`),
      ),
    );
  const ended = async (orgIds: readonly string[]) => (await versions(orgIds)).filter((row) => row.ended === 'true');
  /** 当前编制列表（as-of 读取）里该组织的条数。 */
  const listed = async (orgId: string, asOf = E) => {
    const res = await w.call('GET', `${EST}/capacities?orgId=${orgId}&asOf=${asOf}`);
    expect(res.status, await res.clone().text()).toBe(200);
    return ((await res.json()) as { items: { id: string; localCapacity: number | null }[] }).items;
  };
  const detail = (objectId: string, asOf = E) => w.call('GET', `${EST}/capacities/${objectId}?asOf=${asOf}`);
  const approve = async () => {
    await w.submitted(w.view.id);
    await w.acted(w.view.id, w.hrbp, 'approve');
    await w.acted(w.view.id, w.head, 'approve');
  };
  /** 可信夹具：把停用生成的调动行改成带编（生成行不开放这一列的公开写入）。 */
  const carryAll = () =>
    w.inTenant((tx) =>
      tx.execute(sql`UPDATE org_adjustment_transfer_items SET with_establishment = true
        WHERE adjustment_id = ${w.view.id} AND generated_by_item_id IS NOT NULL`),
    );
  const syncTicked = (itemId: string) =>
    w.inTenant((tx) =>
      tx.execute(sql`UPDATE org_adjustment_org_items SET sync_establishment = true WHERE id = ${itemId}`),
    );
  return {
    ...w,
    scheme,
    capacity,
    estSend,
    estAdd,
    estRows,
    versions,
    ended,
    listed,
    detail,
    approve,
    syncTicked,
    carryAll,
    stop,
  };
}

export type EstWorld = Awaited<ReturnType<typeof estWorld>>;
