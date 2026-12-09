/**
 * AC-TRF-68 成对验收的公开回执辅助（DEC-1158 / DEC-1165）：受限审批人同意 → 受限 HR 重试 → 受限读者看详情与待办，
 * 归一化后两个世界（有 / 没有范围外目标）逐字比较。
 */
import { sql, withTenant } from '@italent/db';
import type { Db } from '@italent/db';
import type { InstanceView } from './AC-APV-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import type { operatorScene } from './AC-TRF-73-support.js';

type Scene = Awaited<ReturnType<typeof operatorScene>>;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/**
 * 两个世界的编号、工号与文案不同：按形状归一，其余逐字比较。员工修订号随“多建了一张目标”而不同，
 * 那是夹具自己造成的差异（建目标本身递增），不是迟到调动写出来的，所以不比。
 */
export const normalized = (value: unknown, label: string) =>
  JSON.parse(
    JSON.stringify(value)
      .replaceAll(UUID, '<id>')
      .replaceAll(label, '<label>')
      .replace(/APV_[0-9a-f]{32}/g, '<jobNumber>')
      .replace(/"employeeRevision":\d+/g, '"employeeRevision":0'),
  ) as unknown;

/** 目标自己的落库痕迹：业务头修订号、载荷版本数、来源行数、以目标为对象的审计行数。 */
export async function traceOf(db: Db, x: Scene, id: string) {
  return withTenant(db, x.w.tenant.id, async (tx) => {
    const [row] = resultRows<{ revision: number; versions: number; origins: number; audits: number }>(
      await tx.execute(sql`SELECT
        (SELECT revision FROM employment_business_objects WHERE id=${id}::uuid) AS revision,
        (SELECT count(*)::int FROM employment_payload_versions WHERE business_id=${id}::uuid) AS versions,
        (SELECT count(*)::int FROM employment_field_origins WHERE business_id=${id}::uuid) AS origins,
        (SELECT count(*)::int FROM audit_events WHERE object_id=${id}) AS audits`),
    );
    return row!;
  });
}

/** 受限审批人同意 → 受限 HR 重试 → 受限读者看申请详情、待办与字段来源：全部公开出口的回执。 */
export async function publicReceipt(
  x: Scene,
  label: string,
  /** approver：审批同意时的附加限制（如某个字段无写权，让审批先失败、再由 HR 重试真正进入重建，第 3 轮 P2-3）。 */
  options: { readonly approver?: Parameters<Scene['restrict']>[1] } = {},
) {
  x.restrict([x.to], options.approver);
  const approved = await x.w.json<InstanceView>(await x.approve());
  x.restrict([x.to]);
  const retried = await x.retry();
  const retryBody = await retried.json();
  x.restrict([x.to], { currentEmployment: false, entry: true });
  const detail = await x.read(`/businesses/${x.application.id}`);
  const todos = await x.read('/activation-todos');
  const origins = await x.read(`/businesses/${x.application.id}/field-origins`);
  return normalized(
    {
      approved,
      retry: { status: retried.status, body: retryBody },
      detail: { status: detail.status, body: await detail.json() },
      todos: { status: todos.status, body: await todos.json() },
      origins: { status: origins.status, body: await origins.json() },
      failures: await x.failures(),
      business: await x.business(),
    },
    label,
  );
}
