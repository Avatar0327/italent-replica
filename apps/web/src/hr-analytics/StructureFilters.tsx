import { MODULE_OBJECTS } from '@italent/domain';
import { useEffect, useLayoutEffect } from 'react';
import { pageQuery, type ApiClient } from '../foundation/client.js';
import { fetchObjectPermission } from '../foundation/permission-snapshot.js';
import type { Filters } from '../hr-reports/model.js';
import {
  boardQueryFits,
  readConditions,
  validBoardValue,
  validConditions,
  type BoardCondition,
} from './board-interaction.js';
import { AppliedConditions, BoardConditions, type ConditionField } from './BoardConditions.js';
import { CandidateHint, useCandidates, type CandidateState, type OrgCandidate } from './BoardCandidates.js';
import type { BoardMemoryState } from './BoardQueryFilters.js';
import { m } from './messages.js';
import { candidateUuid, readStatus, validAsOf } from './model.js';
import { structureOrgUrl, structureOverviewUrl } from './structure-model.js';

interface Candidate {
  id?: string;
  code?: string;
  name?: string;
}

async function readSequences(api: ApiClient, path: string, signal: AbortSignal) {
  const pageSize = 200;
  const items: Candidate[] = [];
  for (let page = 1; page <= 1_000_000; page++) {
    const result = await api.request<{ items: Candidate[]; hasDataPermission: boolean }>(
      `${path}&${pageQuery({ page, pageSize })}`,
      { signal },
    );
    if (!result.hasDataPermission) return { items: [], hasDataPermission: false };
    items.push(...result.items);
    if (result.items.length < pageSize) {
      if (items.length) return { items };
      // 空列表无法从投影辨认可查看的名称与 ID，空值运算也需确认这两项权限。
      const grant = await fetchObjectPermission(api, MODULE_OBJECTS.jobSequence.code, signal);
      return {
        items,
        hasDataPermission: Boolean(grant?.viewableFields.includes('id') && grant.viewableFields.includes('name')),
      };
    }
  }
  return { items: [], hasDataPermission: false };
}

const accepts = {
  institutionId: (id: string) => candidateUuid.test(id),
  departmentId: (id: string) => candidateUuid.test(id),
  sequenceId: (id: string) => candidateUuid.test(id),
  employmentForm: (code: string) => /^[a-z][a-z0-9_-]{0,99}$/.test(code),
  employmentType: (name: string) => name.length <= 200,
};

function candidateField(
  key: keyof typeof accepts,
  state: CandidateState,
  options: ConditionField['options'],
  projected: boolean,
): ConditionField {
  const label = m.filters[key];
  const available = state.available && projected;
  return {
    key,
    label,
    available,
    accepts: accepts[key],
    options: available ? options : [],
    loading: state.loading,
    hint: !available && <CandidateHint label={label} state={state} />,
  };
}

function dictionary(
  key: 'sequenceId' | 'employmentForm' | 'employmentType',
  state: CandidateState<Candidate>,
  property: 'id' | 'code' | 'name',
) {
  const options = state.items.flatMap((item) => {
    const value = item[property];
    return item.name && validBoardValue(value) && accepts[key](value) ? [{ label: item.name, value }] : [];
  });
  return candidateField(key, state, options, options.length === state.items.length);
}

function organization(key: 'institutionId' | 'departmentId', state: CandidateState<OrgCandidate>): ConditionField {
  const tree = state.items
    .filter(({ id, name }) => validBoardValue(id) && accepts[key](id) && name)
    .map(({ id, name, enabled, parentId }) => ({ id, parentId, value: id, title: enabled ? name : m.inactive(name) }));
  const field = candidateField(
    key,
    state,
    tree.map(({ title, value }) => ({ label: title, value })),
    tree.length === state.items.length,
  );
  return { ...field, tree: field.available ? tree : [], includeChildren: true };
}

function filtersOf(asOf: string, conditions: BoardCondition[]): Filters {
  return conditions.length ? { asOf, conditions: JSON.stringify(conditions) } : { asOf };
}

function useStructureCandidates(asOf: string, forbidden: boolean) {
  const org = useCandidates<OrgCandidate>(forbidden ? null : structureOrgUrl(asOf));
  const sequences = useCandidates<Candidate>(
    forbidden ? null : `/api/tenant/job/sequences?${new URLSearchParams({ asOf })}`,
    readSequences,
  );
  const forms = useCandidates<Candidate>(forbidden ? null : '/api/tenant/employment/employment-forms');
  const categories = useCandidates<Candidate>(forbidden ? null : '/api/tenant/employment/employment-types/options');
  const fields = [
    organization('institutionId', org),
    organization('departmentId', org),
    dictionary('sequenceId', sequences, 'id'),
    dictionary('employmentForm', forms, 'code'),
    dictionary('employmentType', categories, 'name'),
  ];
  return { fields, candidates: [org, org, sequences, forms, categories] };
}

export function StructureFilters({
  asOf,
  applied,
  busy,
  forbidden,
  waiting,
  apply,
  memory,
  reject,
}: {
  asOf: string;
  applied?: Filters;
  busy: boolean;
  forbidden: boolean;
  waiting: boolean;
  apply(filters: Filters): void;
  memory: BoardMemoryState;
  reject(error: unknown): void;
}) {
  const { fields, candidates } = useStructureCandidates(asOf, forbidden);
  const pending = readConditions(memory.pending?.conditions);
  const pendingValid = validConditions(pending, fields, false);
  const expired = candidates.find(({ error }) => readStatus(error) === 401)?.error;
  useLayoutEffect(() => {
    if (expired) reject(expired);
  }, [expired, reject]);
  const referenced = candidates.filter(
    (_, index) => pendingValid && pending?.some(({ field }) => field === fields[index]?.key),
  );
  const pendingLoading = referenced.some(({ loading }) => loading);
  const pendingUnavailable = referenced.some(({ availability }) => availability === 'unavailable');
  const applyValid =
    validAsOf(asOf) &&
    validConditions(pending, fields) &&
    boardQueryFits(structureOverviewUrl(filtersOf(asOf, pending ?? [])));
  useEffect(() => {
    if (memory.pending && !forbidden && !pendingLoading && !pendingUnavailable) memory.resolve(applyValid);
  }, [memory, forbidden, pendingLoading, pendingUnavailable, applyValid]);
  if (forbidden) return null;
  return (
    <>
      {memory.invalid && (
        <p role="status" data-board-png="exclude">
          {m.memoryInvalid}
        </p>
      )}
      {memory.pending && pendingUnavailable && (
        <p role="status" data-board-png="exclude">
          {m.memoryUnavailable}
        </p>
      )}
      <BoardConditions
        key={memory.draft.version}
        fields={fields}
        initial={memory.draft.filters.conditions}
        busy={busy || waiting}
        restoring={Boolean(memory.pending)}
        validate={(conditions) => {
          if (memory.pending || !validAsOf(asOf) || !validConditions(conditions, fields)) return 'invalid';
          if (!boardQueryFits(structureOverviewUrl(filtersOf(asOf, conditions)))) return 'limit';
        }}
        apply={(conditions) => apply(filtersOf(asOf, conditions))}
        reset={memory.reset}
        edited={(conditions) => {
          if (!conditions.length) memory.clearIfEmpty({}, false);
        }}
      />
      {applied && <AppliedConditions fields={fields} conditions={readConditions(applied.conditions) ?? []} />}
    </>
  );
}
