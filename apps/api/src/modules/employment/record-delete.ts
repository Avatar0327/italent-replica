/**
 * F-361① S2：档案页签删除任职记录 `DELETE /records/:id` 的请求归一化与执行体（拒绝投影见 record-delete-disclosure.ts）
 * （docs/08_设计/F-361_删除任职记录_设计.md §1.2 / §2.3，DEC-939 U2-B / U3-B / U7-A，DEC-1026）。
 * 删除内核仍是通用的 transitionEmployment（墓碑、时间轴重算、联动 / 在途申请 / 前驱可见等守卫都在其中），本文件只补
 * 新路由自己的判定：有效且非离职 / 退休记录、员工不被删空、原因归一化。
 */
import { sql, type Tx } from '@italent/db';
import { z } from 'zod';
import { AppError } from '../../errors.js';
import { isExitKind } from './exit-gate.js';
import { lockEmploymentBusiness, rowsOf } from './record-store.js';
import { isOnTimeline } from './timeline.js';
import { transitionEmployment } from './transitions.js';
import type { EmploymentContext } from './types.js';

/** 删除原因的字数上限（DEC-939 U3-B）。 */
export const DELETE_REASON_MAX = 200;

const bodySchema = z.strictObject({ reason: z.string().optional(), confirmed: z.boolean().optional() });

export interface RecordDeleteInput {
  readonly reason?: string;
  readonly confirmed?: boolean;
}

/**
 * 请求体只认 reason / confirmed；原因首尾去空白，超 200 字首次提交即 400，去空白后为空等同未填。
 * 指纹取归一化后的值：同键换另一非空原因报幂等冲突，省略 / 纯空白与未填同指纹。
 */
export function normalizeRecordDelete(body: unknown): RecordDeleteInput {
  const parsed = bodySchema.safeParse(body ?? {});
  if (!parsed.success) throw new AppError('VALIDATION_FAILED', '请求字段不合法', parsed.error.issues);
  const reason = parsed.data.reason?.trim();
  if (reason !== undefined && [...reason].length > DELETE_REASON_MAX)
    throw new AppError('VALIDATION_FAILED', `删除原因不能超过 ${DELETE_REASON_MAX} 个字`);
  return {
    ...(reason ? { reason } : {}),
    ...(parsed.data.confirmed === undefined ? {} : { confirmed: parsed.data.confirmed }),
  };
}

/**
 * 首次执行体（命令台账命中重放时不会进来）：先取员工锁与业务头锁，再判状态与种类、再数时间轴，最后交通用删除内核。
 * 唯一记录判定必须在锁后：锁前数会让两个并发请求各看到两条而把员工删空；放进守卫则会让丢回执的原键重提被误拒（§1.2）。
 */
export async function deleteEmploymentRecord(tx: Tx, ctx: EmploymentContext, id: string, input: RecordDeleteInput) {
  const business = await lockEmploymentBusiness(tx, ctx, id);
  // DEC-1026 ③：与 PATCH /records/:id 同口径（409 CONFLICT），不新增原因码；离职 / 退休走各自的撤销入口
  if (business.state !== 'effective' || isExitKind(business.payload.kind))
    throw new AppError('CONFLICT', '只能删除有效任职记录');
  await assertNotSoleRecord(tx, ctx, business.employeeId, id);
  return transitionEmployment(tx, ctx, {
    id,
    action: 'delete',
    ...(input.reason ? { deleteReason: input.reason } : {}),
  });
}

/** U7-A：时间轴行数 = 1 且这条就在时间轴上时拒绝；被离职摘下的未来调动不在时间轴上，删它不会删空员工。 */
async function assertNotSoleRecord(tx: Tx, ctx: EmploymentContext, employeeId: string, id: string) {
  const [row] = rowsOf<{ count: number }>(
    await tx.execute(sql`SELECT count(*)::int AS count FROM employment_timeline
      WHERE tenant_id=${ctx.tenantId} AND employee_id=${employeeId}::uuid`),
  );
  if (Number(row?.count ?? 0) === 1 && (await isOnTimeline(tx, ctx.tenantId, id)))
    throw new AppError('CONFLICT', '员工只剩这一条任职记录，不能在档案中删除；录错的字段请用“编辑任职”改正', {
      reason: 'EMPLOYMENT_SOLE_RECORD',
    });
}
