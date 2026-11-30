import type { Session } from '../foundation/Session.js';
import type { Filters } from '../hr-reports/model.js';

const version = 1;
const datePresets = {
  process: { key: 'last30Days', dates: ['from', 'to'] },
  contract: { key: 'thisYear', dates: ['changeFrom', 'changeTo'] },
} as const;
const fields = {
  structure: [
    'institutionId',
    'institutionIncludeChildren',
    'departmentId',
    'departmentIncludeChildren',
    'sequenceId',
    'employmentForm',
    'employmentType',
  ],
  movement: ['departmentId'],
  process: ['category', 'departmentId', ...datePresets.process.dates],
  contract: ['companyId', 'typeId', 'termType', ...datePresets.contract.dates],
};

export type BoardMemoryCode = keyof typeof fields;
type Preset = (typeof datePresets)[keyof typeof datePresets]['key'];
export interface RememberedFilters {
  filters: Filters;
  preset?: Preset;
}
type Scope = Pick<Session, 'tenantId' | 'userId' | 'identityKey'>;
type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export const hasBoardFilter = ({ filters }: RememberedFilters) =>
  Object.entries(filters).some(([key, value]) => value && !key.endsWith('IncludeChildren'));

function presetOf(code: BoardMemoryCode) {
  return code === 'process' || code === 'contract' ? datePresets[code] : undefined;
}

function parse(raw: string, code: BoardMemoryCode): RememberedFilters | undefined {
  const record = JSON.parse(raw) as { version?: unknown; filters?: unknown; preset?: unknown } | null;
  const filters = record?.filters;
  if (record?.version !== version || !filters || typeof filters !== 'object' || Array.isArray(filters)) return;
  const entries = Object.entries(filters);
  if (
    entries.some(
      ([key, value]) =>
        !fields[code].includes(key) ||
        typeof value !== 'string' ||
        (key.endsWith('IncludeChildren') && value !== 'true' && value !== 'false'),
    )
  )
    return;
  const preset = presetOf(code);
  if (record.preset !== undefined && (!preset || record.preset !== preset.key)) return;
  if (preset?.dates.some((key) => Object.hasOwn(filters, key) === Boolean(record.preset))) return;
  return { filters: Object.fromEntries(entries), ...(preset && record.preset ? { preset: preset.key } : {}) };
}

function tryStorage<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch {
    return undefined;
  }
}

export function boardFilterMemory({ tenantId, userId, identityKey }: Scope, code: BoardMemoryCode, store?: Store) {
  const scope = [tenantId, userId, identityKey];
  const key = scope.every(Boolean) && JSON.stringify(['hr-board-filters', version, ...scope, code]);
  const storage = () => store ?? window.localStorage;
  const clear = () => {
    if (key) tryStorage(() => storage().removeItem(key));
  };
  return {
    load() {
      if (!key) return;
      const raw = tryStorage(() => storage().getItem(key));
      if (raw === null || raw === undefined) return;
      const record = tryStorage(() => parse(raw, code));
      if (!record) clear();
      return record;
    },
    save(record: RememberedFilters, succeeded: boolean) {
      if (!key || !succeeded) return;
      if (!hasBoardFilter(record)) return clear();
      const written = tryStorage(() => {
        storage().setItem(key, JSON.stringify({ version, ...record }));
        return true;
      });
      if (!written) clear();
    },
    clear,
  };
}

export function snapshotBoardFilters(
  code: BoardMemoryCode,
  filters: Filters,
  defaults: Filters,
  customDates: boolean,
): RememberedFilters {
  const preset = presetOf(code);
  const dates: readonly string[] = preset?.dates ?? [];
  const usePreset =
    preset &&
    (!dates.some((key) => filters[key]) || (!customDates && dates.every((key) => filters[key] === defaults[key])));
  const values = fields[code].filter((key) => (dates.includes(key) ? !usePreset : Boolean(filters[key])));
  return {
    filters: Object.fromEntries(values.map((key) => [key, filters[key] ?? ''])),
    ...(usePreset ? { preset: preset.key } : {}),
  };
}

export function boardMemoryFilters(defaults: Filters, record: RememberedFilters): Filters {
  return { ...defaults, ...record.filters };
}
