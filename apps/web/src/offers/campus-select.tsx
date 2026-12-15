import { Alert, Button, Select, Space } from 'antd';
import { useEffect, useState } from 'react';
import { m as refText } from '../contracts/messages.js';
import type { PageResult } from '../foundation/client.js';
import { useFormLock } from '../foundation/forms/FormLock.js';
import { ui } from '../foundation/messages.js';
import { useApiClient } from '../foundation/Session.js';
import { m, offerForm as t } from './messages.js';
import { apiRoot, errorKind } from './model.js';

type Campus = { id: string; name?: string | null; personalEmail?: string | null; departmentName?: string | null };
type Status = 'loading' | 'ready' | 'error' | 'unavailable';
const PAGE_SIZE = 20;
// 被裁剪为空的段不拼进选项（F-729）：只显示有值的姓名 / 个人邮箱 / 部门。
const labelOf = (row: Campus) =>
  [row.name ?? m.empty, row.personalEmail, row.departmentName].filter(Boolean).join(' · ');

type Props = { value?: string | null; onChange?(next: string | null): void };
/**
 * 校招生提前实习的“*校招Offer”下拉（F-729）：读 F-728 候选接口，关键字防抖后重读首页，“加载更多”追加下一页。
 * 候选接口 403（含 FILTER_FIELD_HIDDEN）按入口不可用就地提示（DEC-1321③），不显示空下拉、不走整页拒权；其余失败可重试。
 */
export function CampusSelect({ value, onChange }: Props) {
  const lock = useFormLock();
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState({ keyword: '', page: 1, attempt: 0 });
  const list = useCampusList(query);
  const [chosen, setChosen] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => {
      const keyword = search.trim();
      setQuery((q) => (q.keyword === keyword ? q : { keyword, page: 1, attempt: 0 }));
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);
  if (list.status === 'unavailable') return <Alert type="warning" showIcon message={t.campusUnavailable} />;
  const options = list.items.map((row) => ({ value: row.id, label: labelOf(row) }));
  // 换关键字后已选项可能不在当前页：沿用选中时的显示文字。
  const extra = value && !options.some((o) => o.value === value) ? [{ value, label: chosen ?? value }] : [];
  const loading = list.status === 'loading';
  // 续页按钮在读取中保留并禁用（同 FilterCandidates），读满总数后才消失。
  const more = list.status !== 'error' && list.items.length < list.total;
  return (
    <>
      <Select
        showSearch
        allowClear
        filterOption={false}
        aria-label={t.campusOffer}
        placeholder={refText.choose}
        value={value ?? undefined}
        disabled={lock.disabled}
        loading={loading}
        onSearch={setSearch}
        onChange={lock.guard((next?: string) => {
          setChosen(options.find((o) => o.value === next)?.label);
          onChange?.(next ?? null);
        })}
        status={list.status === 'error' ? 'error' : undefined}
        notFoundContent={loading ? ui.loading : t.campusEmpty}
        options={[...options, ...extra]}
        popupRender={(menu) => (
          <>
            {menu}
            {more && (
              <Button
                block
                type="link"
                size="small"
                disabled={loading}
                onMouseDown={(e) => e.preventDefault()}
                onClick={nextPage}
              >
                {ui.noticeMore}
              </Button>
            )}
          </>
        )}
      />
      {list.status === 'error' && (
        <Space>
          {t.campusFailed}
          <Button size="small" onClick={() => setQuery((q) => ({ ...q, attempt: q.attempt + 1 }))}>
            {ui.retry}
          </Button>
        </Space>
      )}
    </>
  );
  function nextPage() {
    setQuery((q) => ({ ...q, page: q.page + 1 }));
  }
}

/** 按页读候选：首页替换、后续页追加；403 记为入口不可用，其余失败记为可重试。 */
function useCampusList(query: { keyword: string; page: number; attempt: number }) {
  const api = useApiClient();
  const [list, setList] = useState<{ items: Campus[]; total: number; status: Status }>({
    items: [],
    total: 0,
    status: 'loading',
  });
  useEffect(() => {
    let active = true;
    const params = new URLSearchParams({ page: String(query.page), pageSize: String(PAGE_SIZE) });
    if (query.keyword) params.set('keyword', query.keyword);
    setList((l) => ({ ...l, status: 'loading' }));
    api.request<PageResult<Campus>>(`${apiRoot}/campus-candidates?${params}`).then(
      ({ items, total }) =>
        active &&
        setList((l) => ({
          items: query.page > 1 ? [...l.items, ...items] : items,
          total: total ?? 0,
          status: 'ready',
        })),
      (e: unknown) =>
        active && setList((l) => ({ ...l, status: errorKind(e) === 'forbidden' ? 'unavailable' : 'error' })),
    );
    return () => void (active = false);
  }, [api, query]);
  return list;
}
