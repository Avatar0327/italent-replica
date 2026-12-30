import { Select, type TableColumnsType } from 'antd';
import { x as exitText } from '../exit/messages.js';
import type { FormField } from '../foundation/FormOverlay.js';
import { useFormLock } from '../foundation/forms/FormLock.js';
import type { Difference, Submission } from '../foundation/forms/store.js';
import { sameValue, type Values } from '../foundation/forms/values.js';
import { pageText } from '../job/messages.js';
import { emptyLinkage } from '../transfer/linkage-api.js';
import { TrialFields } from '../transfer/LinkageFields.js';
import type { LinkageDraft } from '../transfer/types.js';
import { yesNo } from './HeadFields.js';
import { labels, text } from './messages.js';
import { isDeactivationTransfer, linkageInputs, missing, type OrgItem, type Trial } from './model.js';

type Access = (name: string) => FormField['access'];
/** 任一项有改动，服务端都会整份替换补齐项。 */
const merged = ['trial', 'adjustSalary'];
/** 职责转交和变更合同只显示有无，填写另做（FE-R2e2-4c-3b）。 */
const summaries = ['dutyTransfer', 'contractChange'];
const carried = [...merged, ...summaries];
const names: Record<string, string> = text.linkageFields;

function linkageLabel(field: string, value: unknown) {
  if (value === undefined) return pageText.hiddenReference;
  if (typeof value === 'boolean') return value ? text.yes : text.no;
  // 合同为 null 也可能是看不到，不能写成没有（DEC-1609⑤）。
  if (field === 'contractChange') return value ? text.present : text.absentOrHidden;
  if (field === 'dutyTransfer') return value ? text.present : text.absent;
  const trial = value as Trial | null;
  return trial ? text.trialValue(trial.months, trial.startDate) : missing;
}

export function linkageLabels(values: Values = {}) {
  return Object.fromEntries(Object.keys(text.linkageFields).map((key) => [key, linkageLabel(key, values[key])]));
}

function statusLabel({ linkageStatus: result }: OrgItem) {
  if (!result) return missing;
  if (result.status !== 'failed') {
    if (result.status === 'pending') return text.linkagePending;
    return result.failedItemCount ? text.linkageFailures(result.failedItemCount) : text.linkageDone;
  }
  const { reason } = result;
  const known = reason && Object.hasOwn(exitText.activationReasons, reason);
  return known ? `${text.linkageFailed}：${exitText.activationReasons[reason]}` : text.linkageFailed;
}

/** 只为返回了内容的补齐项加列。被裁剪的行显示无权，不当作没填。 */
export function linkageColumns(rows: OrgItem[], access: Access) {
  const columns: TableColumnsType<OrgItem> = Object.entries(text.linkageFields)
    .filter(([key]) => access(key).visible && rows.some((row) => key in row))
    .map(([key, title]) => ({ title, render: (_, row) => linkageLabel(key, (row as unknown as Values)[key]) }));
  if (rows.some((row) => row.linkageStatus)) columns.push({ title: labels.executionStatus, render: statusLabel });
  return columns;
}

/** DEC-1609③：看不全，或带回的内容里有本人不可写的，试岗和调薪都不能改。带编单独提交，不受影响。 */
function linkageBlocked(access: Access, current: Values) {
  if (!access('contractChange').visible) return true;
  return carried.some((key) => !(key in current) || (!!current[key] && !access(key).editable));
}

/** DEC-1612：权限快照可能滞后，最近一次重读没返回的项也不能写。改过但现在不能写的，草稿留着，不提交。 */
function linkageState(access: Access, current: Values, base?: Values, state?: Submission) {
  const blocked = !!base && !isDeactivationTransfer(base) && linkageBlocked(access, current);
  const writable = (name: string) =>
    access(name).editable && (!base || name in current) && !(blocked && merged.includes(name));
  const differs = (name: string) => !(name in current) || !sameValue(state?.values[name], current[name]);
  const edited = linkageInputs.filter((name) => state?.editedFields.includes(name));
  const withheld = edited.filter((name) => !writable(name) && differs(name));
  return { blocked, writable, withheld, note: text.withheldFields(withheld.map((name) => names[name]).join('、')) };
}

export function linkageFields(access: Access, active: boolean, current: Values, base?: Values, state?: Submission) {
  const { blocked, writable, withheld, note } = linkageState(access, current, base, state);
  const shown = Object.entries(names).filter(([name]) => base || !summaries.includes(name));
  const fields = shown.map(([name, label]): FormField => {
    const kept = withheld.includes(name) && text.withheld(linkageLabel(name, state?.values[name] ?? null));
    return {
      name,
      label,
      access: { visible: !!kept || access(name).visible, editable: !summaries.includes(name) && writable(name) },
      control: active && <LinkageControl name={name} label={label} />,
      rules: name === 'trial' ? [trialRule] : [],
      display: kept || (base && linkageLabel(name, current[name])),
    };
  });
  // 本来就无权编辑的人不需要解释。
  const notes: string[] = blocked && merged.some((name) => access(name).editable) ? [text.linkageLocked] : [];
  if (withheld.length) notes.push(note);
  const hint: FormField = {
    name: 'linkageHint',
    label: text.linkage,
    access: { visible: true, editable: false },
    control: null,
    display: notes.join('；'),
  };
  return { fields, hint: notes.length ? [hint] : [], withheld: !!withheld.length };
}

/** 核对区列出下一笔会带上的全部补齐项、重读后看不到的项和这次不提交的项，并转成文案。 */
export function linkageDifferences(changes: Difference[], state: Submission, latest: Values, access: Access) {
  const { blocked, writable, withheld, note } = linkageState(access, latest, state.baseline, state);
  const edited = (field: string) => state.editedFields.includes(field);
  const replacing = merged.some((field) => edited(field) && writable(field));
  const listed = Object.keys(names).filter((field) => {
    if (edited(field) || changes.some((row) => row.field === field)) return true;
    return carried.includes(field) && (replacing || (field in state.baseline && !(field in latest)));
  });
  const rows = listed.map((field): Difference => {
    const [before, now] = [state.baseline[field], latest[field]];
    // 合同里 null 与缺键含义不同，不能用忽略空键的内核比较。
    const changed = summaries.includes(field) && before && now && JSON.stringify(before) !== JSON.stringify(now);
    const skipped = now === undefined || (blocked && carried.includes(field));
    const untouched = skipped ? text.untouchedSkipped : text.untouched(now === null);
    return {
      field,
      before: linkageLabel(field, before),
      latest: changed ? text.changedContent : linkageLabel(field, now),
      // 主动清空按空值显示，不能与没改过或缺键混同（DEC-1606、DEC-1612）。
      mine: edited(field) ? linkageLabel(field, state.values[field] ?? null) : untouched,
    };
  });
  if (withheld.length) rows.push({ field: 'linkageHint', before: undefined, latest: undefined, mine: note });
  return [...changes.filter(({ field }) => !listed.includes(field)), ...rows];
}

type ControlProps = {
  name: string;
  label: string;
  id?: string;
  value?: unknown;
  disabled?: boolean;
  onChange?(value: unknown): void;
};
function LinkageControl({ name, label, value, ...props }: ControlProps) {
  if (name === 'trial') return <TrialControl value={value as Trial | null} {...props} />;
  return (
    <Select<boolean, { value: boolean; label: string }>
      {...props}
      value={value as boolean | undefined}
      virtual={false}
      options={yesNo}
      placeholder={label}
    />
  );
}

const trialCodes = ['onTrialMonths', 'onTrialStartDate'];
const trialCatalog = { types: [], reasons: [], viewableFields: trialCodes, editableFields: trialCodes };

/** 只在本页判定可编辑时渲染，这里传入的权限清单恒为可写。 */
function TrialControl({ value, disabled, onChange }: Omit<ControlProps, 'name' | 'label'> & { value?: Trial | null }) {
  const lock = useFormLock(disabled);
  const draft = { ...emptyLinkage, onTrialMonths: value?.months ?? null, onTrialStartDate: value?.startDate ?? '' };
  const change = lock.guard((patch: Partial<LinkageDraft>) => {
    const { onTrialMonths: months, onTrialStartDate: date } = { ...draft, ...patch };
    // 两个键始终带齐，表单按键合并时才不会残留旧的开始日期。
    onChange?.(months === null && !date ? null : { months, startDate: date || null });
  });
  return (
    <fieldset className="oa-trial" disabled={lock.disabled}>
      <TrialFields catalog={trialCatalog} draft={draft} change={change} />
    </fieldset>
  );
}

const trialRule = {
  async validator(_: unknown, value?: { months: number | null } | null) {
    if (!value) return;
    const { months } = value;
    if (months === null || !Number.isInteger(months) || months < 1 || months > 60) throw new Error(text.trialInvalid);
  },
};
