import { expect, it } from 'vitest';
import { createAccess, createBody } from './create-model.js';
import { providedFields } from './create-profile.js';
import { regularizeBody } from './model.js';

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

it('实习籍贯编辑权来自档案对象而非任职对象；直接实习转正不序列化省份', () => {
  expect(createAccess(undefined, undefined, undefined, grant([native])).field(native).editable).toBe(true);
  expect(createAccess(undefined, grant([native]), undefined, grant(['registAddress'])).field(native).visible).toBe(
    false,
  );
  expect(regularizeBody({ [place]: '440000', departmentId: 'department' })).toEqual({
    departmentId: 'department',
    probation: false,
  });
});
