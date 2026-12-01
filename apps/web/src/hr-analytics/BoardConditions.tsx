import { Button, Checkbox, Select, TreeSelect } from 'antd';
import { useState, type ReactNode } from 'react';
import { m as report } from '../hr-reports/messages.js';
import {
  MAX_FIELD_VALUES,
  readConditions,
  valueOperator,
  type BoardCondition,
  type BoardConditionField,
  type BoardOperator,
} from './board-interaction.js';
import { m } from './messages.js';

export type ConditionField = BoardConditionField & {
  loading?: boolean;
  hint?: ReactNode;
  tree?: { id: string; parentId: string | null; title: string; value: string }[];
};

function ConditionControl({
  field,
  condition,
  busy,
  edit,
}: {
  field: ConditionField;
  condition?: BoardCondition;
  busy: boolean;
  edit(condition: BoardCondition | undefined): void;
}) {
  const { key, label, available, includeChildren, loading, options, tree } = field;
  const op = condition?.op ?? 'all';
  const previous = condition && 'values' in condition ? condition : undefined;
  const descendants = previous?.includeChildren ?? includeChildren;
  const disabled = busy || !available;
  const valuesDisabled = disabled || !previous || !options.length;
  const change = (next: BoardOperator) => {
    if (next === 'all') return edit(undefined);
    if (next === 'is_empty' || next === 'not_empty') return edit({ field: key, op: next });
    edit({ field: key, op: next, values: previous?.values ?? [], includeChildren: descendants });
  };
  const values = (next: string[]) => {
    if (previous && !valuesDisabled) edit({ ...previous, values: next });
  };
  const common = {
    'aria-label': label,
    value: available ? (previous?.values ?? []) : [],
    loading,
    disabled: valuesDisabled,
    onChange: values,
    maxCount: MAX_FIELD_VALUES,
    allowClear: true,
    showSearch: true,
  };
  return (
    <div className="hr-board-condition">
      <span>{label}</span>
      <Select<BoardOperator>
        aria-label={m.conditionOperator(label)}
        value={op}
        disabled={disabled}
        options={Object.entries(m.operators).map(([value, label]) => ({
          value,
          label,
          disabled: valueOperator(value as BoardOperator) && !options.length,
        }))}
        onChange={change}
      />
      {tree ? (
        <TreeSelect<string[]>
          {...common}
          multiple
          treeNodeFilterProp="title"
          treeDataSimpleMode={{ id: 'id', pId: 'parentId' }}
          treeData={tree}
        />
      ) : (
        <Select<string[]> {...common} mode="multiple" optionFilterProp="label" options={options} />
      )}
      {includeChildren !== undefined && (
        <Checkbox
          checked={descendants}
          disabled={valuesDisabled}
          aria-label={label + m.descendants}
          onChange={(event) => {
            if (previous) edit({ ...previous, includeChildren: event.target.checked });
          }}
        >
          {m.descendants}
        </Checkbox>
      )}
      {field.hint}
    </div>
  );
}

export function BoardConditions({
  fields,
  initial,
  busy,
  validate,
  apply,
  reset,
  edited,
  restoring,
}: {
  fields: readonly ConditionField[];
  initial?: string;
  busy: boolean;
  validate(conditions: BoardCondition[]): 'limit' | 'invalid' | undefined;
  apply(conditions: BoardCondition[]): void;
  reset(): void;
  edited?(conditions: BoardCondition[]): void;
  restoring?: boolean;
}) {
  const [draft, setDraft] = useState(() => readConditions(initial) ?? []);
  const issue = validate(draft);
  return (
    <form
      className="hr-board-conditions"
      data-board-png="exclude"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && !issue) apply(draft);
      }}
    >
      <div className="hr-board-condition-fields">
        {fields.map((field) => (
          <ConditionControl
            key={field.key}
            field={field}
            condition={draft.find((condition) => condition.field === field.key)}
            busy={busy || !!restoring}
            edit={(condition) => {
              const next = fields.flatMap(({ key }) => {
                const item = key === field.key ? condition : draft.find(({ field }) => key === field);
                return item ? [item] : [];
              });
              setDraft(next);
              edited?.(next);
            }}
          />
        ))}
      </div>
      <div className="hr-board-condition-actions">
        <Button type="primary" htmlType="submit" disabled={busy || !!issue}>
          {report.query}
        </Button>
        <Button disabled={busy} onClick={reset}>
          {m.resetFilters}
        </Button>
        {issue && !restoring && <span role="status">{issue === 'limit' ? m.limit : report.invalid}</span>}
      </div>
    </form>
  );
}

export function AppliedConditions({
  fields,
  conditions,
}: {
  fields: readonly ConditionField[];
  conditions: readonly BoardCondition[];
}) {
  const text = conditions.flatMap((condition) => {
    const field = fields.find(({ key }) => key === condition.field);
    if (!field?.available) return [];
    const head = `${field.label} ${m.operators[condition.op]}`;
    if (!('values' in condition)) return [head];
    const labels = condition.values.map((value) => field.options.find((option) => option.value === value)?.label);
    if (labels.some((label) => !label)) return [];
    const suffix =
      field.includeChildren === undefined
        ? ''
        : `（${(condition.includeChildren ?? field.includeChildren) === false ? m.withoutDescendants : m.descendants}）`;
    return [`${head} ${labels.join('、')}${suffix}`];
  });
  return (
    <p className="hr-board-applied">
      {m.appliedConditions} {text.length ? text.join('；') : m.operators.all}
    </p>
  );
}
