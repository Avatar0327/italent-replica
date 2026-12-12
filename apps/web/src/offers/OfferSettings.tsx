import { Button, Descriptions, Table } from 'antd';
import { useState } from 'react';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { useRead } from '../part-time/useRead.js';
import { m } from './messages.js';
import { errorKind } from './model.js';
import { settings, type SettingSummary } from './settings-messages.js';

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
  const access = usePermissions('TenantBase.EmploymentSettings');
  const denied = ({ field }: SettingSummary) => !!field && (!access.field(field).visible || !!access.error);
  return (
    <>
      <h1>{m.settings}</h1>
      <p>{m.readonly}</p>
      <div className="offer-settings-layout">
        <nav aria-label={m.settingsNav}>
          {(['Offer管理', '入职'] as const).map((group) => (
            <section key={group}>
              <h2>{group}</h2>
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
