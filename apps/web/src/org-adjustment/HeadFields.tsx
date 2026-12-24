import { Form, Radio, type RadioChangeEvent } from 'antd';
import { useEffect } from 'react';
import type { FormField } from '../foundation/FormOverlay.js';
import { isBlank, sameValue, type Values } from '../foundation/forms/values.js';
import { BASE as organizations } from '../org/api.js';
import { PersonName, PersonSelect } from '../org/PersonFields.js';
import { useRemote } from '../org/page-support.js';
import type { useCreateAccess } from './CreateActions.js';
import { text } from './messages.js';

export const yesNo = [true, false].map((value) => ({ value, label: value ? text.yes : text.no }));
const head = 'personInChargeId';
const transfer = 'transferOldHeadSubordinates';
const adjust = 'adjustNewHeadManager';
const manager = 'newHeadManagerId';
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
  const watched = Form.useWatch((v: Values) => [v[head], v[adjust]], { preserve: true });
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

export function useHeadFields(field: Access, date: string, target?: string | null, base: Values = {}) {
  const visible = field(head).visible;
  const path = target && date && visible ? `${organizations}/${encodeURIComponent(target)}?asOf=${date}` : null;
  const current = useRemote<{ personInChargeId?: string | null }>(path);
  // OA-R4：新建无现任；读取失败或字段裁剪时，填了就必选，由服务端最终判定。
  const changed = (id: unknown) => !!id && id !== current.data?.personInChargeId;
  const access = (name: string) => {
    const permission = field(name);
    return { ...permission, editable: !!date && permission.editable };
  };
  function display(value: unknown) {
    if (typeof value === 'boolean') return value ? text.yes : text.no;
    return typeof value === 'string' && value ? <PersonName id={value} /> : undefined;
  }
  const person = (name: string, label: string): FormField => ({
    name,
    label,
    access: access(name),
    control: <PersonSelect date={date} />,
    display: display(base[name]),
  });
  const validator = async (_: unknown, id: unknown) => {
    if (sameValue(id, base[head])) return;
    const required = [transfer, adjust];
    if (!id || (!changed(id) && base[manager])) required.push(manager);
    if ((changed(id) || base[head]) && required.some((key) => !access(key).editable))
      throw new Error(text.linkageDenied);
  };
  const fields: FormField[] = [{ ...person(head, text.head), rules: [{ validator }] }, person('hrbpId', text.hrbp)];
  const checkManager = async (_: unknown, value: unknown) => {
    if (value === false && base[manager] && !access(manager).editable) throw new Error(text.linkageDenied);
  };
  const link = (name: string, label: string): FormField => ({
    name,
    label,
    access: access(name),
    control: <LinkControl name={name} label={label} date={date} base={base} changed={changed} />,
    display: display(base[name]),
    rules:
      name === manager
        ? []
        : [
            ({ getFieldValue }) => ({
              required: changed(getFieldValue(head)),
              message: text.linkageRequired,
            }),
            ...(name === adjust ? [{ validator: checkManager }] : []),
          ],
  });
  if (visible)
    fields.push(link(transfer, text.transferOldHead), link(adjust, text.adjustManager), link(manager, text.newManager));
  return { fields, loading: current.loading, refresh: current.refresh };
}
