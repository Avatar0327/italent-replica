import { ConfigProvider, Form, Select } from 'antd';
import { useLayoutEffect, useRef, useState } from 'react';
import type { FormField } from '../foundation/FormOverlay.js';
import { useFormLock } from '../foundation/forms/FormLock.js';
import { messages } from '../foundation/forms/messages.js';
import type { Values } from '../foundation/forms/values.js';
import { ReferenceSelect } from '../job/JobEditor.js';
import { pageText } from '../job/messages.js';
import { PersonName } from '../org/PersonFields.js';
import { useRemote } from '../org/page-support.js';
import { EMPLOYMENT_API, TRANSFER_API } from '../transfer/api.js';
import { jobReferences } from '../transfer/messages.js';
import type { TransferCatalog } from '../transfer/types.js';
import { RefSelect, refField } from './CreateActions.js';
import { text } from './messages.js';
import { itemValues, transferBody, type OrgItem, type PreviewNode } from './model.js';
import type { Items } from './PositionItems.js';

export const catalogPath = TRANSFER_API + '/catalog?initiator=hr&effectiveDate=';
export const people = ['employeeId', 'directManagerId', 'dottedManagerId'];
const labels = { ...text.transferFields, positionItemId: text.localPosition };
const inputs = [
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
export interface TransferOptions {
  access(name: string): FormField['access'];
  allowed: boolean;
  showLocal: boolean;
  path: string | null;
  revision: number;
  table: React.ReactNode;
}
type Sources = { date: string; nodes: PreviewNode[]; catalog?: TransferCatalog; jobs: OrgItem[] };
type ControlProps = Sources & {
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

function Control({ name, label, date, nodes, catalog, jobs, value, disabled, onChange }: ControlProps) {
  const form = Form.useFormInstance();
  const type = Form.useWatch('transferTypeCode', form);
  const department = Form.useWatch('departmentId', form);
  const [keyword, search] = useState('');
  const person = people.includes(name);
  const query = new URLSearchParams({ status: 'employed', asOf: date, name: keyword, page: '1', pageSize: '100' });
  const remote = useRemote<Items>(person ? EMPLOYMENT_API + '/employees?' + query : null);
  const change = useFormLock(disabled).guard((next?: string | null) => {
    // resetFields 同时卸载旧控件，作废切换前未返回的候选。
    if (name === 'employeeId') form.resetFields(inputs.filter((key) => key !== name));
    if (name === 'transferTypeCode') form.resetFields(['reasonCode']);
    if (name === 'departmentId') form.resetFields(['positionId', 'positionItemId']);
    if (name === 'positionId' && next) form.resetFields(['positionItemId']);
    if (name === 'positionItemId' && next) form.resetFields(['positionId']);
    onChange?.(next);
  });
  const props = { value, disabled, onChange: change };
  if (name === 'departmentId')
    return <RefSelect {...props} label={label} nodes={nodes} onChange={(e) => change(e.target.value)} />;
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
  const dotted = name === 'dottedManagerId';
  if (dotted) options.unshift({ value: 'clear', label: text.clearDotted });
  return (
    <Select
      {...props}
      virtual={false}
      allowClear
      showSearch={person}
      filterOption={false}
      onSearch={person ? search : undefined}
      options={options}
      placeholder={dotted ? text.inheritDotted : label}
      labelRender={(item) => item.label ?? (person && value ? <PersonName id={value} /> : hidden)}
      loading={remote.loading}
      notFoundContent={remote.error ? pageText.candidateFailed : undefined}
    />
  );
}

export function useTransferFields(config: TransferOptions | undefined, date: string, nodes: PreviewNode[]) {
  const active = config?.allowed && date;
  const catalog = useRemote<TransferCatalog>(active ? catalogPath + date : null);
  const local = useRemote<Items>(active && config?.path ? config.path : null);
  const revision = useRef(config?.revision);
  useLayoutEffect(() => {
    if (revision.current !== config?.revision && active && config?.path) local.refresh();
    revision.current = config?.revision;
  }, [active, config?.path, config?.revision, local.refresh]);
  if (!config) return;
  const source = { date, nodes, catalog: catalog.data, jobs: local.data?.items ?? [] };
  const fields: FormField[] = [];
  for (const name of inputs) {
    if (name === 'positionItemId' && !config.showLocal) continue;
    const label = labels[name];
    const access = config.access(name);
    const required = ['employeeId', 'departmentId', 'transferTypeCode'].includes(name);
    const control = active && <Control key={date} {...source} name={name} label={label} />;
    const rules: FormField['rules'] = [{ required }];
    if (name === 'departmentId') rules.push(...refField(name, label, nodes, access).rules);
    if (name === 'positionItemId' || name === 'transferTypeCode' || name === 'reasonCode') {
      rules.push(({ getFieldValue: get }) => ({
        async validator(_, value) {
          if (!value) return;
          if (name === 'positionItemId') {
            const job = localJobs(source.jobs, get('departmentId')).find((j) => j.id === value);
            if (!job) throw new Error(text.refGone);
            const post = get('postId');
            if (post && job.postId && job.postId !== post) throw new Error(text.postMismatch);
            return;
          }
          const types = catalog.data?.types;
          const codes = name === 'reasonCode' ? reasons(catalog.data, get('transferTypeCode')) : types;
          if (!codes?.some((c) => c.code === value)) throw new Error(text.refGone);
        },
      }));
    }
    fields.push({ name, label, access, control, rules, requiredMark: required });
  }
  const body = (values: Values) => transferBody(values, nodes, catalog.data!);
  const warning = catalog.error || local.error ? messages.failedRead : undefined;
  function resetSources() {
    catalog.refresh();
    local.refresh();
  }
  return { fields, body, warning, resetSources, denied: !config.allowed || !catalog.data || local.loading };
}
