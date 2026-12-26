import { Alert, Input, InputNumber, Select } from 'antd';
import { useState } from 'react';
import { FormOverlay, TenantDatePicker, type FormField } from '../foundation/index.js';
import { usePagePermissions, useRemote, type PageAccess } from '../org/page-support.js';
import { useRecordCommand } from '../org/record-command.js';
import { slotKey } from '../foundation/forms/slot.js';
import {
  jobBody,
  jobFormGroups,
  jobInitialValues,
  jobLabel,
  jobPermissionField,
  jobTiming,
  referenceKind,
  referenceObject,
  referencePath,
  referenceQuery,
  type JobKind,
  type JobRow,
} from './page-model.js';
import { pageText as m } from './messages.js';
import { ReferenceName } from './ReferenceName.js';

const numbers = new Set([
  'layerLevel',
  'grade',
  'level',
  'scoreLow',
  'scoreHigh',
  'displayOrder',
  'evaluationScore',
  'salaryUpper',
  'salaryMid',
  'salaryLower',
  'adminSequence',
  'dottedSequence',
]);
/** 候选搜索按目标对象的名称查看权裁剪：看不到名称就不能按名称搜（否则可借命中与否推断名称），权限未就绪时也不开搜索。 */
function useNameSearchable(kind: string) {
  const code = referenceObject(kind);
  const permissions = usePagePermissions([code]);
  return !permissions.loading && permissions.access(code).field('name').visible;
}
export function ReferenceSelect({
  kind,
  date,
  value,
  onChange,
  exclude,
  resolveName,
  placeholder = m.candidateHint,
}: {
  kind: string;
  date: string;
  value?: string | null;
  onChange?: (value: string | null) => void;
  exclude?: string;
  resolveName?: boolean;
  placeholder?: string;
}) {
  const [query, setQuery] = useState('');
  const searchable = useNameSearchable(kind);
  const base = referencePath(kind);
  const remote = useRemote<{ items: JobRow[] }>(`${base}?${referenceQuery(date, query, searchable)}`);
  const choices: { value: string; label: React.ReactNode }[] = (remote.data?.items ?? [])
    .filter((item) => item.id !== exclude)
    .map((item) => ({ value: item.id, label: item.name ?? (resolveName ? m.hiddenReference : m.missing) }));
  if (value && !choices.some((item) => item.value === value)) {
    const label = resolveName ? <ReferenceName kind={kind} id={value} date={date} /> : value;
    choices.push({ value, label });
  }
  return (
    <Select
      showSearch={searchable}
      allowClear
      filterOption={false}
      className="r1-wide-control"
      value={value}
      onChange={(value) => onChange?.(value ?? null)}
      onSearch={searchable ? setQuery : undefined}
      options={choices}
      loading={remote.loading}
      aria-label={placeholder}
      placeholder={placeholder}
      notFoundContent={remote.error ? m.candidateFailed : undefined}
      popupRender={(menu) => (
        <>
          {menu}
          {remote.data?.items.length === 50 && <small>{m.candidateMore}</small>}
        </>
      )}
    />
  );
}

interface EditorProps {
  kind: JobKind;
  original?: JobRow;
  date: string;
  today: string;
  access: PageAccess;
  onClose(): void;
  onSaved(): void;
}
function useJobCommand({ kind, original, date, today, access }: EditorProps) {
  const base = `/api/tenant/job/${kind}`;
  return useRecordCommand({
    // 编辑用原单路径、新建用集合路径作键，不带列表日期（F-123 页面片接入 2）；
    // 槽里存实际采用的业务时点：无生效日期编辑权的新建按租户当天，不是列表日期。
    resource: slotKey(base, original?.id),
    context: { date: jobTiming(original, date, today, access.field('startDate')).asOf },
    original,
    readPath: original ? (id, context) => `${base}/${id}?asOf=${context.date}` : undefined,
    project: jobInitialValues,
  });
}
/** 首组顶部提示：槽里有未确认的命令，表单按它保存的业务日期打开。 */
function withResumed<G extends { fields: FormField[] }>([first, ...rest]: G[], date: string): G[] {
  const access = { visible: true, editable: false };
  const notice: FormField = {
    name: '__resumed',
    label: m.resumedLabel,
    display: `${m.resumed}${date}`,
    control: null,
    access,
  };
  return first ? [{ ...first, fields: [notice, ...first.fields] }, ...rest] : rest;
}
// R1a §3.3～3.8：只登记本批新建表单可见红星，不据此增加保存校验。
const createRequiredMarks: Partial<Record<JobKind, string[]>> = {
  sequences: ['name', 'startDate', 'enabled'],
  'level-types': ['name', 'startDate'],
  grades: ['name', 'grade', 'startDate', 'enabled'],
  levels: ['name', 'levelTypeId', 'level', 'startDate'],
  posts: ['code', 'name', 'establishedOn', 'sequenceId'],
  positions: ['code', 'name', 'establishedOn', 'orgId'],
};
function jobFormClass(kind: JobKind, original?: JobRow) {
  // 本批只验证六类新建弹窗；编辑、职层和专业条线保持既有布局。
  if (original || kind === 'layers' || kind === 'professional-lines') return undefined;
  return kind === 'posts' || kind === 'positions' ? 'job-form' : 'job-form job-form-single';
}
/** 新建职级的资源集合候选：只有多个授权管理单元时才出下拉，一个由服务端自动填写（DEC-339①）。 */
function useResourceSets(kind: JobKind, creating: boolean) {
  const remote = useRemote<{ items: { id: string }[] }>(
    kind === 'levels' && creating ? '/api/tenant/job/candidates/resource-sets' : null,
  );
  return remote.data?.items ?? [];
}
function ResourceSetSelect({ options, date, value, onChange }: ResourceSetProps) {
  return (
    <Select
      className="r1-wide-control"
      value={value}
      onChange={onChange}
      aria-label={m.resourceSetHint}
      placeholder={m.resourceSetHint}
      options={options.map(({ id }) => ({ value: id, label: <ReferenceName kind="org" id={id} date={date} /> }))}
    />
  );
}
interface ResourceSetProps {
  options: { id: string }[];
  date: string;
  value?: string;
  onChange?: (value: string) => void;
}
export function JobEditor(props: EditorProps) {
  const { kind, original, access } = props;
  const record = useJobCommand(props);
  const resourceSets = useResourceSets(kind, !original);
  // 业务时点只从槽里取：提示、候选、重读与请求体都用它，换列表日期不另起命令。
  const { date } = record.context;
  const timing = jobTiming(original, date, date, access.field('startDate'));
  const sections = jobFormGroups(kind, Boolean(original)).map((group) => ({
    title: m[group.key as 'basic'],
    fields: group.fields
      .filter((name) => name !== 'ownerOrgId' || resourceSets.length > 1)
      .map((name): FormField => {
        const control =
          name === 'ownerOrgId' ? (
            <ResourceSetSelect options={resourceSets} date={timing.asOf} />
          ) : (
            jobControl(name, kind, timing.asOf, original?.id)
          );
        return {
          name,
          label: jobLabel(kind, name, 'form'),
          control,
          requiredMark: original ? undefined : createRequiredMarks[kind]?.includes(name),
          // 生效日期沿用页面级恢复槽的实际时点，只展示、不另造一个提交日期。
          display: name === 'startDate' ? timing.asOf : undefined,
          access:
            name === 'startDate' ? { ...access.field(name), editable: false } : access.field(jobPermissionField(name)),
          rules:
            name === 'name' || (!original && ['orgId', 'postId', 'ownerOrgId'].includes(name))
              ? [{ required: true, message: m.required }]
              : undefined,
        };
      }),
  }));
  const groups = record.resumed ? withResumed(sections, date) : sections;
  const build = (body: Record<string, unknown>, current?: JobRow) =>
    jobBody(kind, { ...body, ...timing.createFields }, current, timing.asOf);
  return (
    <FormOverlay
      mode="modal"
      className={jobFormClass(kind, original)}
      recordKey={original?.id ?? 'new'}
      submission={record.command}
      open
      title={original ? m.edit : m.create}
      groups={groups}
      initialValues={jobInitialValues(original)}
      onClose={() => {
        record.command.clear();
        props.onClose();
      }}
      onSubmit={async (values) => {
        // 必填等本地校验在发命令前抛出，不让内核把它记成结果未知。
        build(values, record.current);
        await record.save(values, {
          path: `/api/tenant/job/${kind}${original ? `/${original.id}` : ''}`,
          method: original ? 'PATCH' : 'POST',
          build,
        });
        props.onSaved();
      }}
    />
  );
}
export function JobHints({ kind }: { kind: JobKind }) {
  const message = kind === 'posts' || kind === 'positions' ? m.syncHint : m.versionHint;
  return <Alert type="info" showIcon closable message={message} />;
}

function jobControl(name: string, kind: JobKind, date: string, exclude?: string) {
  const target = referenceKind(kind, name);
  if (target) return <ReferenceSelect kind={target} date={date} exclude={exclude} />;
  if (numbers.has(name)) return <InputNumber className="r1-wide-control" />;
  if (name.endsWith('Date') || name === 'establishedOn') return <TenantDatePicker />;
  if (name === 'isKey' || name === 'isConfidential')
    return (
      <Select
        allowClear
        options={[
          { value: true, label: m.yes },
          { value: false, label: m.no },
        ]}
      />
    );
  if (name === 'enabled')
    return (
      <Select
        options={[
          { value: true, label: m.active },
          { value: false, label: m.inactive },
        ]}
      />
    );
  if (['responsibilities', 'requirements'].includes(name)) return <Input.TextArea maxLength={4000} rows={3} />;
  return <Input maxLength={name === 'code' ? 64 : 200} />;
}
