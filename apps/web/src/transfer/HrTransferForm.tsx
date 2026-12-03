import { codeText } from '../foundation/code-text.js';
import type { ReactNode } from 'react';
import { TRANSFER_FORM_OPTIONS_PATH } from '../esign/model.js';
import { TemplatePicker, chosenTemplates, useTemplateOptions, type TemplateOptions } from '../esign/TemplatePicker.js';
import { EmploymentFields, SelectionFields, transferBlocked } from '../self-service/shared/TransferForm.js';
import {
  hrActionLabels,
  hrActionState,
  hrFormActions,
  hrSections,
  type HrFormAction,
  type HrFormMode,
  type HrSection,
} from './hr-form-model.js';
import { InsuranceFields } from './InsuranceFields.js';
import { ContractDetails, DutyFields, LinkageAccess, PersonSelect, TrialFields } from './LinkageFields.js';
import { hrFormText as h, linkageText, text } from './messages.js';
import type { LinkageDraft, TransferFormProps } from './types.js';

export interface HrTransferFormProps extends TransferFormProps {
  readonly mode: HrFormMode;
  /** 任职记录对象的新建写权限（create + 可编辑字段），由页面按当前权限算出。 */
  readonly writable: boolean;
  readonly onCancel: () => void;
}
interface SectionProps extends HrTransferFormProps {
  readonly esign: { readonly signing: boolean; readonly options: TemplateOptions };
}

const ESIGN_CODES = ['electronicSignature', 'esignTemplateIds'];
/** F-481 §3.1：两字段都可见、变更合同且选“是”时才读模板选项（esign/routes.ts，授权同发起调动）。 */
function useEsign({ model }: HrTransferFormProps) {
  const viewable = model.catalog.viewableFields;
  const shown = !viewable || ESIGN_CODES.every((code) => viewable.includes(code));
  const signing = shown && !!model.linkage?.changeContract && model.linkage.electronicSignature === true;
  return { signing, options: useTemplateOptions(signing ? TRANSFER_FORM_OPTIONS_PATH : null) };
}

/**
 * HR 全页表单按原站四个区块：调动信息 / 任职调整 / 薪资调整 / 合同变更，右侧锚点导航（#333 第 1 轮 P2-5）。
 * 底部按钮按入口区分：“调动”为取消 / 保存，“他人调动申请”为取消 / 暂存 / 提交（P2-1）。
 */
export function HrTransferForm(props: HrTransferFormProps) {
  const esign = useEsign(props);
  return (
    <form className="hr-transfer-form" onSubmit={(event) => event.preventDefault()} aria-label={text.subtitle}>
      <div className="hr-transfer-sections">
        <InfoSection {...props} />
        <AdjustmentSection {...props} />
        <SalarySection {...props} />
        <ContractSection {...props} esign={esign} />
        <HrActions {...props} esign={esign} />
      </div>
      <HrAnchorNav />
    </form>
  );
}

function HrAnchorNav() {
  return (
    <nav className="hr-transfer-anchors" aria-label={h.sections}>
      {hrSections.map((section) => (
        <button
          key={section.key}
          type="button"
          onClick={() => document.getElementById(section.id)?.scrollIntoView({ block: 'start' })}
        >
          {section.label}
        </button>
      ))}
    </nav>
  );
}

function SectionFrame({ section, busy, children }: { section: HrSection; busy?: boolean; children: ReactNode }) {
  const meta = hrSections.find((item) => item.key === section)!;
  return (
    <fieldset id={meta.id} disabled={busy} className="hr-transfer-section">
      <legend>{meta.label}</legend>
      {children}
    </fieldset>
  );
}

function InfoSection(props: HrTransferFormProps) {
  const { model, busy, onLinkage } = props;
  // 联动字段等预览返回后再显示；三组单选的初值“否”是前端空草稿的默认值（useTransferForm、linkage-api），不来自预览。
  const draft = model.preview ? model.linkage : undefined;
  const employee = model.employees.find((item) => item.id === model.employeeId);
  const people = model.employees.filter((item) => item.id !== model.employeeId);
  const change = (patch: Partial<LinkageDraft>) => onLinkage?.(patch);
  return (
    <SectionFrame section="info" busy={busy}>
      <SelectionFields {...props} />
      <div className="transfer-grid">
        {draft && (
          <LinkageAccess catalog={model.catalog} codes={['handoverPersonId']}>
            <PersonSelect
              name="handoverPersonId"
              label={linkageText.handoverPerson}
              value={draft.handoverPersonId}
              people={people}
              onChange={(handoverPersonId) => change({ handoverPersonId })}
            />
          </LinkageAccess>
        )}
        {employee && (
          <div className="hr-readonly-field">
            <span>{h.jobNumber}</span>
            <output name="jobNumber">{codeText(employee.code)}</output>
          </div>
        )}
        {draft && <InfoLinkage {...props} draft={draft} change={change} />}
      </div>
      <p className="hr-form-gap">{h.infoGap}</p>
    </SectionFrame>
  );
}

interface LinkageProps extends HrTransferFormProps {
  readonly draft: LinkageDraft;
  readonly change: (patch: Partial<LinkageDraft>) => void;
}
function InfoLinkage({ model, draft, change, onWithEstablishment }: LinkageProps) {
  return (
    <>
      <LinkageAccess catalog={model.catalog} codes={['adjustSalary']}>
        <YesNo
          name="adjustSalary"
          label={h.adjustSalary}
          value={draft.adjustSalary}
          onChange={(adjustSalary) => change({ adjustSalary })}
        />
      </LinkageAccess>
      <LinkageAccess catalog={model.catalog} codes={['isChangeContract', 'contractChange']}>
        <YesNo
          name="changeContract"
          label={h.changeContract}
          value={draft.changeContract}
          // 切换是否变更合同时，电子签两项一并清空（F-481 §8.1）。
          onChange={(changeContract) =>
            change({ changeContract, electronicSignature: undefined, esignTemplateIds: undefined })
          }
        />
      </LinkageAccess>
      <LinkageAccess catalog={model.catalog} codes={['withEstablishment']}>
        <YesNo
          name="withEstablishment"
          label={h.withEstablishment}
          value={model.withEstablishment === true}
          onChange={(value) => onWithEstablishment?.(value)}
        />
      </LinkageAccess>
      <TrialFields catalog={model.catalog} draft={draft} change={change} />
    </>
  );
}

/**
 * “是 / 否”单选，前端初值为否。是否调整薪资、是否变更合同在 `14` 审批详情字段表中标必填；
 * 是否带编制调动的已选值与必填星号原站无证据（#333 第 2 轮 P3-2），沿用现有实现，未按原站验证。
 */
function YesNo(props: { name: string; label: string; value: boolean; onChange: (value: boolean) => void }) {
  const { name, label, value, onChange } = props;
  return (
    <div role="radiogroup" aria-label={label} className="hr-yes-no">
      <span>
        {label}
        {text.required}
      </span>
      <label>
        <input type="radio" name={name} value="true" checked={value} onChange={() => onChange(true)} />
        {text.yes}
      </label>
      <label>
        <input type="radio" name={name} value="false" checked={!value} onChange={() => onChange(false)} />
        {text.no}
      </label>
    </div>
  );
}

function AdjustmentSection(props: HrTransferFormProps) {
  const { model, busy, onLinkage } = props;
  const people = model.employees.filter((item) => item.id !== model.employeeId);
  return (
    <SectionFrame section="adjustment" busy={busy}>
      {model.preview ? <EmploymentFields {...props} provinceWritable={props.writable} /> : <p>{text.readyHint}</p>}
      {model.linkage && model.preview && (
        <LinkageAccess catalog={model.catalog} codes={['dutyTransfer']}>
          <DutyFields draft={model.linkage} people={people} change={(patch) => onLinkage?.(patch)} />
        </LinkageAccess>
      )}
    </SectionFrame>
  );
}

/** 原站选“否”时本区块仍显示；社保三对字段与“是否调整薪资”无关，始终显示（设计 F-474-8b §1.1）。 */
function SalarySection({ model, busy, onLinkage }: HrTransferFormProps) {
  return (
    <SectionFrame section="salary" busy={busy}>
      <p>{model.linkage?.adjustSalary ? linkageText.salaryHint : h.salaryOff}</p>
      {model.linkage && model.preview && (
        <InsuranceFields model={model} draft={model.linkage} change={(patch) => onLinkage?.(patch)} />
      )}
    </SectionFrame>
  );
}

function ContractSection({ model, busy, onLinkage, esign }: SectionProps) {
  const draft = model.linkage;
  const change = (patch: Partial<LinkageDraft>) => onLinkage?.(patch);
  return (
    <SectionFrame section="contract" busy={busy}>
      {draft?.changeContract ? (
        <>
          <LinkageAccess catalog={model.catalog} codes={['isChangeContract', 'contractChange']}>
            <div className="transfer-grid">
              <ContractDetails draft={draft} contracts={model.contracts ?? []} change={change} />
            </div>
          </LinkageAccess>
          <LinkageAccess catalog={model.catalog} codes={ESIGN_CODES}>
            <EsignFields draft={draft} options={esign.options} change={change} />
          </LinkageAccess>
        </>
      ) : (
        <p>{h.contractOff}</p>
      )}
    </SectionFrame>
  );
}

/** 发起电子文件签署：是 / 否都不预选（未选 = 否，U6）；选“是”后必选至少一份模板。 */
function EsignFields(props: {
  draft: LinkageDraft;
  options: TemplateOptions;
  change: (patch: Partial<LinkageDraft>) => void;
}) {
  const { draft, options, change } = props;
  const choose = (value: boolean) => change({ electronicSignature: value, esignTemplateIds: value ? [] : undefined });
  return (
    <div className="transfer-grid">
      <div role="radiogroup" aria-label={h.electronicSignature} className="hr-yes-no">
        <span>{h.electronicSignature}</span>
        {[true, false].map((value) => (
          <label key={String(value)}>
            <input
              type="radio"
              name="electronicSignature"
              value={String(value)}
              checked={draft.electronicSignature === value}
              onChange={() => choose(value)}
            />
            {value ? text.yes : text.no}
          </label>
        ))}
      </div>
      {draft.electronicSignature === true && (
        <TemplatePicker
          options={options}
          value={draft.esignTemplateIds ?? []}
          onChange={(esignTemplateIds) => change({ esignTemplateIds })}
        />
      )}
    </div>
  );
}

function HrActions(props: SectionProps) {
  const { model, mode, writable, onAction, onCancel, esign } = props;
  // 选了“是”却没有可提交的模板（未选、无可用模板、读取失败）时不能保存 / 提交。
  const esignBlocked = esign.signing && !chosenTemplates(esign.options, model.linkage?.esignTemplateIds ?? []).length;
  const blocked = transferBlocked(props) || esignBlocked;
  const state = hrActionState({ mode, writable, blocked, preview: model.preview });
  const run: Record<HrFormAction, () => void> = {
    cancel: onCancel,
    draft: () => onAction?.('draft'),
    submit: () => onAction?.('submit'),
    save: () => onAction?.('direct'),
  };
  return (
    <div className="transfer-actions hr-transfer-actions">
      {model.preview?.requiredFieldsUnavailable && <p role="alert">{text.requiredUnavailable}</p>}
      {state.hint && <p role="note">{state.hint}</p>}
      {hrFormActions[mode].map((action) => (
        <button
          key={action}
          type="button"
          className={action === 'cancel' ? undefined : 'hr-primary'}
          data-button-code={action === 'save' ? 'Employment.Tranfer' : undefined}
          disabled={!state.enabled[action]}
          onClick={run[action]}
        >
          {hrActionLabels[action]}
        </button>
      ))}
    </div>
  );
}
