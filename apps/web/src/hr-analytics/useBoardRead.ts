import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useSession } from '../foundation/Session.js';
import type { Filters } from '../hr-reports/model.js';
import { useReportRetryWait } from '../hr-reports/ReportReadState.js';
import { useReportRead } from '../hr-reports/useReportRead.js';
import { boardFilterMemory, boardMemoryFilters, hasBoardFilter, snapshotBoardFilters } from './board-filter-memory.js';
import type { BoardMemoryCode, RememberedFilters } from './board-filter-memory.js';
import { readStatus } from './model.js';

interface BoardResponse {
  asOf: string;
  hasDataPermission: boolean;
}
interface Selection<Target> {
  target: Target;
  asOf: string;
  page: number;
}
type Invalidated = 'forbidden' | 'login' | 'scope';

function detailInvalidation(error: unknown, data?: BoardResponse): Invalidated | undefined {
  if (readStatus(error) === 401) return 'login';
  if (readStatus(error) === 403) return 'forbidden';
  if (data?.hasDataPermission === false) return 'scope';
  return undefined;
}

function useBoardMemory(initial: Filters, code?: BoardMemoryCode) {
  const { tenantId, userId, identityKey } = useSession();
  const storage = useMemo(
    () => code && boardFilterMemory({ tenantId, userId, identityKey }, code),
    [code, tenantId, userId, identityKey],
  );
  const [saved, setSaved] = useState<RememberedFilters | null>();
  useLayoutEffect(() => {
    if (storage) setSaved(storage.load() ?? null);
  }, [storage]);
  const [invalid, setInvalid] = useState(false);
  const [draft, setDraft] = useState({ filters: initial, version: 0, customDates: false });
  const pending = saved ? boardMemoryFilters(initial, saved) : undefined;
  return {
    storage,
    restoring: Boolean(storage && saved !== null),
    controls(run: (filters: Filters) => void, forget: () => void) {
      const replace = (filters: Filters, customDates = false) => {
        setSaved(null);
        setDraft((previous) => ({ filters, customDates, version: previous.version + 1 }));
        run(filters);
      };
      return {
        draft,
        pending,
        invalid,
        resolve(valid: boolean) {
          if (!pending) return;
          if (!valid) storage?.clear();
          setInvalid(!valid);
          replace(valid ? pending : initial, Boolean(valid && saved && !saved.preset));
        },
        clearIfEmpty(filters: Filters, customDates: boolean) {
          if (!code || hasBoardFilter(snapshotBoardFilters(code, filters, initial, customDates))) return;
          storage?.clear();
          forget();
        },
        reset() {
          storage?.clear();
          setInvalid(false);
          replace(initial);
        },
      };
    },
  };
}

export function useBoardRead<Target, Overview extends BoardResponse, Detail extends BoardResponse>(
  initial: Filters,
  overviewUrl: (query: Filters) => string,
  detailUrl: (selection: Selection<Target>, query: Filters) => string | null,
  code?: BoardMemoryCode,
  inlineUrl?: (overview: Overview, query: Filters, page: number) => string | null,
) {
  const { restoring, storage, controls } = useBoardMemory(initial, code);
  const [query, setQuery] = useState<{ filters: Filters; generation: number; remember?: RememberedFilters }>({
    filters: initial,
    generation: 0,
  });
  const [selected, select] = useState<Selection<Target> & { open: boolean }>();
  const [detailGeneration, setDetailGeneration] = useState(0);
  const [invalidated, setInvalidated] = useState<Invalidated>();
  const read = useReportRead<Overview>(invalidated || restoring ? null : overviewUrl(query.filters), query.generation);
  const [inlinePage, setInlinePage] = useState({ page: 1, generation: 0 });
  const inline = useReportRead<Detail>(
    read.data?.hasDataPermission && inlineUrl ? inlineUrl(read.data, query.filters, inlinePage.page) : null,
    inlinePage.generation,
  );
  const inlineInvalidation = detailInvalidation(inline.error, inline.data);
  // 关闭开始时取消读取，选中项留到抽屉过渡结束以完成库内焦点归还。
  const detail = useReportRead<Detail>(
    selected?.open && !inlineInvalidation ? detailUrl(selected, query.filters) : null,
    detailGeneration,
  );

  const currentInvalidation = inlineInvalidation ?? detailInvalidation(detail.error, detail.data);
  const blocked = currentInvalidation ?? invalidated;
  useEffect(() => {
    if (currentInvalidation) setInvalidated(currentInvalidation);
    if (inlineInvalidation) select(undefined);
  }, [currentInvalidation, inlineInvalidation]);
  const retryAt = Math.max(detail.failure?.retryAt ?? 0, read.failure?.retryAt ?? 0, inline.failure?.retryAt ?? 0);
  const [lastRetryAt, setLastRetryAt] = useState(0);
  // 关闭抽屉会清掉明细失败，但不能提前解除 Retry-After。
  if (retryAt > lastRetryAt) setLastRetryAt(retryAt);
  const waiting = useReportRetryWait(Math.max(retryAt, lastRetryAt));
  const data = blocked ? undefined : read.data;
  useLayoutEffect(() => {
    if (query.remember) storage?.save(query.remember, data?.hasDataPermission === true);
  }, [storage, query.remember, data]);

  const changeInlinePage = (page: number) => {
    setInlinePage((previous) => ({ page, generation: previous.generation + 1 }));
  };
  const run = (filters: Filters, remember?: RememberedFilters) => {
    if (inlineUrl) changeInlinePage(1);
    select(undefined);
    setInvalidated(undefined);
    setQuery((previous) => ({ filters, remember, generation: previous.generation + 1 }));
  };
  const changeDetail = (selection: Selection<Target>) => {
    select({ ...selection, open: true });
    setDetailGeneration((generation) => generation + 1);
  };
  return {
    read,
    data,
    filters: query.filters,
    detail,
    selected: inlineInvalidation ? undefined : selected,
    inline,
    inlinePage: inlinePage.page,
    changeInlinePage,
    waiting,
    forbidden: blocked === 'forbidden' || readStatus(read.error) === 403,
    login: blocked === 'login' || readStatus(read.error) === 401,
    noScope: blocked === 'scope' || data?.hasDataPermission === false,
    apply: (filters: Filters, customDates = false) =>
      run(filters, code ? snapshotBoardFilters(code, filters, initial, customDates) : undefined),
    retry: () => run(query.filters, query.remember),
    memory: controls(run, () => setQuery((previous) => ({ ...previous, remember: undefined }))),
    changeDetail,
    detailDrawer: {
      open: selected?.open ?? false,
      onClose: () => select((current) => (current?.open ? { ...current, open: false } : current)),
      afterClose: () => select((current) => (current?.open ? current : undefined)),
    },
  };
}
