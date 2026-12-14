import { Select } from 'antd';
import { useEffect, useState, type ComponentProps } from 'react';
import { ApiError, pageQuery, type PageRequest, type PageResult } from '../foundation/client.js';
import { ui } from '../foundation/messages.js';
import { PageState } from '../foundation/PageState.js';
import { usePermissions } from '../foundation/Permissions.js';
import { ListPage } from '../foundation/templates.js';
import { useRead } from '../part-time/useRead.js';
import { m } from './messages.js';

type ListProps<T extends object> = Pick<
  ComponentProps<typeof ListPage<T>>,
  'title' | 'columns' | 'view' | 'actions' | 'selection' | 'filters'
> & {
  source: string;
  /** 页面在动作落定后递增：按当前页码与条数重读，末页纠偏照旧（F-651D）。 */
  reloads?: number;
};

const pageSizes = [15, 20, 50, 100, 200];

export function IntegrationList<T extends object>({ source, columns, reloads, ...props }: ListProps<T>) {
  const [page, setPage] = useState({ page: 1, pageSize: 15 });
  const { refresh } = usePermissions();
  const path = `/api/tenant/onboarding/integration/views/${source}?${pageQuery(page)}`;
  const { data, error, loading, refresh: refreshList } = useRead<PageResult<T>>(path);
  const changePage = (next: PageRequest) => {
    setPage(next);
    // 快速切回相同 URL 时也开启新代次，不能沿用上次完成的结果。
    refreshList();
  };
  const [seen, setSeen] = useState(reloads);
  if (seen !== reloads) {
    setSeen(reloads);
    refreshList();
  }
  const lastPage = data?.total === undefined ? page.page : Math.max(1, Math.ceil(data.total / page.pageSize));
  const correcting = page.page > lastPage;
  useEffect(() => {
    if (correcting) changePage({ ...page, page: lastPage });
  }, [correcting, lastPage, page, changePage]);
  if (error instanceof ApiError && error.status === 403) return <PageState kind="forbidden" refresh={refresh} />;
  if (loading || correcting)
    return (
      <section className="list-page">
        <div className="list-card">
          {/* 页面传入的视图切换随读取中保留，挂起时也能换到别的视图。 */}
          {props.filters && (
            <div className="page-filters" aria-label={ui.filter}>
              {props.filters}
            </div>
          )}
          <PageState kind="loading" />
          <div className="page-toolbar">
            <Select
              size="small"
              aria-label={ui.pageSize}
              value={page.pageSize}
              options={pageSizes.map((value) => ({ value, label: `${value}${ui.perPage}` }))}
              onChange={(pageSize) => changePage({ page: 1, pageSize })}
            />
          </div>
        </div>
      </section>
    );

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
      pageSizes={pageSizes}
      onPageChange={changePage}
      error={error}
      retry={refreshList}
      exportAction={null}
    />
  );
}
