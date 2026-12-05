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
  locate(tx: Tx, tenantId: string, businessId: string): Promise<ProcessSubject | null>;
  authorizeLaunch(tx: Tx, ctx: BusinessContext, subject: ProcessSubject): Promise<void>;
  checkDuplicate(tx: Tx, ctx: BusinessContext, subject: ProcessSubject): Promise<void>;
  launch(tx: Tx, ctx: BusinessContext, subject: ProcessSubject): Promise<ProcessReference>;
  authorizeReceipt(tx: Tx, ctx: BusinessContext, reference: ProcessReference): Promise<void>;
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
