import { expect, it } from 'vitest';
import { personEditable, recordEditable } from './edit-model.js';
import { profileSections } from './model.js';

const native = 'nativeRegionCode';
const place = 'placeRegionCode';
const record = { id: 'record', revision: 1, kind: 'hire', status: 'effective', fields: { [place]: null } };
const grant = (editableFields: string[], viewableFields = editableFields) => ({
  objectCode: 'TenantBase.EmploymentRecord',
  dataOperations: { view: true, update: true },
  editableFields,
  viewableFields,
  buttons: ['update', 'Employment.Edit'].map((buttonCode) => ({ buttonCode, level: 'detail' })),
});

it('档案基础信息在籍贯之后登记独立字段，只有精确查看及编辑权可写', () => {
  const fields = profileSections.find((section) => section.key === 'basic')!.fields;
  expect(fields[fields.indexOf('registAddress') + 1]).toBe(native);
  expect(personEditable(grant(['name', native]))).toEqual(['name']);
  expect(personEditable(grant(['name', native]), true)).toEqual([native]);
  expect(personEditable(grant(['registAddress', place]), true)).toEqual([]);
  expect(personEditable(grant([], [native]), true)).toEqual([]);
});

it('任职补正按当前对象和独立字段编辑权登记省份，不借相邻字段或专用入口', () => {
  expect(recordEditable(grant([place]), record)).toEqual([place]);
  expect(recordEditable(grant(['place', native]), record)).toEqual(['place']);
  expect(recordEditable(grant([], [place]), record)).toEqual([]);
  expect(recordEditable(grant([place]), { ...record, fields: {} })).toEqual([]);
  expect(recordEditable(grant([place]), { ...record, employeeStatus: 1 })).toEqual([]);
});
