import { expect, it } from 'vitest';
import { previewInput, transferBody } from './api.js';
import { applyPendingDraft } from './draft-restore.js';
import { withReread } from './hr-conflict.js';
import type { FieldMode, TransferFormModel } from './types.js';

const place = 'placeRegionCode';
const code = 'preset:placeRegionCode';
const model = (
  mode: FieldMode,
  value: string | null,
  initiator: TransferFormModel['initiator'] = 'hr',
): TransferFormModel => ({
  initiator,
  employeeId: 'employee',
  effectiveDate: '2026-10-01',
  transferTypeCode: 'in_department',
  reasonCode: '',
  employees: [],
  departments: [],
  catalog: { types: [], reasons: [] },
  fields: { place: '合成地点', [place]: value },
  customFields: {},
  preview: {
    employeeRevision: 1,
    fields: { [place]: '110000' },
    customFields: {},
    before: { fields: { [place]: '110000' }, customFields: {} },
    allowDirectTransfer: true,
    form: {
      id: 'form',
      name: '合成调动',
      isStandard: true,
      excludedAutofillFields: [],
      fieldModes: { [code]: mode, 'preset:place': 'editable' },
      customFields: [],
    },
  },
});

it('没有当前可编辑表单模式或走自助入口时，不把旧缓存的省份送往预览或写入', () => {
  for (const draft of [model('readonly', '440000'), model('hidden', null), model('editable', '440000', 'manager')]) {
    expect(previewInput(draft).fields).toEqual({ place: '合成地点' });
    expect(transferBody(draft, 'direct').fields).toEqual({ place: '合成地点' });
  }
});

it('只发送变更的省份；显式清空和合法编码进入同一任职载荷', () => {
  expect(transferBody(model('editable', '110000'), 'direct').fields).not.toHaveProperty(place);
  expect(transferBody(model('editable', null), 'direct').fields).toHaveProperty(place, null);
  expect(transferBody(model('editable', '440000'), 'direct').fields).toHaveProperty(place, '440000');
});

it('另一员工的旧暂存不能回填到新对象；权限撤销后同一原单也不能回填', () => {
  const cache = { employeeId: 'original', fields: { [place]: '440000' }, customFields: {} };
  const stale = { ...model('editable', '440000'), fields: {}, pendingDraft: cache };
  expect(applyPendingDraft(stale).fields).not.toHaveProperty(place);
  const revoked = { ...model('readonly', '440000'), fields: {}, pendingDraft: { ...cache, employeeId: 'employee' } };
  expect(applyPendingDraft(revoked).fields).not.toHaveProperty(place);
});

it('调动改回北京后遇到 409，确认重读后仍只重提其他任职改动', () => {
  const changed = model('editable', '440000');
  const restored = { ...changed, fields: { ...changed.fields, [place]: '110000' } };
  expect(transferBody(restored, 'direct').fields).not.toHaveProperty(place);
  const latest = { [place]: '310000' };
  const preview = {
    ...restored.preview!,
    employeeRevision: 2,
    fields: latest,
    before: { fields: latest, customFields: {} },
  };
  const reread = withReread(restored, 'employee', { preview });
  expect(transferBody(reread, 'direct').fields).toEqual({ place: '合成地点' });
  expect(reread.fields[place] ?? reread.preview?.fields[place]).toBe('310000');
  expect(transferBody(withReread(changed, 'employee', { preview }), 'direct').fields).toHaveProperty(place, '440000');
});
