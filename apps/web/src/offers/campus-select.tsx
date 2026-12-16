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
type Status = 'loading' | 'ready' | 'error' | 'unavailable' | 'login';
const PAGE_SIZE = 20;
// 被裁剪为空的段不拼进选项（F-729）：只显示有值的姓名 / 个人邮箱 / 部门，三段全空才整体用占位。
const labelOf = (row: Campus) =>
  [row.name, row.personalEmail, row.departmentName].filter(Boolean).join(' · ') || m.empty;

const retry = <Q extends { attempt: number }>(q: Q) => ({ ...q, attempt: q.attempt + 1 });
const nextPage = <Q extends { page: number }>(q: Q) => ({ ...q, page: q.page + 1 });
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
  const [chosen, setChosen] = useState<{ id: string; label: string }>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => {
      const keyword = search.trim();
      setQuery((q) => (q.keyword === keyword ? q : { keyword, page: 1, attempt: 0 }));
    }, 300);
    return () => clearTimeout(timer);
  }, [search]);
  // 候选拒权后旧选择作废（P2-1），由必填拦住提交；结果未知锁定期间不动草稿，保留按原命令查询。
  const stale = list.status === 'unavailable' && !!value && !lock.disabled;
  useEffect(() => void (stale && onChange?.(null)), [stale, onChange]);
  if (list.status === 'unavailable') return <Alert type="warning" showIcon message={t.campusUnavailable} />;
  const options = list.items.map((row) => ({ value: row.id, label: labelOf(row) }));
  // 候选只用本次查询结果（P2-2）；已选不在本页时沿用选中时的文字，恢复的草稿无文字时用占位，不露 ID。
  const label =
    options.find((o) => o.value === value)?.label ?? (chosen && chosen.id === value ? chosen.label : t.campusChosen);
  const loading = list.status === 'loading';
  // 续页按钮在读取中保留并禁用（同 FilterCandidates），读满总数后才消失。
  const more = list.status !== 'error' && list.items.length < list.total;
  // 下拉展开时重试按钮放进弹层并阻止按下失焦（P2-3 r2）：弹层外按下会收起下拉、清空搜索词，防抖后把查询重置为无关键字。
  const again = list.status === 'error' && (
    <Button size="small" onMouseDown={(e) => e.preventDefault()} onClick={() => setQuery(retry)}>
      {ui.retry}
    </Button>
  );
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
        onOpenChange={setOpen}
        onChange={lock.guard((next?: string) => {
          const hit = options.find((o) => o.value === next);
          setChosen(hit && { id: hit.value, label: hit.label });
          onChange?.(next ?? null);
        })}
        status={list.status === 'error' ? 'error' : undefined}
        notFoundContent={loading ? ui.loading : t.campusEmpty}
        options={options}
        labelRender={() => label}
        popupRender={(menu) => (
          <>
            {menu}
            {again}
            {more && (
              <Button
                block
                type="link"
                size="small"
                disabled={loading}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => setQuery(nextPage)}
              >
                {ui.noticeMore}
              </Button>
            )}
          </>
        )}
      />
      {list.status === 'login' && ui.login}
      {list.status === 'error' && (
        <Space>
          {t.campusFailed}
          {!open && again}
        </Space>
      )}
    </>
  );
}

/** 按页读候选：首页替换、后续页追加；403 记为入口不可用，401 记为登录失效，其余失败记为可重试。 */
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
    // 新关键字 / 首页重读先清掉旧结果（P2-3），只有续页读取保留本查询已读页。
    setList((l) => (query.page > 1 ? { ...l, status: 'loading' } : { items: [], total: 0, status: 'loading' }));
    api.request<PageResult<Campus>>(`${apiRoot}/campus-candidates?${params}`).then(
      ({ items, total }) =>
        active &&
        setList((l) => ({
          items: query.page > 1 ? [...l.items, ...items] : items,
          total: total ?? 0,
          status: 'ready',
        })),
      (e: unknown) => {
        const kind = errorKind(e);
        const status = ({ forbidden: 'unavailable', login: 'login' } as Record<string, Status>)[kind] ?? 'error';
        // 登录失效时续页的已读候选也一并清掉（P2-3）。
        if (active) setList((l) => (kind === 'login' ? { items: [], total: 0, status } : { ...l, status }));
      },
    );
    return () => void (active = false);
  }, [api, query]);
  return list;
}
