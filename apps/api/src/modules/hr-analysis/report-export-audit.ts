import { withTenant, type Db } from '@italent/db';
import { recordOperationLog } from '../../audit/record.js';
import type { MovementFilters } from '../analytics/hr-movement-cohort.js';

interface ExportActor {
  readonly tenantId: string;
  readonly userId: string;
  readonly now: Date;
}

interface FixedReport {
  readonly objectType: string;
  readonly code: string;
  readonly name: string;
  readonly employType?: MovementFilters['employType'];
}

/** F-548 §7.5：文件生成后、交付前提交留痕，F-605 流动报表只额外记录已授权且显式应用的雇佣关系。 */
export function recordReportExport(db: Db, actor: ExportActor, report: FixedReport): Promise<void> {
  return withTenant(db, actor.tenantId, (tx) =>
    recordOperationLog(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      behavior: 'export',
      objectType: report.objectType,
      objectId: report.code,
      summary: `导出${report.name}`,
      attachment: report.employType ? { filter: { employType: report.employType } } : null,
      successCount: 1,
      failureCount: 0,
      occurredAt: actor.now,
    }),
  );
}
