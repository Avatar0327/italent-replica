import { Button, ConfigProvider, Descriptions, Form, Select, Space } from 'antd';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormField } from '../foundation/FormOverlay.js';
import { useFormLock } from '../foundation/forms/FormLock.js';
import { messages } from '../foundation/forms/messages.js';
import type { Submission } from '../foundation/forms/store.js';
import { changedFields, type Values } from '../foundation/forms/values.js';
import { ReferenceSelect } from '../job/JobEditor.js';
import { pageText } from '../job/messages.js';
import { referencePath, type JobRow } from '../job/page-model.js';
import { PersonName } from '../org/PersonFields.js';
import { useRemote } from '../org/page-support.js';
import { EMPLOYMENT_API, TRANSFER_API } from '../transfer/api.js';
import { jobReferences } from '../transfer/messages.js';
import type { TransferCatalog } from '../transfer/types.js';
import { RefSelect, refField } from './CreateActions.js';
import { text } from './messages.js';
import {
  isDeactivationTransfer,
  itemValues,
  linkageInputs,
  missing,
  retargetFields,
  transferBody,
  type OrgItem,
  type PreviewNode,
} from './model.js';
import type { Items } from './PositionItems.js';
import { linkageDifferences, linkageFields, linkageLabels } from './TransferLinkage.js';

export const catalogPath = TRANSFER_API + '/catalog?initiator=hr&effectiveDate=';
export const people = ['employeeId', 'directManagerId', 'dottedManagerId'];
const labels = { ...text.transferFields, positionItemId: text.localPosition };
const references = [
  'employeeId',
  'departmentId',
  'transferTypeCode',
  'positionId',
  'positionItemId',
  'postId',
  'levelId',
  'directManagerId',
  'dottedManagerId',
  'reasonCode',
] as const;
export const inputs: readonly string[] = [...references, ...linkageInputs];
export interface TransferOptions {
  access(name: string): FormField['access'];
  allowed: boolean;
  showLocal: boolean;
  job(name: string): FormField['access'];
  path: string | null;
  revision: number;
  table(editButton?: (item: OrgItem) => React.ReactNode): React.ReactNode;
}
type Sources = { date: string; nodes: PreviewNode[]; catalog?: TransferCatalog; jobs: OrgItem[] };
type ControlProps = Sources & {
  base?: Values;
  current?: { value: unknown; label: string };
  name: string;
  label: string;
  value?: string;
  disabled?: boolean;
  onChange?(value?: string | null): void;
};

function localJobs(jobs: OrgItem[], department: unknown) {
  return jobs.filter(
    (job) =>
      department && (job.adjustType === 1 || job.adjustType === 4) && itemValues(job, 'position').orgId === department,
  );
}
function reasons(catalog: TransferCatalog | undefined, type: unknown) {
  return catalog?.reasons.filter((r) => r.transferTypeCode === null || r.transferTypeCode === type) ?? [];
}

function Control({ name, label, date, nodes, catalog, jobs, value, disabled, onChange, base, current }: ControlProps) {
  const form = Form.useFormInstance();
  const type = Form.useWatch('transferTypeCode', { form, preserve: true });
  const department = Form.useWatch('departmentId', { form, preserve: true });
  const [keyword, search] = useState('');
  const person = people.includes(name);
  const query = new URLSearchParams({ status: 'employed', asOf: date, name: keyword, page: '1', pageSize: '100' });
  const remote = useRemote<Items>(person ? EMPLOYMENT_API + '/employees?' + query : null);
  const dotted = name === 'dottedManagerId';
  const initial = typeof base?.dottedManagerId === 'string' ? base.dottedManagerId : null;
  function clear(...keys: string[]) {
    // 重挂作废旧候选，再覆盖 resetFields 恢复的编辑基线。
    form.resetFields(keys);
    if (base) for (const key of keys) form.setFieldValue(key, null);
  }
  const change = useFormLock(disabled).guard((next?: string | null) => {
    if (name === 'employeeId') form.resetFields(inputs.filter((key) => key !== name));
    if (name === 'transferTypeCode') {
      const reason = form.getFieldValue('reasonCode');
      if (!base || !reasons(catalog, next).some((r) => r.code === reason)) clear('reasonCode');
    }
    if (name === 'departmentId' && !isDeactivationTransfer(base)) clear('positionId', 'positionItemId');
    if (name === 'positionId' && next) clear('positionItemId');
    if (name === 'positionItemId' && next) clear('positionId');
    onChange?.(dotted && base ? (next ?? initial) : next);
  });
  const props = { value, disabled, onChange: change };
  // 当前值复用名称投影，不补进可选范围。
  const fallback = value && value === current?.value ? current?.label : undefined;
  if (name === 'departmentId') {
    const choices = nodes.map((n) => (fallback && n.key === value ? { ...n, name: fallback } : n));
    const departmentProps = { ...props, label, nodes: choices, fallback };
    return <RefSelect {...departmentProps} onChange={(e) => change(e.target.value)} />;
  }
  const kind = jobReferences[name];
  // 虚拟列表会把原始 value 放进读屏选项。调动候选只呈现名称。
  if (kind)
    return (
      <ConfigProvider virtual={false}>
        <ReferenceSelect {...props} kind={kind} date={date} placeholder={label} resolveName />
      </ConfigProvider>
    );
  const rows = person ? (remote.data?.items ?? []) : localJobs(jobs, department);
  const codes = name === 'reasonCode' ? reasons(catalog, type) : (catalog?.types ?? []);
  const hidden = pageText.hiddenReference;
  const options =
    person || name === 'positionItemId'
      ? rows.map((row) => ({ value: row.id, label: row.name || hidden }))
      : codes.map((row) => ({ value: row.code, label: row.name }));
  if (dotted && !base) options.unshift({ value: 'clear', label: text.clearDotted });
  const cleared = dotted && base && value === 'clear';
  const select = (
    <Select
      {...props}
      value={cleared ? null : value}
      virtual={false}
      allowClear
      showSearch={person}
      filterOption={false}
      onSearch={person ? search : undefined}
      options={options}
      placeholder={dotted && !cleared ? text.inheritDotted : label}
      labelRender={(item) => item.label ?? (person && value ? <PersonName id={value} /> : (fallback ?? hidden))}
      loading={remote.loading}
      notFoundContent={remote.error ? pageText.candidateFailed : undefined}
    />
  );
  if (!dotted || !base) return select;
  return (
    <Space>
      {select}
      <Button
        aria-pressed={cleared}
        type={cleared ? 'primary' : 'default'}
        onClick={() => change(cleared ? initial : 'clear')}
      >
        {text.clearDotted}
      </Button>
    </Space>
  );
}

function ReadonlyValue({ name, label }: { name: string; label?: string }) {
  const value = Form.useWatch(name, { preserve: true });
  return value === null ? missing : label;
}

export function useTransferFields(
  options: TransferOptions | undefined,
  date: string,
  nodes: PreviewNode[],
  base?: Values,
  state?: Submission,
  conflictKeys?: readonly string[],
) {
  const current = state?.status === 'conflict' && state.latest ? state.latest.values : base;
  const generated = isDeactivationTransfer(base);
  // 限制同时用于控件、名称投影和内核的可提交字段，保留各字段原有的查看权。
  const config = options && generated ? restricted(options, conflictKeys ?? Object.keys(base ?? {})) : options;
  const active = config && (base || config.allowed) && date;
  const catalog = useRemote<TransferCatalog>(active ? catalogPath + date : null);
  // DEC-1590：主动回查与草稿同时显示，任一引用本单职位都需要查名。
  // 旧命令的快照已由 conflictView 排除。冲突重读时按回填后的行判断。
  const localRef = current?.positionItemId || state?.latest?.values.positionItemId;
  const candidates = config?.showLocal && config.access('positionId').editable;
  const localPath = (localRef || candidates) && config?.path;
  // 回查生成行时，按本单引用查名无需生效日。候选仍以 active 为准。
  const localActive = active || (generated && state?.latest && localRef && config?.job('name').visible);
  const local = useRemote<Items>(localActive && localPath ? localPath : null);
  const revision = useRef(config?.revision);
  useLayoutEffect(() => {
    if (revision.current !== config?.revision && localActive && config?.path) local.refresh();
    revision.current = config?.revision;
  }, [localActive, config?.path, config?.revision, local.refresh]);
  const source = { date, nodes, catalog: catalog.data, jobs: local.data?.items ?? [] };
  const view = useTransferView(source, config, base, state);
  if (!config) return;
  const fields: FormField[] = [];
  for (const name of references) {
    const localOnly = name === 'positionItemId' && !config.showLocal;
    if (localOnly && !localRef) continue;
    const label = labels[name];
    const access = { ...config.access(name) };
    if ((base && name === 'employeeId') || localOnly) access.editable = false;
    const required = (!base || name in base) && ['employeeId', 'departmentId', 'transferTypeCode'].includes(name);
    const props = { ...source, name, label, base, current: view.display[name] };
    if (jobReferences[name] && !state?.editedFields.includes(name)) props.date = view.date;
    const control = active && <Control key={date} {...props} />;
    const rules: FormField['rules'] = [{ required }];
    if (name === 'departmentId') rules.push(...refField(name, label, nodes, access, false, base?.[name]).rules);
    const checkPost = name === 'postId' && !!base?.positionItemId;
    if (checkPost || name === 'positionItemId' || name === 'transferTypeCode' || name === 'reasonCode') {
      rules.push(({ getFieldValue: get }) => ({
        async validator(_, value) {
          if (!value || value === base?.[name]) return;
          if (name === 'positionItemId' || checkPost) {
            const jobs = checkPost ? source.jobs : localJobs(source.jobs, get('departmentId'));
            const job = jobs.find((j) => j.id === get('positionItemId'));
            if (!job && !checkPost) throw new Error(text.refGone);
            const post = get('postId');
            const comparePost = !base || config.job('postId').visible;
            if (comparePost && post && job?.postId && job.postId !== post) throw new Error(text.postMismatch);
            return;
          }
          const types = catalog.data?.types;
          const codes = name === 'reasonCode' ? reasons(catalog.data, get('transferTypeCode')) : types;
          if (!codes?.some((c) => c.code === value)) throw new Error(text.refGone);
        },
      }));
    }
    const display = base && <ReadonlyValue name={name} label={view.display[name]?.label} />;
    fields.push({ name, label, access, control, rules, requiredMark: required, display });
  }
  const linkage = linkageFields(config.access, !!active, current ?? {}, base, state);
  fields.push(...linkage.fields);
  const body = (values: Values) => transferBody(values, nodes, catalog.data!, base);
  if (view.original) fields.push(originalField(fields, view.original));
  fields.push(...linkage.hint);
  const warning = catalog.error || local.error ? messages.failedRead : undefined;
  function resetSources() {
    catalog.refresh();
    local.refresh();
  }
  const denied = (!base && (!config.allowed || !catalog.data)) || catalog.loading || local.loading;
  return { fields, body, warning, resetSources, denied, state: view.state, withheld: linkage.withheld };
}

function originalField(fields: FormField[], values: Record<string, React.ReactNode>): FormField {
  const items = fields
    .filter((field) => field.access.visible)
    .map(({ name, label }) => ({ key: name, label, children: values[name] }));
  const display = <Descriptions column={1} size="small" items={items} />;
  const access = { visible: true, editable: false };
  return { name: 'original', label: messages.originalHint, access, control: null, display };
}

function restricted(options: TransferOptions, keys: readonly string[]): TransferOptions {
  return {
    ...options,
    access(name) {
      const access = options.access(name);
      if (!retargetFields.includes(name)) return { ...access, editable: false };
      // 权限快照可能滞后。重读缺键即收权，显式 null 仍是已披露的值。
      if (!keys.includes(name)) return { visible: false, editable: false };
      return access;
    },
  };
}

// DEC-1603：上笔请求可能没带当时被裁剪的草稿。按确认后的提交基线核对所有可写草稿。
function generatedDifferences(config: TransferOptions, state: Submission, latest: Values) {
  const drafts = retargetFields.filter((field) => {
    const access = config.access(field);
    return access.visible && access.editable && state.editedFields.includes(field);
  });
  const changes = (state.differences ?? []).filter(
    ({ field }) => !retargetFields.includes(field) || (config.access(field).visible && !drafts.includes(field)),
  );
  for (const field of changedFields(state.values, latest, drafts)) {
    changes.push({ field, before: state.baseline[field], latest: latest[field], mine: state.values[field] });
  }
  return changes;
}

// 只投影只读值和核对区；名称按原始引用单查，不依赖搜索中的候选。
function useTransferView(source: Sources, config?: TransferOptions, base?: Values, state?: Submission) {
  const { date, nodes, jobs, catalog } = source;
  const current = state?.latest?.values ?? base;
  const latestDate = base && date && typeof current?.effectiveDate === 'string' ? current.effectiveDate : date;
  const changedDate = config && base && latestDate && latestDate !== date;
  const latestCatalog = useRemote<TransferCatalog>(changedDate ? catalogPath + latestDate : null);
  let changes = config && base && state?.status === 'conflict' ? state.differences?.slice() : undefined;
  if (changes && config && state?.latest && isDeactivationTransfer(base)) {
    changes = generatedDifferences(config, state, state.latest.values);
  } else if (changes && base && state?.latest) {
    // DEC-1529：内核把空值视作相同，重读裁掉原本为空的字段也须提示。
    for (const field of state.editableFields) {
      if (field in base && !(field in state.latest.values) && !changes.some((d) => d.field === field))
        changes.push({ field, before: base[field], latest: undefined, mine: state.values[field] });
    }
    changes = linkageDifferences(changes, state, state.latest.values, config!.access);
  }
  const original = state?.latest && state.status !== 'conflict' && state.status !== 'idle';
  const hidden = pageText.hiddenReference;
  const display: Record<string, ControlProps['current']> = {};
  function useLabels(field: string) {
    const access = config?.access(field);
    const diff = changes?.find((d) => d.field === field);
    const visible = access?.visible && base && (field !== 'positionItemId' || config?.job('name').visible);
    const localOnly = field === 'positionItemId' && !config?.showLocal;
    const readonly = field === 'employeeId' || !access?.editable || localOnly;
    function useName(value: unknown, asOf = date) {
      const id = visible && typeof value === 'string' && value;
      const kind = jobReferences[field];
      let path = null;
      if (id && asOf && kind) path = `${referencePath(kind)}/${id}?asOf=${asOf}`;
      if (id && people.includes(field) && id !== 'clear') path = '/api/tenant/personnel/employees/' + id;
      const { data } = useRemote<JobRow>(path);
      if (!visible || value === undefined) return hidden;
      if (!id) return missing;
      if (field === 'dottedManagerId' && id === 'clear') return text.clearDotted;
      if (kind || people.includes(field)) return kind && data?.enabled === false ? hidden : (data?.name ?? hidden);
      if (field === 'departmentId') {
        const row = [current, base].find((r) => r?.departmentId === id);
        const name = row?.departmentName;
        return typeof name === 'string' ? name : (nodes.find((n) => n.key === id)?.name ?? hidden);
      }
      if (field === 'positionItemId') return jobs.find((j) => j.id === id)?.name ?? hidden;
      const directory = asOf === date ? catalog : latestCatalog.data;
      const codes = field === 'reasonCode' ? directory?.reasons : directory?.types;
      return codes?.find((entry) => entry.code === id)?.name ?? hidden;
    }
    const lookup = readonly || (!jobReferences[field] && !people.includes(field));
    const latest = useName(lookup || original || diff ? current?.[field] : undefined, latestDate);
    const before = useName(original && lookup ? base?.[field] : diff?.before);
    display[field] = original ? { value: base?.[field], label: before } : { value: current?.[field], label: latest };
    return { field, latest, before, mine: useName(diff?.mine) };
  }
  const labels = [
    useLabels('employeeId'),
    useLabels('departmentId'),
    useLabels('positionId'),
    useLabels('positionItemId'),
    useLabels('postId'),
    useLabels('levelId'),
    useLabels('directManagerId'),
    useLabels('dottedManagerId'),
    useLabels('transferTypeCode'),
    useLabels('reasonCode'),
  ];
  if (base && original && state) {
    // 回查结果单独展示，不交给表单回填，联动清空的只读字段也保留草稿。
    const values = Object.fromEntries(labels.map(({ field, latest }) => [field, latest]));
    const latest = { ...values, ...linkageLabels(current) };
    return { display, date, state: { ...state, latest: undefined }, original: latest };
  }
  const differences = changes?.map((d) => labels.find((item) => item.field === d.field) ?? d);
  return { display, date: latestDate, state: state && differences ? { ...state, differences } : state };
}
