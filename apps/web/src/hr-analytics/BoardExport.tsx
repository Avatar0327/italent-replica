import { Alert, Button } from 'antd';
import { useState } from 'react';
import { useSession } from '../foundation/Session.js';
import { errorText, type ReportFailure } from '../hr-reports/model.js';
import { useReportRetryWait } from '../hr-reports/ReportReadState.js';
import { readReportFile, useReportFileDownload } from '../hr-reports/report-file.js';
import { m as report } from '../hr-reports/messages.js';
import { readStatus } from './model.js';

export interface BoardExportRequest {
  key: string;
  file: {
    url: string;
    fileName: string;
    reject(error: unknown, retryAt?: number): void;
  };
}

export function BoardExport({ url, fileName, reject, disabled }: BoardExportRequest['file'] & { disabled: boolean }) {
  const { tenantId } = useSession();
  const [failure, setFailure] = useState<ReportFailure>();
  const waiting = useReportRetryWait(failure?.retryAt ?? 0);
  const { busy, save } = useReportFileDownload(waiting || disabled, (result) => {
    const status = readStatus(result?.error);
    if (result) reject(result.error, result.retryAt);
    if (status === 401 || status === 403) return;
    setFailure(result);
  });
  return (
    <div className="hr-board-export" data-board-png="exclude">
      <Button
        loading={busy}
        disabled={waiting || disabled || busy}
        onClick={() =>
          void save(async (signal) => {
            const response = await readReportFile(url, tenantId, signal, 'text/csv');
            return { blob: await response.blob(), name: fileName };
          })
        }
      >
        {report.export}
      </Button>
      {failure && <Alert type="error" role="alert" message={errorText(failure.error, true)} />}
    </div>
  );
}
