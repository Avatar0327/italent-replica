import { codeText } from '../../foundation/code-text.js';
import { useState } from 'react';
import { LinkageFields } from '../../transfer/LinkageFields.js';
import { headTransferBlocked } from '../../transfer/linkage-api.js';
import { missingTransferRequiredFields, requiredTransferFields, type CustomFieldOption } from '@italent/domain';
import { text, presetLabels, jobReferences } from '../../transfer/messages.js';
import { ProvincePair } from '../../transfer/ProvincePair.js';
import { province } from '../../transfer/province.js';
import type { Choice, FieldValue, TransferFormModel, TransferFormProps } from '../../transfer/types.js';
import { EMPLOYMENT_TYPE_FIELD } from '../../employment-types/labels.js';

function valueText(value: FieldValue | undefined, choices?: readonly Choice[]): string {
  if (value == null || value === '') return text.empty;
  if (Array.isArray(value)) return value.map((id) => valueText(id, choices)).join('、');
  if (typeof value === 'boolean') return value ? text.yes : text.no;
  const choice = choices?.find((item) => item.id === value);
  if (choice) return choice.name;
  return /^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(String(value)) ? text.savedValue : String(value);
}
function choicesFor(model: TransferFormModel, code: string): readonly Choice[] | undefined {
  if (code === 'departmentId') return model.departments;
  if (code === 'employType')
    return [
      { id: 'internal', name: text.internal },
      { id: 'intern', name: text.intern },
      { id: 'external', name: text.external },
    ];
  if (code === 'addedSubordinateIds') return model.references?.[code] ?? model.employees;
  if (code === 'directManagerId' || code === 'dottedManagerId') return model.references?.[code] ?? model.employees;
  if (code === EMPLOYMENT_TYPE_FIELD) return employmentTypeChoices(model);
  return code in jobReferences ? (model.references?.[code] ?? []) : undefined;
}
/** F-323b（DEC-706）：字典选项 + 预览当前值 / 原值的名称（后端 employmentTypeName），停用的原值也按名称显示。 */
function employmentTypeChoices(model: TransferFormModel): readonly Choice[] {
  const named = [model.preview?.fields, model.preview?.before?.fields]
    .filter((fields) => typeof fields?.employmentType === 'string' && typeof fields.employmentTypeName === 'string')
    .map((fields) => ({ id: String(fields!.employmentType), name: String(fields!.employmentTypeName) }));
  const choices = [...(model.references?.[EMPLOYMENT_TYPE_FIELD] ?? [])];
  for (const item of named) if (!choices.some((choice) => choice.id === item.id)) choices.push(item);
  return choices;
}

export function TransferForm(props: TransferFormProps) {
  return (
    <form
      onSubmit={(event) => event.preventDefault()}
      aria-label={props.model.initiator === 'employee' ? text.personalTitle : text.subtitle}
    >
      <fieldset disabled={props.busy} className="transfer-basics">
        <legend>{props.model.initiator === 'employee' ? text.personalTitle : text.subtitle}</legend>
        <SelectionFields {...props} />
      </fieldset>
      {props.model.preview ? <EmploymentFields {...props} /> : <p>{text.readyHint}</p>}
      <CarriedEstablishment {...props} />
      <LinkageFields {...props} />
      <TransferActions {...props} />
    </form>
  );
}

export function SelectionFields({ model, onSelection }: TransferFormProps) {
  const visible = (field: string) =>
    (field !== 'reasonCode' || model.preview?.basicFieldModes?.reasonCode !== 'hidden') &&
    (!model.catalog.viewableFields || model.catalog.viewableFields.includes(field));
  const editable = (field: string) =>
    (field !== 'reasonCode' || model.preview?.basicFieldModes?.reasonCode !== 'readonly') &&
    (!model.catalog.editableFields || model.catalog.editableFields.includes(field));
  const reasons = model.catalog.reasons.filter(
    (reason) => !reason.transferTypeCode || reason.transferTypeCode === model.transferTypeCode,
  );
  return (
    <div className="transfer-grid">
      {model.initiator === 'employee' ? (
        <p>
          {text.employee}：{model.employees.find((e) => e.id === model.employeeId)?.name}
        </p>
      ) : (
        <label>
          {text.employee}
          <select
            name="employeeId"
            value={model.employeeId}
            onChange={(event) => onSelection?.('employeeId', event.target.value)}
            required
          >
            <option value="">{text.employeePlaceholder}</option>
            {model.employees.map((employee) => (
              <option key={employee.id} value={employee.id}>
                {employee.name} · {codeText(employee.code)}
              </option>
            ))}
          </select>
        </label>
      )}
      <EffectiveDateSelection model={model} onSelection={onSelection} />
      {visible('transferTypeCode') && model.initiator !== 'employee' && (
        <label>
          {text.type}
          <select
            disabled={!editable('transferTypeCode')}
            name="transferTypeCode"
            value={model.transferTypeCode}
            onChange={(event) => onSelection?.('transferTypeCode', event.target.value)}
            required
          >
            <option value="">{text.choose}</option>
            {model.catalog.types.map((type) => (
              <option key={type.code} value={type.code}>
                {type.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {visible('reasonCode') && (
        <label>
          {text.reason}
          <select
            disabled={!editable('reasonCode')}
            name="reasonCode"
            value={model.reasonCode}
            onChange={(event) => onSelection?.('reasonCode', event.target.value)}
          >
            <option value="">{text.choose}</option>
            {reasons.map((reason) => (
              <option key={reason.code} value={reason.code}>
                {reason.name}
              </option>
            ))}
          </select>
        </label>
      )}
    </div>
  );
}

function EffectiveDateSelection({ model, onSelection }: TransferFormProps) {
  return (
    <>
      {' '}
      {model.preview?.basicFieldModes?.effectiveDate !== 'hidden' &&
        (!model.catalog.viewableFields || model.catalog.viewableFields.includes('effectiveDate')) && (
          <label>
            {text.date}
            <input
              disabled={
                model.preview?.basicFieldModes?.effectiveDate === 'readonly' ||
                (!!model.catalog.editableFields && !model.catalog.editableFields.includes('effectiveDate'))
              }
              name="effectiveDate"
              type="date"
              value={model.effectiveDate}
              onChange={(event) => onSelection?.('effectiveDate', event.target.value)}
              required
            />
          </label>
        )}
    </>
  );
}

export function EmploymentFields(props: TransferFormProps & { provinceWritable?: boolean }) {
  const form = props.model.preview!.form;
  const required = new Set(requiredTransferFields(form));
  return (
    <fieldset disabled={props.busy}>
      <legend>{text.adjustment}</legend>
      <div className="transfer-grid transfer-values">
        {Object.entries(form.fieldModes).map(([field, mode]) => {
          if (mode === 'hidden' || mode === 'absent') return null;
          const [source, code] = field.split(':') as ['preset' | 'custom', string];
          if (source === 'preset' && code === province)
            return props.provinceWritable === undefined ? null : (
              <ProvincePair key={field} {...props} writable={props.provinceWritable} />
            );
          const values = source === 'preset' ? props.model.preview!.fields : props.model.preview!.customFields;
          if (!Object.hasOwn(values, code)) return null;
          const custom = form.customFields.find((item) => item.id === code);
          const label = source === 'preset' ? presetLabels[code] : custom?.name;
          if (!label) return null;
          return (
            <FieldPair
              key={field}
              {...props}
              source={source}
              code={code}
              label={label}
              readonly={
                mode === 'readonly' ||
                (source === 'preset' &&
                  code === EMPLOYMENT_TYPE_FIELD &&
                  (props.model.initiator === 'manager' || props.model.initiator === 'employee'))
              }
              required={source === 'preset' && required.has(code)}
              valueType={custom?.valueType}
              options={custom?.options}
            />
          );
        })}
      </div>
    </fieldset>
  );
}

interface PairProps extends TransferFormProps {
  source: 'preset' | 'custom';
  code: string;
  label: string;
  readonly: boolean;
  required: boolean;
  valueType?: string;
  options?: readonly CustomFieldOption[];
}
function FieldPair(props: PairProps) {
  const { model, source, code, label, required } = props;
  const preview = model.preview!;
  const key = source === 'preset' ? 'fields' : 'customFields';
  const value = Object.hasOwn(model[key], code) ? model[key][code] : preview[key][code];
  // 非 select 自定义字段也带 options: []，只有 select 才按选项集取名称，否则会被误当作引用选择。
  const choices =
    source === 'preset'
      ? choicesFor(model, code)
      : props.valueType === 'select'
        ? props.options?.map((option) => ({ id: option.value, name: option.label }))
        : undefined;
  return (
    <div className="transfer-field-pair">
      <div className="transfer-before">
        <span>
          {text.original}
          {label}
        </span>
        <output>{valueText(preview.before?.[key]?.[code], model.beforeReferences?.[code] ?? choices)}</output>
      </div>
      <label>
        {text.updated}
        {label}
        {required && text.required}
        <FieldControl {...props} value={value ?? null} choices={choices} />
      </label>
    </div>
  );
}

function FieldControl(props: PairProps & { value: FieldValue; choices?: readonly Choice[] }) {
  const { code, source, value, readonly, required, onField, valueType, choices } = props;
  const onChange = (next: FieldValue) => onField?.(source, code, next);
  // 设计 §5：停用选项只在已选（本单当前值或调整前的原值）时出现，且不可新选。
  const before = props.model.preview?.before?.customFields?.[code];
  if (!readonly && valueType === 'select')
    return (
      <select
        name={code}
        required={required}
        value={value == null ? '' : String(value)}
        onChange={(event) => onChange(event.target.value || null)}
      >
        <option value="">{text.choose}</option>
        {(props.options ?? [])
          .filter((option) => option.enabled || option.value === value || option.value === before)
          .map((option) => (
            <option key={option.value} value={option.value} disabled={!option.enabled}>
              {option.label}
              {!option.enabled && text.disabledOption}
            </option>
          ))}
      </select>
    );
  const boolean =
    valueType === 'boolean' || code === 'isDepartmentHead' || code === 'isStoreManager' || code === 'isKeyPerson';
  if (!readonly && choices) return <ReferenceControl {...props} choices={choices} />;
  if (!readonly && boolean)
    return (
      <select
        name={code}
        required={required}
        value={value == null ? '' : String(value)}
        onChange={(event) => onChange(event.target.value === '' ? null : event.target.value === 'true')}
      >
        <option value="">{text.choose}</option>
        <option value="true">{text.yes}</option>
        <option value="false">{text.no}</option>
      </select>
    );
  const numeric = valueType === 'integer' || valueType === 'decimal';
  return (
    <input
      name={code}
      required={required}
      readOnly={readonly}
      aria-readonly={readonly || undefined}
      type={valueType === 'date' ? 'date' : numeric ? 'number' : 'text'}
      step={valueType === 'decimal' ? 'any' : undefined}
      value={readonly && (choices || boolean) ? valueText(value, choices) : value == null ? '' : String(value)}
      onChange={(event) =>
        onChange(event.target.value === '' ? null : numeric ? Number(event.target.value) : event.target.value)
      }
    />
  );
}

function ReferenceControl(props: PairProps & { value: FieldValue; choices: readonly Choice[] }) {
  const { code, choices, onReferenceQuery, label } = props;
  const [name, setName] = useState('');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const query = async (next: number) => {
    if (!onReferenceQuery || loading) return;
    setLoading(true);
    try {
      await onReferenceQuery(code, name, next);
      setPage(next);
    } finally {
      setLoading(false);
    }
  };
  return (
    <div className="transfer-reference">
      <ReferenceSelect {...props} loading={loading} />
      {onReferenceQuery && code !== 'employType' && code !== EMPLOYMENT_TYPE_FIELD && (
        <div className="transfer-reference-search">
          {code !== 'departmentId' && (
            <>
              <input
                aria-label={`${label}${text.referenceSearch}`}
                placeholder={text.referenceSearch}
                value={name}
                disabled={loading}
                onChange={(event) => setName(event.target.value)}
              />
              <button
                type="button"
                disabled={loading}
                onClick={() => {
                  void query(1);
                }}
              >
                {text.search}
              </button>
            </>
          )}
          <button
            type="button"
            disabled={loading || page === 1}
            onClick={() => {
              void query(page - 1);
            }}
          >
            {text.previous}
          </button>
          <button
            type="button"
            disabled={loading || choices.length < 100}
            onClick={() => {
              void query(page + 1);
            }}
          >
            {text.next}
          </button>
        </div>
      )}
    </div>
  );
}

/** 表单本身能否提交（与按钮权限无关）：忙、未取得预览、必填项不可用或缺失时都不能提交。HR 全页表单共用此口径。 */
export function transferBlocked({ model, busy, actionsDisabled }: TransferFormProps): boolean {
  const preview = model.preview;
  return (
    !!busy ||
    !!actionsDisabled ||
    !preview ||
    !!preview.requiredFieldsUnavailable ||
    headTransferBlocked(model) ||
    missingTransferRequiredFields(preview.form, { ...preview.fields, ...model.fields }).length > 0
  );
}

function TransferActions(props: TransferFormProps) {
  const { model, onAction, submitOnly } = props;
  const preview = model.preview;
  const allowed = preview?.allowedActions;
  const direct = model.initiator !== 'employee' && preview?.allowDirectTransfer;
  const blocked = transferBlocked(props);
  return (
    <div className="transfer-actions">
      {preview?.requiredFieldsUnavailable && <p role="alert">{text.requiredUnavailable}</p>}
      <button type="button" disabled={blocked || allowed?.application !== true} onClick={() => onAction?.('submit')}>
        {text.submit}
      </button>
      {!submitOnly && (
        <button type="button" disabled={blocked || allowed?.application !== true} onClick={() => onAction?.('draft')}>
          {text.draft}
        </button>
      )}
      {direct && allowed?.directList === true ? (
        <button
          type="button"
          data-button-code="Employment.Tranfer"
          disabled={blocked}
          onClick={() => onAction?.('direct')}
        >
          {text.direct}
        </button>
      ) : null}
      {direct && allowed?.directRow === true ? (
        <button
          type="button"
          data-button-code="EmploymentRecord.LineOp.Transfer"
          disabled={blocked}
          onClick={() => onAction?.('direct')}
        >
          {text.directRow}
        </button>
      ) : null}
    </div>
  );
}

function ReferenceSelect(props: PairProps & { value: FieldValue; choices: readonly Choice[]; loading: boolean }) {
  const { code, source, value, choices, onField, label, required, loading } = props;
  return (
    <select
      name={code}
      required={required}
      aria-label={`${text.updated}${label}`}
      multiple={code === 'addedSubordinateIds'}
      value={code === 'addedSubordinateIds' ? (Array.isArray(value) ? value : []) : value == null ? '' : String(value)}
      disabled={loading}
      onChange={(event) =>
        onField?.(
          source,
          code,
          code === 'addedSubordinateIds'
            ? Array.from(event.target.selectedOptions, (option) => option.value)
            : event.target.value || null,
        )
      }
    >
      {code !== 'addedSubordinateIds' && <option value="">{text.choose}</option>}
      {value && !Array.isArray(value) && !choices.some((item) => item.id === value) ? (
        <option value={String(value)}>{valueText(value)}</option>
      ) : null}
      {choices
        .filter((item) => code !== 'addedSubordinateIds' || item.id !== props.model.employeeId)
        .map((item) => (
          <option key={item.id} value={item.id}>
            {item.name}
          </option>
        ))}
    </select>
  );
}

/** DEC-205：员工端默认隐藏带编；其余入口按字段权限展示，编制写权在保存事务独立判断。 */
function CarriedEstablishment({ model, busy, onWithEstablishment }: TransferFormProps) {
  if (
    model.initiator === 'employee' ||
    !model.preview ||
    (model.catalog.viewableFields && !model.catalog.viewableFields.includes('withEstablishment'))
  )
    return null;
  const editable = !model.catalog.editableFields || model.catalog.editableFields.includes('withEstablishment');
  return (
    <label>
      <input
        type="checkbox"
        name="withEstablishment"
        disabled={busy || !editable}
        checked={model.withEstablishment === true}
        onChange={(event) => onWithEstablishment?.(event.target.checked)}
      />
      {text.withEstablishment}
    </label>
  );
}
