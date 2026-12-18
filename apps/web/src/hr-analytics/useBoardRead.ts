import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useSession } from '../foundation/Session.js';
import type { Filters } from '../hr-reports/model.js';
import { useReportRetryWait } from '../hr-reports/ReportReadState.js';
import { useReportRead } from '../hr-reports/useReportRead.js';
import { boardFilterMemory, boardMemoryFilters, hasBoardFilter, snapshotBoardFilters } from './board-filter-memory.js';
import type { BoardMemoryCode, RememberedFilters } from './board-filter-memory.js';
import { readStatus } from './model.js';
import type { BoardExportRequest } from './BoardExport.js';
import { boardQueryFits, withBoardPoint, type BoardPoint } from './board-interaction.js';

interface BoardResponse {
  asOf: string;
  hasDataPermission: boolean;
  from?: string;
  to?: string;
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

type OverviewPath = (filters: Filters, points: readonly BoardPoint[]) => string;
type DetailPath<Target> = (
  selection: Selection<Target>,
  filters: Filters,
  points: readonly BoardPoint[],
) => string | null;
type InlinePath<Overview> = (
  overview: Overview,
  filters: Filters,
  page: number,
  points: readonly BoardPoint[],
) => string | null;
interface BoardRequest {
  filters: Filters;
  points: readonly BoardPoint[];
  generation: number;
  remember?: RememberedFilters;
}

function exportRequest(
  detailPath: string | null,
  { key, data }: { key: string; data?: BoardResponse },
  reject: BoardExportRequest['file']['reject'],
): BoardExportRequest | undefined {
  if (!detailPath || !data?.hasDataPermission) return;
  // 明细请求已绑定已应用筛选和原钻取键。文件只去掉分页，时点和流程窗口取成功回执。
  const [path, search] = detailPath.split('?', 2);
  const params = new URLSearchParams(search);
  params.delete('page');
  params.delete('pageSize');
  params.set('asOf', data.asOf);
  if (data.from !== undefined) params.set('from', data.from);
  if (data.to !== undefined) params.set('to', data.to);
  const [board, , code] = path!.split('/').slice(-3);
  return { key, file: { url: `${path}/export?${params}`, fileName: `${board}-${code}-${data.asOf}.csv`, reject } };
}

function useBoardOutlets<Target, Overview extends BoardResponse, Detail extends BoardResponse>(
  query: BoardRequest,
  restoring: boolean,
  conditional: boolean,
  overviewUrl: OverviewPath,
  detailUrl: DetailPath<Target>,
  inlineUrl?: InlinePath<Overview>,
) {
  const [selected, select] = useState<Selection<Target> & { open: boolean }>();
  const [detailGeneration, setDetailGeneration] = useState(0);
  const [inlinePage, setInlinePage] = useState({ page: 1, generation: 0 });
  const [invalidated, setInvalidated] = useState<Invalidated>();
  const [lastRetryAt, setLastRetryAt] = useState(0);
  const { filters, points, generation } = query;
  const read = useReportRead<Overview>(invalidated || restoring ? null : overviewUrl(filters, points), generation);
  const inlinePath =
    read.data?.hasDataPermission && inlineUrl ? inlineUrl(read.data, filters, inlinePage.page, points) : null;
  const inline = useReportRead<Detail>(inlinePath, inlinePage.generation);
  const inlineInvalidation = detailInvalidation(inline.error, inline.data);
  // 关闭开始时取消读取，选中项留到抽屉过渡结束以完成库内焦点归还。
  const detailPath = selected?.open && !inlineInvalidation ? detailUrl(selected, filters, points) : null;
  const detail = useReportRead<Detail>(detailPath, detailGeneration);
  const current = inlineInvalidation ?? detailInvalidation(detail.error, detail.data);
  const blocked = current ?? invalidated;
  useEffect(() => {
    if (current) setInvalidated(current);
    if (inlineInvalidation || (conditional && current)) select(undefined);
  }, [conditional, current, inlineInvalidation]);
  const retryAt = Math.max(detail.failure?.retryAt ?? 0, read.failure?.retryAt ?? 0, inline.failure?.retryAt ?? 0);
  // 关闭抽屉会清掉明细失败，但不能提前解除 Retry-After。
  if (retryAt > lastRetryAt) setLastRetryAt(retryAt);
  const waiting = useReportRetryWait(Math.max(retryAt, lastRetryAt));
  const data = blocked ? undefined : read.data;
  const changeInlinePage = (page: number) =>
    setInlinePage((previous) => ({ page, generation: previous.generation + 1 }));
  function rejectRead(error: unknown, retryAt = 0) {
    if (retryAt) setLastRetryAt((previous) => Math.max(previous, retryAt));
    const reason = detailInvalidation(error);
    if (reason) {
      select(undefined);
      setInvalidated(reason);
    }
  }
  return {
    read,
    data,
    detail,
    detailExport: data?.hasDataPermission ? exportRequest(detailPath, detail, rejectRead) : undefined,
    inline,
    inlineExport: data?.hasDataPermission ? exportRequest(inlinePath, inline, rejectRead) : undefined,
    selected: inlineInvalidation || (conditional && blocked) ? undefined : selected,
    inlinePage: inlinePage.page,
    changeInlinePage,
    waiting,
    forbidden: blocked === 'forbidden' || readStatus(read.error) === 403,
    login: blocked === 'login' || readStatus(read.error) === 401,
    noScope: blocked === 'scope' || data?.hasDataPermission === false,
    changeDetail(selection: Selection<Target>) {
      select({ ...selection, open: true });
      setDetailGeneration((previous) => previous + 1);
    },
    detailDrawer: {
      open: selected?.open ?? false,
      onClose: () => select((current) => (current?.open ? { ...current, open: false } : current)),
      afterClose: () => select((current) => (current?.open ? current : undefined)),
    },
    resetOutlets() {
      if (inlineUrl) changeInlinePage(1);
      select(undefined);
      setInvalidated(undefined);
    },
    rejectRead,
  };
}

export function useBoardRead<Target, Overview extends BoardResponse, Detail extends BoardResponse>(
  initial: Filters,
  overviewUrl: OverviewPath,
  detailUrl: DetailPath<Target>,
  code?: BoardMemoryCode,
  inlineUrl?: InlinePath<Overview>,
  linked = false,
) {
  const { restoring, storage, controls } = useBoardMemory(initial, code);
  const [query, setQuery] = useState<BoardRequest>({ filters: initial, points: [], generation: 0 });
  const [limit, setLimit] = useState(false);
  const conditional = linked && (Boolean(query.filters.conditions) || query.points.length > 0);
  const { resetOutlets, ...outlets } = useBoardOutlets<Target, Overview, Detail>(
    query,
    restoring,
    conditional,
    overviewUrl,
    detailUrl,
    inlineUrl,
  );
  const { data, waiting } = outlets;
  useLayoutEffect(() => {
    if (query.remember) storage?.save(query.remember, data?.hasDataPermission === true);
  }, [storage, query.remember, data]);

  const run = (filters: Filters, remember?: RememberedFilters, points: readonly BoardPoint[] = []) => {
    if (linked && !boardQueryFits(overviewUrl(filters, points))) return setLimit(true);
    setLimit(false);
    resetOutlets();
    setQuery((previous) => ({ filters, points, remember, generation: previous.generation + 1 }));
  };
  const changePoints = (points: readonly BoardPoint[] | undefined) => {
    if (!data?.hasDataPermission || waiting) return;
    if (!points) return setLimit(true);
    run({ ...query.filters, asOf: data.asOf }, query.remember, points);
  };
  return {
    ...outlets,
    filters: query.filters,
    points: data ? query.points : [],
    conditional,
    limit,
    togglePoint: (point: BoardPoint) => changePoints(withBoardPoint(query.points, point)),
    clearPoints: () => changePoints([]),
    apply: (filters: Filters, customDates = false) =>
      run(filters, code ? snapshotBoardFilters(code, filters, initial, customDates) : undefined),
    retry: () => run(query.filters, query.remember, query.points),
    memory: controls(run, () => setQuery((previous) => ({ ...previous, remember: undefined }))),
    changeDetail(selection: Selection<Target>) {
      const url = linked ? detailUrl(selection, query.filters, query.points) : null;
      if (url && !boardQueryFits(url)) return setLimit(true);
      setLimit(false);
      outlets.changeDetail(selection);
    },
  };
}
