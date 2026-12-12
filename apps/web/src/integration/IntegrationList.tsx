import { useState, type ComponentProps } from 'react';
import { ApiError, pageQuery, type PageResult } from '../foundation/client.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { ListPage } from '../foundation/templates.js';
import { useRead } from '../part-time/useRead.js';
import { m } from './messages.js';

type ListProps<T extends object> = Pick<
  ComponentProps<typeof ListPage<T>>,
  'title' | 'columns' | 'view' | 'actions' | 'selection' | 'filters'
> & { source: string };

export function IntegrationList<T extends object>({ source, columns, ...props }: ListProps<T>) {
  const [page, setPage] = useState({ page: 1, pageSize: 15 });
  const { refresh } = usePermissions();
  const path = `/api/tenant/onboarding/integration/views/${source}?${pageQuery(page)}`;
  const { data, error, loading, refresh: retry } = useRead<PageResult<T>>(path);
  if (error instanceof ApiError && error.status === 403) return <PageState kind="forbidden" refresh={refresh} />;

  const items = data?.items ?? [];
  // 字段只取本页投影，动作列不绑定 dataIndex。裁剪掉 id 时行键也只在本页内使用。
  const visible = columns.filter((column) => {
    const field = 'dataIndex' in column && column.dataIndex;
    return typeof field !== 'string' || items.some((item) => Object.hasOwn(item, field));
  });
  return (
    <ListPage<T>
      {...props}
      data={data ?? { items: [] }}
      columns={items.length && !visible.length ? [{ title: m.noFields }] : visible}
      rowKey={(row) => ('id' in row && typeof row.id === 'string' ? row.id : `${page.page}-${items.indexOf(row)}`)}
      page={page}
      onPageChange={setPage}
      loading={loading}
      error={error}
      retry={retry}
      exportAction={null}
    />
  );
}
