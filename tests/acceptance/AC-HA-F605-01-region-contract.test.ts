import { APPROVAL_TYPES, STANDARD_GRANT_CODES } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { requireEmploymentWrite, trimEmploymentResponse } from '../../apps/api/src/modules/employment/context.js';
import { presetFieldsSchema } from '../../apps/api/src/modules/employment/fields.js';
import { createPermissionAuthorizer } from '../../apps/api/src/modules/permission/authorizer.js';
import { resolveModuleScope } from '../../apps/api/src/modules/permission/module-access.js';
import { authorize as authorizePersonnel, trim as trimPersonnel } from '../../apps/api/src/modules/personnel/access.js';
import { employeeInput } from '../../apps/api/src/modules/personnel/validation.js';
import {
  addMember,
  BASE,
  createProfile,
  grant,
  makeGrantable,
  myObject,
  type MyObjectPermission,
  seedPermissionWorld,
  setObjectPermission,
} from './AC-PRM-support.js';

const testDb = useTestDb();
const sources = [
  {
    objectCode: 'TenantBase.EmploymentRecord',
    fieldCode: 'placeRegionCode',
    oldField: 'place',
    value: '440000',
  },
  {
    objectCode: 'TenantBase.EmployeeInformation',
    fieldCode: 'nativeRegionCode',
    oldField: 'registAddress',
    value: '110000',
  },
] as const;

describe('AC-HA-F605-01 两个省份字段的配置、授权与投影', () => {
  let world: Awaited<ReturnType<typeof seedPermissionWorld>>;
  const clock = () => new Date('2026-11-30T12:00:00Z');

  beforeAll(async () => {
    world = await seedPermissionWorld(testDb().db);
  });

  it.each(sources)('$objectCode 可独立配置 $fieldCode，拒绝借用相邻授权', async (source) => {
    const { objectCode, fieldCode, oldField, value } = source;
    const other = sources.find((item) => item !== source)!;
    const user = await addMember(world, 'f605');
    const profile = await createProfile(world, `f605-${fieldCode}`);
    await makeGrantable(world, [profile.id]);
    expect((await grant(world, user.id, profile.id)).status).toBe(201);
    for (const item of sources) {
      const response = await setObjectPermission(
        world,
        profile,
        { dataOperations: { create: true, update: true, delete: false }, fields: [], buttons: [] },
        item.objectCode,
      );
      expect(response.status, await response.clone().text()).toBe(200);
    }

    const authorize = createPermissionAuthorizer(world.db, undefined, clock);
    const deps = { db: world.db, authorize, clock };
    const ctx = {
      tenantId: world.tenant.id,
      userId: user.id,
      timezone: world.tenant.timezone,
      now: clock(),
      expectedRevision: 0,
      commandId: '',
      authorize,
    };
    const submit = (payload: Record<string, string | null>, operation: 'create' | 'update' = 'update') =>
      objectCode === sources[0].objectCode
        ? requireEmploymentWrite(ctx, operation, { fields: payload })
        : authorizePersonnel(authorize, { ...ctx, objectCode }, operation, payload);
    const project = async (province: string | null) => {
      const row = { [oldField]: '合成旧文本', [fieldCode]: province };
      if (objectCode !== sources[0].objectCode) return trimPersonnel(deps, ctx, objectCode, row);
      const result = (await trimEmploymentResponse(deps, ctx, { fields: row })) as { fields: typeof row };
      return result.fields;
    };
    const pathOf = (object: string) => `${BASE}/profiles/${profile.id}/objects/${object}/fields`;
    async function saveField(object: string, field: string, view: boolean, edit: boolean, catalogDigest?: string) {
      const response = await world.api.request('PUT', pathOf(object), {
        ...world.asAdmin,
        ifMatch: profile.revision,
        body: { catalogDigest, fields: [{ fieldCode: field, view, edit }] },
      });
      expect(response.status, await response.clone().text()).toBe(200);
      profile.revision = ((await response.json()) as { revision: number }).revision;
    }
    async function checkDenied() {
      const response = await myObject(world, user, objectCode);
      expect(response.status).toBe(200);
      const permission = (await response.json()) as MyObjectPermission;
      expect(permission.viewableFields).not.toContain(fieldCode);
      expect(permission.editableFields).not.toContain(fieldCode);
      expect(await project(value)).not.toHaveProperty(fieldCode);
      await expect(submit({ [fieldCode]: value })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
      if (objectCode === sources[0].objectCode) {
        await expect(submit({ [fieldCode]: value }, 'create')).rejects.toMatchObject({
          status: 403,
          code: 'FORBIDDEN',
        });
      }
    }

    const metadata = await world.api.request('GET', `${pathOf(objectCode)}?code=${fieldCode}`, world.asAdmin);
    expect(metadata.status).toBe(200);
    const configuration = (await metadata.json()) as { catalogDigest: string; items: unknown[] };
    expect(configuration.items, `身份配置目录应登记可配置字段 ${fieldCode}，默认关闭查看和编辑`).toEqual([
      { fieldCode, system: false, view: false, edit: false },
    ]);
    const wrongOwner = await world.api.request('GET', `${pathOf(other.objectCode)}?code=${fieldCode}`, world.asAdmin);
    expect(wrongOwner.status).toBe(200);
    expect(await wrongOwner.json()).toMatchObject({ items: [], total: 0 });
    await checkDenied();

    const range = await world.api.request('PUT', `${BASE}/profiles/${profile.id}/data-scopes/TenantBase`, {
      ...world.asAdmin,
      ifMatch: 0,
      body: { targetKind: 'app', targetCode: '', seeAll: true },
    });
    expect(range.status, await range.clone().text()).toBe(200);
    expect(await resolveModuleScope(deps, ctx, undefined, objectCode)).toMatchObject({ all: true });
    await checkDenied();

    await saveField(objectCode, oldField, true, true);
    expect(await project(value)).toEqual({ [oldField]: '合成旧文本' });
    await expect(submit({ [oldField]: '合成旧文本' })).resolves.toBeUndefined();
    await checkDenied();

    await saveField(other.objectCode, other.fieldCode, true, true);
    const otherPermission = (await (await myObject(world, user, other.objectCode)).json()) as MyObjectPermission;
    expect(otherPermission.viewableFields).toContain(other.fieldCode);
    expect(otherPermission.editableFields).toContain(other.fieldCode);
    await checkDenied();

    await saveField(objectCode, fieldCode, true, false, configuration.catalogDigest);
    expect(await project(value)).toEqual({ [oldField]: '合成旧文本', [fieldCode]: value });
    expect(await project(null)).toHaveProperty(fieldCode, null);
    await expect(submit({ [fieldCode]: value })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    await saveField(objectCode, fieldCode, true, true);
    const effective = (await (await myObject(world, user, objectCode)).json()) as MyObjectPermission;
    expect(effective.viewableFields).toContain(fieldCode);
    expect(effective.editableFields).toContain(fieldCode);
    await expect(submit({ [fieldCode]: value })).resolves.toBeUndefined();
    await expect(submit({ [fieldCode]: null })).resolves.toBeUndefined();
    if (objectCode === sources[0].objectCode) {
      await expect(submit({ [fieldCode]: value }, 'create')).resolves.toBeUndefined();
    }

    await saveField(objectCode, fieldCode, false, false);
    await checkDenied();
    await expect(submit({ [fieldCode]: null })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });
  });

  it('两对标准授权项只随组织员工的两类管理员身份预置', () => {
    const expected = ['standard_org_system_admin', 'standard_hr_admin'].flatMap((profileCode) =>
      sources.flatMap(({ objectCode, fieldCode }) =>
        ['view', 'edit'].map((mode) => `${profileCode}/${objectCode}/field:${fieldCode}:${mode}`),
      ),
    );
    const actual = STANDARD_GRANT_CODES.filter((code) =>
      sources.some(({ fieldCode }) => code.includes(`/field:${fieldCode}:`)),
    );
    expect([...actual].sort()).toEqual(expected.sort());
  });

  it('任职审批按业务放行工作地省份，通用档案输入和审批白名单不开放籍贯省份', () => {
    expect(presetFieldsSchema.safeParse({ placeRegionCode: '440000' }).success).toBe(true);
    expect(() => employeeInput({ nativeRegionCode: '110000' })).toThrow(
      expect.objectContaining({ status: 400, code: 'VALIDATION_FAILED' }),
    );
    const allowed = ['hire', 'transfer', 'regularization', 'intern_regularization'];
    for (const type of Object.values(APPROVAL_TYPES)) {
      expect(type.formFields.some((field) => field === 'placeRegionCode')).toBe(allowed.includes(type.code));
      expect(type.formFields).not.toContain('nativeRegionCode');
    }
  });
});
