import { Button, Form, Radio, type RadioChangeEvent } from 'antd';
import { useEffect, useRef } from 'react';
import { headLinks } from './model.js';
import type { FormField } from '../foundation/FormOverlay.js';
import type { Submission } from '../foundation/forms/store.js';
import { isBlank, sameValue, type Values } from '../foundation/forms/values.js';
import { BASE as organizations } from '../org/api.js';
import { PersonName, PersonSelect } from '../org/PersonFields.js';
import { useRemote } from '../org/page-support.js';
import type { useCreateAccess } from './CreateActions.js';
import { text } from './messages.js';

export const yesNo = [true, false].map((value) => ({ value, label: value ? text.yes : text.no }));
const head = 'personInChargeId';
const [transfer, adjust, manager] = headLinks;
const emptyLinks = { [transfer]: null, [adjust]: null, [manager]: null };
type Access = ReturnType<typeof useCreateAccess>['field'];
type LinkProps = {
  name: string;
  label: string;
  date: string;
  base: Values;
  changed(id: unknown): boolean;
  disabled?: boolean;
  value?: boolean | string | null;
  onChange?(value: RadioChangeEvent | string | null): void;
};

function LinkControl({ name, label, date, base, changed, disabled, value, onChange }: LinkProps) {
  const form = Form.useFormInstance();
  const watched = Form.useWatch((v: Values) => [v[head], v[adjust], v.targetOrgId], { preserve: true });
  const previous = useRef<unknown>(undefined);
  useEffect(() => {
    if (!watched) return;
    if (!base.id && previous.current && previous.current !== watched[2]) form.setFieldValue(name, null);
    previous.current = watched[2];
  }, [form, name, watched, base.id]);
  const enabled = !!watched && changed(watched[0]) && (name !== manager || watched[1] === true);
  // 条件撤销后清掉表单里的值，避免重新选“是”时带回上一次的经理。
  useEffect(() => {
    if (!watched || disabled || enabled || isBlank(value)) return;
    // 现任在明细保存后发生变化时，只改其他字段不能连带清空原来的联动。
    const untouched = sameValue(watched[0], base[head]) && sameValue(value, base[name]);
    if (untouched && (name !== manager || sameValue(watched[1], base[adjust]))) return;
    form.setFieldValue(name, null);
  }, [watched, disabled, enabled, value, form, name, base]);
  if (name === manager)
    return enabled ? (
      <>
        <PersonSelect date={date} value={typeof value === 'string' ? value : null} onChange={onChange} />
        <small>{text.defaultManager}</small>
      </>
    ) : null;
  return (
    <Radio.Group
      aria-label={label}
      options={yesNo}
      value={enabled ? value : null}
      disabled={disabled || !enabled}
      onChange={onChange}
    />
  );
}

function display(value: unknown) {
  if (typeof value === 'boolean') return value ? text.yes : text.no;
  return typeof value === 'string' && value ? <PersonName id={value} /> : undefined;
}

type PersonProps = {
  date: string;
  label: string;
  value?: string | null;
  onChange?(id: string | null): void;
};
function PersonInput({ date, label, value, onChange }: PersonProps) {
  if (date) return <PersonSelect date={date} value={value} onChange={onChange} />;
  return value ? (
    <>
      <PersonName id={value} />
      <Button onClick={() => onChange?.(null)}>{text.clearPerson(label)}</Button>
    </>
  ) : null;
}

type Expiry = { expired(v: Values): boolean; denied: boolean };
function ExpiryNotice({ expired, denied }: Expiry) {
  const form = Form.useFormInstance();
  const values = Form.useWatch((v: Values) => v, { preserve: true });
  if (!values || !expired(values)) return null;
  return (
    <div>
      {text.expiredLink}
      {denied ? (
        text.linkageDenied
      ) : (
        <Button onClick={() => form.setFieldsValue(emptyLinks)}>{text.clearExpired}</Button>
      )}
    </div>
  );
}
function HeadInput({ expiry, ...props }: PersonProps & { expiry: Expiry }) {
  return (
    <>
      <PersonInput {...props} />
      <ExpiryNotice {...expiry} />
    </>
  );
}

// 状态被裁剪时保留清除入口，是否拦截交给服务端。新建和变更没有明细 ID，按正式行校验。
function linkagePolicy(base: Values) {
  const staged = base.id ? base.isStaged : false;
  return { enforce: staged === false, warn: staged !== true };
}

export function useHeadFields(field: Access, date: string, target?: string | null, item?: Values, state?: Submission) {
  const conflict = state?.status === 'conflict' ? state : undefined;
  const base = conflict?.latest?.values ?? item ?? {};
  const { enforce, warn } = linkagePolicy(base);
  const visible = field(head).visible;
  const path = target && date && visible ? `${organizations}/${encodeURIComponent(target)}?asOf=${date}` : null;
  const current = useRemote<{ personInChargeId?: string | null }>(path);
  // 关闭或进入版本冲突时使旧结果失效，确认后即使路径未变，也要等新一轮查询。
  useEffect(() => {
    if (!path) current.refresh();
  }, [path]);
  // OA-R4：新建无现任；读取失败或字段裁剪时，填了就必选，由服务端最终判定。
  const changed = (id: unknown) => !!id && id !== current.data?.personInChargeId;
  const writable = headLinks.filter((key) => field(key).editable);
  const denied = headLinks.some((key) => !field(key).visible || (!isBlank(base[key]) && !field(key).editable));
  const expired = (v: Values) =>
    warn &&
    !!base[head] &&
    base[head] === current.data?.personInChargeId &&
    v[head] === base[head] &&
    headLinks.some((key) => field(key).visible && !isBlank(v[key]));
  const expiry = { expired, denied };
  const access = (name: string) => {
    const permission = field(name);
    // 无日期时，冲突回填只保留清空。非空选人暂时只读，让内核 settle 一并撤销替换草稿。
    const clearOnly = (name === head || name === 'hrbpId') && !!base[name] && !conflict?.values[name];
    return { ...permission, editable: (!!date || clearOnly) && permission.editable };
  };
  const person = (name: string, label: string): FormField => ({
    name,
    label,
    access: access(name),
    control:
      name === head ? (
        <HeadInput date={date} label={label} expiry={expiry} />
      ) : (
        <PersonInput date={date} label={label} />
      ),
    display:
      name === head ? (
        <>
          {display(base[name])}
          <ExpiryNotice {...expiry} />
        </>
      ) : (
        display(base[name])
      ),
  });
  const validator = async (_: unknown, id: unknown) => {
    if (!enforce || sameValue(id, base[head])) return;
    const missing = !field(transfer).editable || !field(adjust).editable;
    if (changed(id) ? missing : base.id && denied) throw new Error(text.linkageDenied);
  };
  const fields: FormField[] = [{ ...person(head, text.head), rules: [{ validator }] }, person('hrbpId', text.hrbp)];
  const checkManager = async (_: unknown, value: unknown) => {
    if (value === false && base[adjust] === true && !field(manager).visible) throw new Error(text.hiddenManager);
    if (value === false && base[manager] && !access(manager).editable) throw new Error(text.linkageDenied);
  };
  const link = (name: string, label: string): FormField => ({
    name,
    label,
    access: access(name),
    control: <LinkControl name={name} label={label} date={date} base={base} changed={enforce ? changed : () => true} />,
    display: display(base[name]),
    rules:
      name === manager
        ? []
        : [
            ({ getFieldValue }) => ({
              required: enforce && changed(getFieldValue(head)),
              message: text.linkageRequired,
            }),
            ...(name === adjust ? [{ validator: checkManager }] : []),
          ],
  });
  if (visible)
    fields.push(link(transfer, text.transferOldHead), link(adjust, text.adjustManager), link(manager, text.newManager));
  return { fields, loading: current.loading, writable, blocksSave: (v: Values) => enforce && expired(v) };
}
