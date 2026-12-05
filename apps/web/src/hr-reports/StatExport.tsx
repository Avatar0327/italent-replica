import { Button, Dropdown } from 'antd';
import type { PersonnelReport } from '@italent/domain';
import { useSession } from '../foundation/Session.js';
import { m } from './messages.js';
import { readReportFile, useReportFileDownload } from './report-file.js';
import { reportUrl, supportsStatExport, type ExportMode, type Filters, type ReportFailure } from './model.js';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function fileNameOf(response: Response) {
  const disposition = response.headers.get('content-disposition') ?? '';
  if (!/^attachment(?:;|$)/i.test(disposition)) return;
  const encoded = /;\s*filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const plain = /;\s*filename="([^"]+)"/i.exec(disposition)?.[1];
  try {
    const name = encoded ? decodeURIComponent(encoded) : plain;
    if (name && !/[\\/]/.test(name)) return name;
  } catch {
    return undefined;
  }
}

/** F-605 §7：新表直接下载 CSV，三张已有工作簿保留原来的两个模式。 */
export function StatExport({
  report,
  filters,
  table,
  scope,
  disabled,
  onFailure,
}: {
  report: PersonnelReport;
  filters: Filters;
  table?: string;
  scope: AbortSignal;
  disabled: boolean;
  onFailure(failure?: ReportFailure): void;
}) {
  const session = useSession();
  const { busy, save } = useReportFileDownload(disabled, onFailure, scope);
  const workbook = supportsStatExport(report.code);
  const start = (mode?: ExportMode) =>
    save(async (signal) => {
      const url = reportUrl(report, table ? { ...filters, table } : filters, undefined, true, mode);
      const response = await readReportFile(url, session.tenantId, signal, workbook ? XLSX : 'text/csv');
      const fallback = report.code === 'quality' ? m.qualityFileName : `${report.name}.xlsx`;
      const name = fileNameOf(response) ?? (workbook ? fallback : undefined);
      if (!name || !name.endsWith(workbook ? '.xlsx' : '.csv')) throw new Error(m.exportFailed);
      const blob = await response.blob();
      if (!blob.size) throw new Error(m.exportFailed);
      return { blob, name };
    });
  if (!workbook)
    return (
      <Button loading={busy} disabled={disabled || busy} onClick={() => void start()}>
        {m.download}
      </Button>
    );
  return (
    <Dropdown
      trigger={['click']}
      disabled={disabled || busy}
      menu={{
        items: [
          { key: 'formula', label: m.downloadFormula },
          { key: 'data', label: m.downloadData },
        ],
        onClick: ({ key }) => void start(key as ExportMode),
      }}
    >
      <Button loading={busy} disabled={disabled || busy}>
        {m.download} ▾
      </Button>
    </Dropdown>
  );
}
