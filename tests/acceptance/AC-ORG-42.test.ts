/**
 * AC-ORG-42（F-036 S3′）：继承矩阵由创建时的策略行决定，重建不重新读矩阵（DEC-244③）。
 * 创建时不继承的预置字段（isDepartmentHead / isStoreManager / addedSubordinateIds）与 inherit:false 的自定义字段，
 * 在通用组织调整（直接方式，人工覆盖）、F-006（system-input 经理）、F-006→F-007、纯 F-007 四条链上重建后仍为空，不被补回；
 * employType 等系统派生值不被清成空。
 */
import { runEmploymentActivations } from '@italent/api';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { execWorld } from './AC-OA-exec-support.js';
import { rename } from './AC-OA-items-support.js';
import { orgPeopleWorld } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb();
type Field = 'custom' | 'isDepartmentHead' | 'isStoreManager' | 'addedSubordinateIds';
type Chain = 'generic' | 'F-006' | 'F-006→F-007' | 'F-007';
type EmployType = 'internal' | 'intern' | 'external';
const cases = (['custom', 'isDepartmentHead', 'isStoreManager', 'addedSubordinateIds'] as Field[]).flatMap((field) =>
  (['generic', 'F-006', 'F-006→F-007', 'F-007'] as Chain[]).map((chain) => ({
    field,
    chain,
    employType: 'internal' as EmployType,
  })),
);
// 设计 §7.2 R7-P2-02：系统派生的雇佣关系与继承矩阵无关。直接方式、F-006、F-006→F-007 三条链各对照另外两种雇佣关系
// （internal 已由上面的 16 例覆盖），断言实际传到每条重建后的组织调整，不只是默认值 internal。
const employTypeCases = (['intern', 'external'] as EmployType[]).flatMap((employType) =>
  (['generic', 'F-006', 'F-006→F-007'] as Chain[]).map((chain) => ({ field: 'custom' as Field, chain, employType })),
);

it.each([...cases, ...employTypeCases])(
  'AC-ORG-42 继承矩阵 / $field / $chain / $employType',
  async ({ field, chain, employType }) => {
    const { db } = database();
    const w = await orgPeopleWorld(db, `s3pmatrix${field}${chain}${employType}`);
    const org = await w.org('矩阵部门');
    const post = await w.job('posts', '职务');
    const parent = await w.job('positions', '上级职位', { orgId: org.id, postId: post.id });
    const position = await w.job('positions', '员工职位', { orgId: org.id, postId: post.id });
    const manager = await w.hire('经理', { departmentId: org.id, positionId: parent.id });
    const subordinate = await w.hire('下属', { departmentId: org.id });
    let customId = '';
    if (field === 'custom') {
      const created = await w.request('POST', '/custom-fields', {
        ifMatch: 0,
        body: { name: '不继承文本', valueType: 'text', objectType: 'employment' },
      });
      expect(created.status, await created.clone().text()).toBe(201);
      const definition = (await created.json()) as { id: string; revision: number };
      customId = definition.id;
      const off = await w.request('PUT', `/custom-fields/${customId}/inheritance`, {
        ifMatch: definition.revision,
        body: { inherit: false },
      });
      expect(off.status, await off.clone().text()).toBe(200);
    }
    const hireValue = field === 'custom' ? '前驱文本' : field === 'addedSubordinateIds' ? [subordinate.id] : true;
    const employee = await w.employee('员工');
    const hired = await w.business(
      employee.id,
      {
        kind: 'hire',
        mode: 'direct',
        effectiveDate: '2026-10-01',
        fields: {
          employType,
          departmentId: org.id,
          positionId: position.id,
          directManagerId: null,
          place: '原地点',
          ...(field === 'custom' ? {} : { [field]: hireValue }),
        },
        ...(field === 'custom' ? { customFields: { [customId]: hireValue } } : {}),
      },
      employee.revision,
    );
    const person = { id: employee.id, revision: hired.employeeRevision, recordId: hired.id };
    const read = (record: { fields: Record<string, unknown>; customFields?: Record<string, unknown> }) =>
      field === 'custom' ? (record.customFields?.[customId] ?? null) : record.fields[field];
    expect(read(await w.record(person.recordId, '2026-10-01'))).toEqual(hireValue);
    const transfer = await w.business(
      person.id,
      { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { place: '调动地点' } },
      person.revision,
    );
    if (chain === 'generic') {
      await w.business(
        person.id,
        { kind: 'org_adjustment', mode: 'direct', effectiveDate: '2026-10-09', fields: { remarks: '通用组织调整' } },
        (await w.getEmployee(person.id)).revision,
      );
    }
    if (chain === 'F-006' || chain === 'F-006→F-007') {
      const changed = await w.call('PATCH', `job/positions/${position.id}`, {
        ifMatch: position.revision,
        body: {
          parents: { admin: { parentId: parent.id } },
          effectiveDate: '2026-10-09',
          adjustEmployeeDirectManager: true,
        },
      });
      expect(changed.status, await changed.clone().text()).toBe(200);
    }
    if (chain === 'F-006→F-007' || chain === 'F-007') {
      const renamed = await w.patchOrg(org, { name: '矩阵改名', effectiveDate: '2026-10-09', addEmployment: true });
      expect(renamed.status, await renamed.clone().text()).toBe(200);
    }
    const adjustments = (await w.records(person.id, '2026-10-09')).filter((r) => r.kind === 'org_adjustment');
    expect(adjustments).toHaveLength(chain === 'F-006→F-007' ? 2 : 1);
    // 调动记录按矩阵不继承这些字段，创建时的组织调整据此为空（纯 F-007 复制调动记录，同样为空）。
    for (const record of adjustments) expect(read(record)).toEqual(null);
    const expected = chain === 'F-007' ? hireValue : null;
    const result = await runEmploymentActivations(
      db,
      cmd(),
      { tenantId: w.tenant.id },
      { clock: () => new Date('2026-10-10T01:00:00Z') },
    );
    expect(result.runs[0]).toMatchObject({ failed: [], errors: [] });
    for (const record of adjustments) {
      const rebuilt = await w.record(record.id, '2026-10-09');
      // 表单类策略行（none）创建时没继承，重建后仍为空，不从前驱补回；纯 F-007 的策略行是 copy，跟随最终前驱（入职记录）。
      expect.soft(read(rebuilt), `组织调整 ${record.id} 的 ${field}`).toEqual(expected);
      expect.soft(rebuilt.fields.place).toBe('原地点');
      // 系统派生的雇佣关系不被清成空。
      expect.soft(rebuilt.fields.employType, `组织调整 ${record.id} 的 employType`).toBe(employType);
    }
    // 重建确实发生：组织调整在最终时间轴上排在迟到落地的调动之前，它们的工作地回到入职记录的值。
    const timeline = await w.records(person.id, '2026-10-10');
    expect(timeline.map(({ kind }) => kind)).toEqual(['hire', ...adjustments.map(() => 'org_adjustment'), 'transfer']);
    expect(timeline.find(({ kind }) => kind === 'transfer')!.fields.employType).toBe(employType);
    expect((await w.records(person.id, '2026-10-10')).find((r) => r.isCurrent)).toMatchObject({ id: transfer.id });
    expect(manager.id).toBeDefined();
  },
);

// 设计 §7.2 R7-P2-02：“审批组织调整”入口。组织调整申请单生效（执行器）产生的组织调整记录，在 L 迟到落地后重建，
// 雇佣关系按最终前驱保持，并传给后接的 F-007 记录（单条 / 后接 F-007 × 3 种雇佣关系）。
const APPLICATION_ORDER = ['单条', '后接 F-007'] as const;
const applicationCases = (['internal', 'intern', 'external'] as EmployType[]).flatMap((employType) =>
  APPLICATION_ORDER.map((shape) => ({ employType, shape })),
);

it.each(applicationCases)('AC-ORG-42 组织调整申请单生效入口 / $employType / $shape', async ({ employType, shape }) => {
  const { db } = database();
  const w = await execWorld(db, `s3papplication${employType}${shape === '单条' ? 'one' : 'two'}`);
  const department = await w.org('调整部门', w.a);
  const created = await w.employee('申请入口员工');
  await w.hire(created.id, { departmentId: department, employType, place: '原地点' });
  const employee = created.id;
  const recordsOf = async (asOf: string) =>
    (
      await w.json<{ items: { id: string; kind: string; fields: Record<string, unknown> }[] }>(
        await w.request(w.hr.id, 'GET', `/api/tenant/employment/employees/${employee}/records?asOf=${asOf}`),
      )
    ).items;
  // L：计划日 2026-10-20 的直接调动；组织调整申请单在 E（2026-11-01）生效，L 在 2026-11-02 才由定时任务落地。
  const revision = await w.json<{ revision: number }>(
    await w.request(w.hr.id, 'GET', `/api/tenant/employment/employees/${employee}`),
  );
  const late = await w.json<{ id: string }>(
    await w.request(w.hr.id, 'POST', `/api/tenant/employment/employees/${employee}/businesses`, {
      ifMatch: revision.revision,
      body: { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-20', fields: { place: '调动地点' } },
    }),
    201,
  );
  const adjustment = await w.approved([w.a], [rename(department, { name: '执行后名称', addEmployment: true })]);
  expect((await w.run()).completed).toEqual([adjustment.id]);
  if (shape === '后接 F-007') {
    const renamed = await w.patchOrg(department, {
      name: '再次改名',
      effectiveDate: '2026-11-05',
      addEmployment: true,
    });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
  }
  const adjustments = (await recordsOf('2026-11-06')).filter(({ kind }) => kind === 'org_adjustment');
  expect(adjustments).toHaveLength(shape === '单条' ? 1 : 2);
  // 迟到之前：第一条组织调整复制的是调动记录 L 的工作地，雇佣关系是入职时的值。
  expect(adjustments[0]!.fields).toMatchObject({ place: '调动地点', employType });

  const result = await runEmploymentActivations(
    db,
    cmd(),
    { tenantId: w.tenant.id },
    { clock: () => new Date('2026-11-02T01:00:00Z') },
  );
  expect(result.runs[0]).toMatchObject({ failed: [], errors: [] });
  const after = await recordsOf('2026-11-06');
  // 重建确实发生：L 落到 2026-11-02、排在申请单生效的组织调整（2026-11-01）之后，该组织调整的工作地回到入职记录的值；
  // 后接的 F-007 记录（2026-11-05）排在 L 之后，复制 L 的工作地，雇佣关系同样按最终前驱传下来。
  expect(after.map(({ kind }) => kind)).toEqual(
    shape === '单条'
      ? ['hire', 'org_adjustment', 'transfer']
      : ['hire', 'org_adjustment', 'transfer', 'org_adjustment'],
  );
  expect(after[2]).toMatchObject({ id: late.id, fields: { place: '调动地点', employType } });
  expect(after[1]).toMatchObject({ id: adjustments[0]!.id, fields: { place: '原地点', employType } });
  if (shape === '后接 F-007') expect(after[3]!.fields).toMatchObject({ place: '调动地点', employType });
});
