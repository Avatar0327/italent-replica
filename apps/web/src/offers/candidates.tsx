import { Select } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { m } from '../contracts/messages.js';
import type { PageResult } from '../foundation/client.js';
import { useFormLock } from '../foundation/forms/FormLock.js';
import { useApiClient } from '../foundation/Session.js';
import { errorKind } from './model.js';

type Api = ReturnType<typeof useApiClient>;
type Row = { id?: unknown; name?: unknown; code?: unknown; enabled?: unknown };

/** 与 RefSelect 同一读法：逐页读、至多 5 页；五页全满按读不全报错，不把截断结果当完整候选集合。 */
export async function readCandidates(api: Api, path: string) {
  const rows: Row[] = [];
  for (let page = 1; page <= 5; page++) {
    const { items } = await api.request<PageResult<Row>>(`${path}?page=${page}&pageSize=200`);
    rows.push(...items);
    if (items.length < 200) return rows;
  }
  throw new Error(m.optionsLimit);
}

type Value = string | null;
type Props = { path: string; ariaLabel: string; deny(): void; value?: Value; onChange?(next: Value): void };
// 再次点选当前已选项：值不变、不触发 onChange，单独通知（F-736 r1，部门核验据此作废缓存）。
type Reselect = { onReselect?(): void };
/**
 * 新建表单的候选下拉，显示与 RefSelect 一致（contracts 不改）。区别只在实际候选请求（含分页）返回 403 时
 * 走统一拒权出口，而不是局部报“读取失败”（F-650a2 P2-3(a)）；其余失败仍局部报错。
 */
export function CandidateSelect({ path, ariaLabel, deny, value, onChange, onReselect }: Props & Reselect) {
  const api = useApiClient();
  const refused = useRef(deny);
  refused.current = deny;
  const [state, setState] = useState<{ rows?: Row[]; error?: boolean }>({});
  useEffect(() => {
    let active = true;
    readCandidates(api, path).then(
      (rows) => active && setState({ rows }),
      (e: unknown) => active && (errorKind(e) === 'forbidden' ? refused.current() : setState({ error: true })),
    );
    return () => void (active = false);
  }, [api, path]);
  const lock = useFormLock();
  const options = (state.rows ?? []).map((row) => ({
    value: String(row.id),
    label: String(row.name ?? row.code ?? row.id),
    disabled: row.enabled === false,
  }));
  // 已移出候选的旧值仍显示 ID（同 RefSelect），保存前的部门核验要求重选。
  const extra = value && !options.some((option) => option.value === value) ? [{ value, label: value }] : [];
  return (
    <Select
      showSearch
      allowClear
      aria-label={ariaLabel}
      optionFilterProp="label"
      value={value ?? undefined}
      disabled={lock.disabled}
      onChange={lock.guard((next?: string) => onChange?.(next ?? null))}
      onSelect={(next: string) => next === value && onReselect?.()}
      placeholder={m.choose}
      status={state.error ? 'error' : undefined}
      notFoundContent={state.error ? m.optionsError : m.empty}
      options={[...options, ...extra]}
    />
  );
}
