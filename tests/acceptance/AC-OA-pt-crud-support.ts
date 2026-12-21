/**
 * BE-11e2-1c 兼职明细增删改的直调夹具（路由 22～24 随 1d 注册）：组织调整草稿世界（headWorld 的 access 控制按钮 / 字段 /
 * 组织与任职范围）+ 一名在 a 入职的员工与一条兼职记录；`apply` 直接调服务，AppError 转成与路由同形的回执。
 */
import { randomUUID } from 'node:crypto';
import type { orgAdjustmentPartTimeItems } from '@italent/db';
import { withTenant, type Db } from '@italent/db';
import { ORG_ADJUSTMENT_OBJECT_CODE } from '@italent/domain';
import { AppError } from '../../apps/api/src/errors.js';
import {
  applyPartTimeItem,
  loadPartTimes,
  partTimeAdd,
  partTimePatch,
} from '../../apps/api/src/modules/org-adjustment/part-time-items.js';
import { itemsWorld } from './AC-OA-items-support.js';
import { insertPartTimeRecord } from './AC-PT-support.js';
import { uniqueSuffix } from './support/unique.js';

/** 调用方自带的别的按钮（r2 P2-2：服务自绑 EditAdjustOrgDetailBtn@detail，传什么都不替换）。 */
export const APPROVE_BUTTON = [ORG_ADJUSTMENT_OBJECT_CODE, 'EditApprovalIngApply', 'detail'] as const;
export interface Receipt {
  readonly status: number;
  readonly body?: { adjustmentId: string; revision: number; change: { before: unknown; after: Row | null } };
  readonly error?: { code: string; message: string; details?: unknown };
}
type Row = typeof orgAdjustmentPartTimeItems.$inferSelect;
interface Options {
  readonly user?: string;
  readonly revision?: number;
  readonly rowButton?: typeof APPROVE_BUTTON;
}

export async function ptCrudWorld(db: Db, label: string) {
  const w = await itemsWorld(db, label);
  const employee = await w.employee(`兼职员工${uniqueSuffix()}`);
  await w.hire(employee.id, { departmentId: w.a });
  const employeeId = employee.id;
  const inTenant = <T>(work: Parameters<typeof withTenant<T>>[2]) => withTenant(db, w.tenant.id, work);
  /** 可信造数：该员工在 departmentId 的一条进行中的兼职（开始日早于生效日）。 */
  const record = (departmentId: string, who = employeeId) =>
    inTenant((tx) => insertPartTimeRecord(tx, { tenantId: w.tenant.id, employeeId: who, departmentId, endDate: null }));
  const draft = async (range = [w.a, w.b]) => (await w.created(w.head({ adjustmentRange: range }))).id;

  async function apply(
    id: string,
    operation: 'add' | 'patch' | 'delete',
    body: object,
    itemId?: string,
    o: Options = {},
  ) {
    const input =
      operation === 'add' ? partTimeAdd.parse(body) : operation === 'patch' ? partTimePatch.parse(body) : {};
    const ctx = {
      tenantId: w.tenant.id,
      userId: o.user ?? w.hr.id,
      timezone: 'Asia/Shanghai',
      expectedRevision: o.revision ?? (await w.stored(id))!.revision,
      now: w.clock(),
      commandId: randomUUID(),
    };
    const deps = { db, authorize: w.authorize, clock: w.clock };
    const applied = {
      id,
      itemId: itemId ?? null,
      operation,
      input,
      ...(o.rowButton ? { rowButton: o.rowButton } : {}),
    };
    try {
      return (await inTenant((tx) => applyPartTimeItem(tx, deps, ctx, applied))) as Receipt;
    } catch (error) {
      if (!(error instanceof AppError)) return { status: 500, error: { code: 'INTERNAL', message: String(error) } };
      return { status: error.status, error: { code: error.code, message: error.message, details: error.details } };
    }
  }
  /** 新增一行并断言 201，返回行。 */
  async function added(id: string, body: object): Promise<Row> {
    const res = await apply(id, 'add', body);
    if (res.status !== 201) throw new Error(JSON.stringify(res));
    return res.body!.change.after!;
  }
  /** 直接用产品的 loadPartTimes（r2 P3：顺序断言验产品的 ORDER BY，不用夹具自己的）。 */
  const rows = (id: string) => inTenant((tx) => loadPartTimes(tx, w.tenant.id, id));
  /** 本单状态：兼职行、revision、明细审计条数（拒绝路径断言“什么都没变”）。 */
  const state = async (id: string) => ({
    rows: await rows(id),
    revision: (await w.stored(id))!.revision,
    audits: (await w.itemAudits(id)).length,
  });
  return { ...w, employeeId, inTenant, record, draft, apply, added, rows, state };
}

export type PtCrudWorld = Awaited<ReturnType<typeof ptCrudWorld>>;

/** 错误回执的可比较形态：code / message / details 逐字节。 */
export const errorBytes = (res: Receipt) => JSON.stringify([res.status, res.error]);
