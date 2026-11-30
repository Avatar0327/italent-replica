import { sql, withTenant, type Db } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { AppError } from '../../../apps/api/src/errors.js';
import { activeTenants } from '../../../apps/api/src/modules/employment/active-tenants.js';
import type { EntryCaseWriteRef } from '../../../apps/api/src/modules/employment/onboarding-entry-port.js';
import { rowsOf } from '../../../apps/api/src/modules/employment/read-model.js';
import { lockEmploymentEmployee } from '../../../apps/api/src/modules/employment/record-store.js';
import { startEntryPreparations } from '../../../apps/api/src/modules/onboarding/preparation-remind.js';
import { SYSTEM_USER_ID } from '../../../apps/api/src/system-actor.js';

/**
 * 仅测试用的发起驱动（16a-3b1 不含定时生产注册，3b2 恢复后改回生产轮询）：
 * 对租户内每个待入职阶段按时钟的业务日调一次自动模式发起内核，窗口语义（预定 / 开启）与生产一致。
 */
export async function driveLaunch(db: Db, tenantId: string, now: Date) {
  for await (const tenant of activeTenants(db, tenantId)) {
    const day = tenantLocalDate(now, tenant.timezone);
    const refs = await withTenant(db, tenantId, async (tx) =>
      rowsOf<EntryCaseWriteRef>(
        await tx.execute(sql`
          SELECT c.id AS "caseId", c.revision AS "caseRevision", c.employee_id AS "employeeId",
            b.id AS "businessId", b.revision AS "businessRevision"
          FROM onboarding_entry_cases c
          JOIN employment_business_objects b ON b.tenant_id=c.tenant_id AND b.id=c.current_business_id
          WHERE c.tenant_id=${tenantId} AND c.state='pending' ORDER BY c.id`),
      ),
    );
    for (const ref of refs) {
      const ctx = {
        tenantId,
        timezone: tenant.timezone,
        userId: SYSTEM_USER_ID,
        now,
        commandId: `be16-prep-launch:${ref.caseId}:${day}`,
        expectedRevision: 0,
      };
      try {
        await withTenant(db, tenantId, async (tx) => {
          await lockEmploymentEmployee(tx, ctx, ref.employeeId);
          await startEntryPreparations(tx, ctx, ref, 'auto');
        });
      } catch (error) {
        // 候选已改期 / 取消 / 被他人先处理时跳过，与生产候选过期语义一致
        if (!(error instanceof AppError && (error.status === 409 || error.status === 404))) throw error;
      }
    }
  }
}
