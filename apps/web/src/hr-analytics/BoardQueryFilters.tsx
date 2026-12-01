import { Button } from 'antd';
import { useEffect, useRef, type ComponentProps } from 'react';
import { QueryFilters, type QueryField } from '../hr-reports/ReportFilters.js';
import type { Filters } from '../hr-reports/model.js';
import { m } from './messages.js';
import type { useBoardRead } from './useBoardRead.js';

export type BoardQueryField = QueryField & { availability?: 'loading' | 'unavailable' };
export type BoardMemoryState = ReturnType<typeof useBoardRead>['memory'];
type Props = Omit<ComponentProps<typeof QueryFilters>, 'fields' | 'initial' | 'apply'> & {
  fields: readonly BoardQueryField[];
  memory: BoardMemoryState;
  apply(filters: Filters, customDates: boolean): void;
};

export function BoardQueryFilters({ fields, memory, apply, ...props }: Props) {
  const changedAt = useRef(-1);
  const customDates = () => memory.draft.customDates || changedAt.current === memory.draft.version;
  const saved = memory.pending;
  const required = saved ? fields.filter(({ key, options }) => options && saved[key]) : [];
  const missing = required.some(
    ({ key, options, availability }) => !availability && !options?.some(({ value }) => value === saved?.[key]),
  );
  const unavailable = required.some(({ availability }) => availability === 'unavailable');
  const loading = required.some(({ availability }) => availability === 'loading');
  const valid = saved ? props.validate?.(saved) !== false : false;
  useEffect(() => {
    if (saved && (missing || !valid || (!loading && !unavailable))) {
      memory.resolve(!missing && valid);
    }
  }, [saved, memory, missing, valid, loading, unavailable]);
  return (
    <>
      {memory.invalid && (
        <p role="status" data-board-png="exclude">
          {m.memoryInvalid}
        </p>
      )}
      {saved && unavailable && !missing && <p role="status">{m.memoryUnavailable}</p>}
      <QueryFilters
        {...props}
        key={memory.draft.version}
        fields={fields}
        initial={memory.draft.filters}
        busy={props.busy || Boolean(saved)}
        onEdit={(field, draft) => {
          if (field.type === 'date') changedAt.current = memory.draft.version;
          if (!draft[field.key]) memory.clearIfEmpty(draft, customDates());
        }}
        actions={
          <Button disabled={props.busy || props.submitDisabled} onClick={memory.reset}>
            {m.resetFilters}
          </Button>
        }
        apply={(filters) => apply(filters, customDates())}
      />
    </>
  );
}
