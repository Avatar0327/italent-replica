import { Button } from 'antd';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { usePermissions } from '../foundation/Permissions.js';
import { useSession } from '../foundation/Session.js';
import { xi } from './messages.js';
import { importPath } from './exit-import-model.js';

type DownloadProps = {
  businessId: string;
  file?: 'error-file' | 'source-file';
  fallbackName?: string;
  children: ReactNode;
};

/** F-493 §9.2 / §9.5 共用下载入口，服务端重新验权与判断保留期。 */
export function ImportFileDownload({
  businessId,
  file = 'error-file',
  fallbackName = xi.errorFileName,
  children,
}: DownloadProps) {
  const { tenantId, userId, identityKey } = useSession();
  const { snapshot, loading, error: permissionsError, refresh } = usePermissions();
  const running = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  // scope 随服务端权限快照整体更换，同周期的对象明细加载保持它稳定。
  useLayoutEffect(() => {
    setBusy(false);
    return () => running.current?.abort();
  }, [tenantId, userId, identityKey, businessId, file, snapshot.scope, loading, permissionsError]);
  useLayoutEffect(() => setError(''), [tenantId, userId, identityKey, businessId, file]);
  const download = async () => {
    if (running.current && !running.current.signal.aborted) return;
    const controller = new AbortController();
    running.current = controller;
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`${importPath}/batches/${encodeURIComponent(businessId)}/${file}`, {
        credentials: 'same-origin',
        headers: { 'x-tenant-id': tenantId },
        signal: controller.signal,
      });
      if (!response.ok) {
        const payload = (await response.json().catch(() => null)) as {
          error?: { code?: string; details?: { reason?: string } };
        } | null;
        if (!controller.signal.aborted) {
          setError(
            response.status === 404 &&
              payload?.error?.code === 'NOT_FOUND' &&
              payload.error.details?.reason === 'EXIT_IMPORT_FILE_EXPIRED'
              ? xi.fileExpired
              : xi.fileDownloadFailed,
          );
          if (response.status === 401 || response.status === 403) refresh();
        }
        return;
      }
      if (!response.headers.get('content-type')?.includes('spreadsheetml.sheet')) throw new Error();
      const blob = await response.blob();
      // 刷新权限或切换上下文后，已到达响应头的旧文件也不得被浏览器保存。
      if (controller.signal.aborted) return;
      const disposition = response.headers.get('content-disposition') ?? '';
      const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
      const filename = encoded ? decodeURIComponent(encoded) : /filename="([^"]+)"/i.exec(disposition)?.[1];
      const url = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = filename ?? fallbackName;
        anchor.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 0);
      }
    } catch {
      if (!controller.signal.aborted) setError(xi.fileDownloadFailed);
    } finally {
      if (!controller.signal.aborted) {
        running.current = null;
        setBusy(false);
      }
    }
  };
  return (
    <>
      <Button type="link" loading={busy} disabled={busy} onClick={() => void download()}>
        {children}
      </Button>
      {error && <span role="alert">{error}</span>}
    </>
  );
}
