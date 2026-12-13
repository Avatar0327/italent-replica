import { Alert, Button, Descriptions, Table } from 'antd';
import { useEffect, useState } from 'react';
import { ApiError } from '../foundation/client.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { ui } from '../foundation/messages.js';
import { fieldAccess, type ObjectPermission } from '../foundation/permission-model.js';
import { useRead } from '../part-time/useRead.js';
import { m } from './messages.js';
import { errorKind } from './model.js';
import { settings, type SettingSummary } from './settings-messages.js';

/** 与 fetchObjectPermission 同口径：对象拒权只置灰五项；网络或 5xx 局部重试；会话、租户等错误交回全局。 */
function accessFailure(error: unknown) {
  if (!error) return undefined;
  if (!(error instanceof ApiError) || error.status === 0 || error.status >= 500) return 'retry';
  return ['FORBIDDEN', 'NOT_FOUND', 'PAGE_PERMISSION_REQUIRED'].includes(error.code) ? undefined : 'global';
}

type Row = Record<string, string | number | boolean | null>;
function SettingTable({ setting }: { setting: SettingSummary }) {
  const result = useRead<{ items?: Row[]; entryEmailRules?: Row[] }>(`/api/tenant/${setting.path}`);
  if (result.loading) return <PageState kind="loading" />;
  if (result.error) return <PageState kind={errorKind(result.error)} retry={result.refresh} />;
  const rows = setting.id === 'email' ? result.data?.entryEmailRules : result.data?.items;
  if (!rows) return <PageState kind="forbidden" />;
  const columns = Object.entries(setting.columns ?? {}).map(([key, title]) => ({
    title,
    dataIndex: key,
    render: (v: Row[string]) => (typeof v === 'boolean' ? m.enabled(v) : (v ?? m.empty)),
  }));
  return <Table size="small" rowKey="id" columns={columns} dataSource={rows} pagination={false} />;
}

export function OfferSettings() {
  const [id, setId] = useState(settings[0]!.id);
  const setting = settings.find((s) => s.id === id)!;
  // 仅五项摘要依赖任职设置权限。这里的失败和重试不能替换整个 Shell。
  const code = 'TenantBase.EmploymentSettings';
  const access = useRead<ObjectPermission>(`/api/tenant/permission/me/objects/${code}`);
  const detail = access.data?.objectCode === code && !access.data.summary ? access.data : undefined;
  const denied = ({ field }: SettingSummary) => !!field && !fieldAccess(detail, field).visible;
  const failure = accessFailure(access.error);
  const { ensure } = usePermissions();
  // 会话或租户失效经权限底座重查，由 Shell 接管提示和恢复入口（同 r1）；接管前局部提示不撤。
  // recovery 跳过底座缓存：离职退休设置等页面可能已缓存同一对象，命中缓存就不会写入全局错误（F-650d r4）。
  useEffect(() => {
    if (failure !== 'global') return;
    const controller = new AbortController();
    void ensure(code, controller.signal, 'recovery');
    return () => controller.abort();
  }, [failure, ensure]);
  return (
    <>
      <h1>{m.settings}</h1>
      <p>{m.readonly}</p>
      <div className="offer-settings-layout">
        <nav aria-label={m.settingsNav}>
          {(['Offer管理', '入职'] as const).map((group) => (
            <section key={group}>
              <h2>{group}</h2>
              {group === '入职' && !!failure && (
                <Alert
                  type="warning"
                  message={m.settingsAccessFailed}
                  action={<Button onClick={access.refresh}>{ui.retry}</Button>}
                />
              )}
              {settings
                .filter((s) => s.group === group)
                .map((s) => (
                  <button
                    key={s.id}
                    disabled={denied(s)}
                    onClick={() => setId(s.id)}
                    aria-current={id === s.id ? 'page' : undefined}
                  >
                    {s.title}
                  </button>
                ))}
            </section>
          ))}
        </nav>
        <section className="list-card" role="region" aria-label={m.summary}>
          <p>
            {m.settingsRoot} &gt; {setting.title}
          </p>
          <h2>{setting.title}</h2>
          {setting.labels && (
            <Descriptions
              column={1}
              items={setting.labels.map((label) => ({ key: label, label, children: m.empty }))}
            />
          )}
          {setting.note && <p>{setting.note}</p>}
          {setting.path && !denied(setting) && <SettingTable key={id} setting={setting} />}
          {id === 'collection' && <Button disabled>{m.later(m.collectionLink)}</Button>}
        </section>
      </div>
    </>
  );
}
