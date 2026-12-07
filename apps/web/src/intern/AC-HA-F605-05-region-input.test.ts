import { expect, it } from 'vitest';
import type { Values } from '../foundation/forms/values.js';
import { applicationBody as probationApplication } from '../probation/model.js';
import { createAccess, createBody } from './create-model.js';
import { providedFields } from './create-profile.js';
import { applicationBody as internApplication, regularizeBody } from './model.js';

const native = 'nativeRegionCode';
const place = 'placeRegionCode';
const grant = (editableFields: string[]) => ({
  objectCode: 'TenantBase.EmployeeInformation',
  dataOperations: { update: true, create: true },
  editableFields,
  viewableFields: editableFields,
  buttons: [{ buttonCode: 'update', level: 'detail' }],
});

it('实习建档的两种省份分别进入任职和档案，不把未选择的值当作清空', () => {
  expect(providedFields({}, [native, place], [])).toEqual([]);
  expect(createBody({ [native]: '110000', [place]: '440000' }, undefined, false)).toMatchObject({
    fields: { [place]: '440000' },
    profile: { [native]: '110000' },
  });
  expect(createBody({ [native]: null }, undefined, false)).toMatchObject({ profile: { [native]: null } });
  expect(createBody({}, undefined, false).fields).not.toHaveProperty(place);
});

it('实习籍贯编辑权来自档案对象', () => {
  expect(createAccess(undefined, undefined, undefined, grant([native])).field(native).editable).toBe(true);
  expect(createAccess(undefined, grant([native]), undefined, grant(['registAddress'])).field(native).visible).toBe(
    false,
  );
});

it('直接实习转正只提交已修改的省份，显式清空发 null', () => {
  const baseline = { [place]: '110000', departmentId: 'department' };
  const body: (values: Values, revision: number, baseline: Values) => Values = regularizeBody;
  expect(body({ ...baseline, [place]: '440000' }, 4, baseline)).toEqual({
    departmentId: 'department',
    probation: false,
    fields: { [place]: '440000' },
  });
  expect(body({ ...baseline, [place]: null }, 4, baseline).fields).toEqual({ [place]: null });
  expect(body(baseline, 4, baseline)).not.toHaveProperty('fields');
  expect(body({ departmentId: 'department' }, 4, baseline)).not.toHaveProperty('fields');
});

const applications = [
  ['转正申请', probationApplication],
  ['实习转正申请', internApplication],
] as const;

it.each(applications)('%s 只提交实际修改的工作地省份，清空发 null', (_name, adapter) => {
  const body: (values: Values, revision: number, baseline: Values) => Values = adapter;
  const baseline = { [place]: '110000' };
  expect(body({ [place]: '440000' }, 4, baseline)).toMatchObject({ fields: { [place]: '440000' } });
  expect(body({ [place]: null }, 4, baseline).fields).toHaveProperty(place, null);
  expect(body(baseline, 4, baseline).fields ?? {}).not.toHaveProperty(place);
  expect(body({}, 4, baseline).fields ?? {}).not.toHaveProperty(place);
});
