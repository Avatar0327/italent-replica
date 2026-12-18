import { withTenant } from '@italent/db';
import { ROSTER_EXPORT_MAX_ROWS } from '@italent/domain';
import type { Context } from 'hono';
import { recordOperationLog } from '../../audit/record.js';
import type { TenantRouteDeps } from '../../routes.js';
import type { TenantEnv } from '../../tenant-context.js';
import { exportLimitResponse, rosterCsv } from '../hr-analysis/roster-csv.js';

interface ReportCsvJob {
  readonly family: 'hr-structure' | 'hr-movement';
  readonly object: string;
  readonly reportCode: string;
  /** 取服务端实际返回的固定表键。 */
  readonly table?: string;
  readonly name: string;
  readonly asOf: string;
  readonly rowHeader: string;
}

interface ReportCells {
  readonly cells: Readonly<Record<string, number | null>>;
}

interface ReportCsvProjection {
  readonly columns: readonly { readonly key: string; readonly label: string }[];
  readonly rows: readonly (ReportCells & { readonly label: string })[];
  readonly summary?: ReportCells;
}

function uniqueLabels(columns: ReportCsvProjection['columns']) {
  const reserved = new Set(columns.map(({ label }) => label));
  const next = new Map<string, number>();
  return columns.map(({ key, label }) => {
    let index = next.get(label);
    if (index === undefined) {
      next.set(label, 2);
      return { key, label };
    }
    let numbered = `${label}（${index}）`;
    while (reserved.has(numbered)) numbered = `${label}（${++index}）`;
    reserved.add(numbered);
    next.set(label, index + 1);
    return { key, label: numbered };
  });
}

/** 空表只有表头，有数据时合计也占用一条物理行。 */
export function reportCsvLimit(c: Context, dataRows: number, hasSummary: boolean): Response | undefined {
  const total = dataRows + Number(dataRows > 0 && hasSummary);
  return total > ROSTER_EXPORT_MAX_ROWS ? exportLimitResponse(c, total) : undefined;
}

/** F-605 §7：调用方提供服务端已裁剪的单表投影，成功日志提交后才交付附件。 */
export async function exportReportCsv(
  c: Context<TenantEnv>,
  deps: Pick<TenantRouteDeps, 'db'>,
  actor: { readonly tenantId: string; readonly userId: string; readonly now: Date },
  job: ReportCsvJob,
  result: ReportCsvProjection,
) {
  const summary = result.rows.length ? result.summary : undefined;
  const overflow = reportCsvLimit(c, result.rows.length, summary !== undefined);
  if (overflow) return overflow;

  const columns = [{ key: 'rowLabel', label: job.rowHeader }, ...uniqueLabels(result.columns)];
  const rows = result.rows.map(({ label, cells }) => ({ ...cells, rowLabel: label }));
  if (summary) rows.push({ ...summary.cells, rowLabel: '合计' });
  const file = rosterCsv(columns, rows, (_key, value) => (typeof value === 'number' ? value : String(value ?? '')));
  await withTenant(deps.db, actor.tenantId, (tx) =>
    recordOperationLog(tx, {
      tenantId: actor.tenantId,
      actorUserId: actor.userId,
      behavior: 'export',
      objectType: job.object,
      objectId: job.reportCode,
      successCount: 1,
      failureCount: 0,
      summary: `导出${job.name}`,
      occurredAt: actor.now,
    }),
  );

  const fileName = [job.family, job.reportCode, job.table, job.asOf].filter(Boolean).join('-') + '.csv';
  c.header('Content-Type', 'text/csv; charset=utf-8');
  c.header('Content-Disposition', `attachment; filename="${fileName}"`);
  c.header('Cache-Control', 'no-store');
  return c.body(file);
}
