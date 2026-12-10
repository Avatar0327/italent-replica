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
 * 两个世界的编号、工号与文案不同：按形状归一，其余逐字比较。员工修订号随“多建了一张目标”而不同，那是夹具自己造成的
 * 差异：只扣掉各自审批前的基线，剩下的增量（迟到调动自己写出来的修订）仍逐字比较，不再整体抹平（第 4 轮）。
 */
export const normalized = (value: unknown, label: string, revisionBase = 0) =>
  JSON.parse(
    JSON.stringify(value)
      .replaceAll(UUID, '<id>')
      .replaceAll(label, '<label>')
      .replace(/APV_[0-9a-f]{32}/g, '<jobNumber>')
      .replace(/"employeeRevision":(\d+)/g, (_, n: string) => `"employeeRevision":${Number(n) - revisionBase}`),
  ) as unknown;

/**
 * 字段来源接口的归一化（第 6 轮 P2-1）：不用整体 UUID 通配——通配会把“一边是某个 ID、另一边是别的 ID”也抹平，
 * 来源业务 ID 随隐藏记录变化时测试看不见。这里只把两个世界里已知的对应夹具 ID 映射成同一角色名，
 * 映射表之外的 UUID 原样保留，两个世界不一致就会被逐字比出来。
 */
export const sceneIds = (x: Scene, extra: Readonly<Record<string, string>> = {}): Readonly<Record<string, string>> => ({
  [x.application.id]: 'L',
  [x.employee.id]: 'E',
  [x.from]: 'from',
  [x.to]: 'to',
  ...(x.landedId ? { [x.landedId]: 'D' } : {}),
  ...(x.elsewhere ? { [x.elsewhere]: 'elsewhere' } : {}),
  ...extra,
});

/** 已知夹具 ID 映射 + 审批实例 ID（每个世界各自一张审批单，是夹具造成的对应关系）。 */
export const knownIds = async (x: Scene) => sceneIds(x, { [(await x.instance()).id]: 'instance' });

export const normalizedKnown = (
  value: unknown,
  label: string,
  ids: Readonly<Record<string, string>>,
  revisionBase = 0,
) =>
  JSON.parse(
    Object.entries(ids)
      .reduce((text, [id, role]) => text.replaceAll(id, `<${role}>`), JSON.stringify(value))
      .replaceAll(label, '<label>')
      .replace(/APV_[0-9a-f]{32}/g, '<jobNumber>')
      .replace(/"employeeRevision":(\d+)/g, (_, n: string) => `"employeeRevision":${Number(n) - revisionBase}`),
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
  options: {
    readonly approver?: Parameters<Scene['restrict']>[1];
    /** 读详情的受限读者的范围部门（默认只含调入部门；含调出部门时 H 可见，第 4 轮 P2-3）。 */
    readonly readerOrgs?: readonly string[];
  } = {},
) {
  const revisionBase = await employeeRevision(x);
  x.restrict([x.to], options.approver);
  const approved = await x.w.json<InstanceView>(await x.approve());
  x.restrict([x.to]);
  const retried = await x.retry();
  const retryBody = await retried.json();
  x.restrict(options.readerOrgs ?? [x.to], { currentEmployment: false, entry: true });
  const detail = await x.read(`/businesses/${x.application.id}`);
  const todos = await x.read('/activation-todos');
  const origins = await x.read(`/businesses/${x.application.id}/field-origins`);
  // 字段来源单独走“只映射已知 ID”的归一化（第 6 轮）：其余出口含审批实例、节点、待办等编号，仍按形状归一
  const originsView = { status: origins.status, body: await origins.json() };
  return {
    rest: normalized(
      {
        approved,
        retry: { status: retried.status, body: retryBody },
        detail: { status: detail.status, body: await detail.json() },
        todos: { status: todos.status, body: await todos.json() },
        failures: await x.failures(),
        business: await x.business(),
      },
      label,
      revisionBase,
    ),
    origins: normalizedKnown(originsView, label, await knownIds(x), revisionBase),
  };
}

/** 员工当前修订号（HR 全范围读）：两个世界各自的审批前基线。 */
export async function employeeRevision(x: Scene) {
  const body = await x.w.json<{ revision: number }>(
    await x.w.request(x.w.hr.id, 'GET', `/api/tenant/employment/employees/${x.employee.id}`),
  );
  return body.revision;
}
