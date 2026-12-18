import type { Tx } from '@italent/db';
import type { BusinessType } from '../approval/adapters.js';
import type { BusinessContext } from '../job/context.js';

interface ProcessSubject {
  readonly employeeId: string;
  readonly staffId: string;
}

interface ProcessReference {
  readonly businessId: string;
  readonly approvalInstanceId: string;
}

/** F-617 §1 / §3：业务归属方以原授权和同一事务实现端口，调用方提供当前成员与可信的员工周期。 */
export interface IntegrationProcessAdapter {
  readonly businessType: BusinessType;
  /** 按租户锁定源业务单并返回员工与任职周期；无法定位时返回 null。 */
  locate(tx: Tx, tenantId: string, businessId: string): Promise<ProcessSubject | null>;
  /** 复核原入口的 CRUD、功能、目标范围及载荷字段的写权；只看字段，不读试用信息等业务数据；此步无写入。 */
  authorizeLaunch(tx: Tx, ctx: BusinessContext, subject: ProcessSubject): Promise<void>;
  /** 互斥检查：冲突原单按原入口对发起人不可见时，与目标越范围同形拒绝，不披露原单（DEC-1016）。 */
  checkDuplicate(tx: Tx, ctx: BusinessContext, subject: ProcessSubject): Promise<void>;
  /** 走原入口的业务版本、当前发布版本与首节点校验；审批 started outbox 沿用本命令 ID。 */
  launch(tx: Tx, ctx: BusinessContext, subject: ProcessSubject): Promise<ProcessReference>;
  /**
   * 回查、重放与批准回执的现权复核：先按调用方已核实的计划员工验员工范围，再读原单验写范围，字段写权只看字段，
   * 不读试用信息。403/404 只用于明确拒权，读失败须抛出。
   */
  authorizeReceipt(tx: Tx, ctx: BusinessContext, subject: ProcessSubject, reference: ProcessReference): Promise<void>;
  /** false 表示已确认业务收口且任何原入口都不能恢复；状态未知时须抛出。 */
  canResubmit(tx: Tx, ctx: BusinessContext, reference: ProcessReference): Promise<boolean>;
  close(
    tx: Tx,
    ctx: BusinessContext,
    reference: ProcessReference,
    reason: 'terminate' | 'exit',
  ): Promise<'closed' | 'preserved'>;
}

export type IntegrationProcessRegistrations = Readonly<
  Record<string, { readonly enabled: boolean; readonly adapter?: Partial<IntegrationProcessAdapter> }>
>;
