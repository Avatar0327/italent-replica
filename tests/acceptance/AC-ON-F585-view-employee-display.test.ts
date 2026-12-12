import { randomUUID } from 'node:crypto';
import { eq, permissionGrants as grants, permissionIdentityScopes } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { replaceObjectRows } from '../../apps/api/src/modules/permission/profiles.js';
import { setScopePolicy } from '../../apps/api/src/modules/permission/scope-policy-service.js';
import { loadObjectPermissions } from '../../apps/api/src/modules/permission/subject.js';
import { installSpecialist, specialistClient } from './support/integration-plans-identity.js';
import { EMPLOYMENT, PLAN, world, type World } from './support/integration-plans-world.js';

const database = useTestDb();
const views = ['initiated', 'due-soon', 'overdue', 'tasks', 'not-started'] as const;
type View = (typeof views)[number];
type Field = 'name' | 'code';
type Row = { cycleId: string; employeeName?: string; employeeCode?: string };
type Page = { items: Row[]; total: number };
const keys = { name: 'employeeName', code: 'employeeCode' } as const;

async function hire(w: World, name: string, orgId: string, date?: string) {
  const employee = await w.hire(name, orgId, date);
  const { code } = await w.s.getEmployee(employee.employeeId);
  return { ...employee, employeeName: name, employeeCode: code };
}

describe('AC-ON-F585 / AC-ON-BE16-02 融入五视图的员工展示字段', () => {
  let w: World;
  let read: Awaited<ReturnType<typeof specialistClient>>;
  let profileId: string;
  let planId: string;
  let started: Awaited<ReturnType<typeof hire>>;
  let candidate: Awaited<ReturnType<typeof hire>>;
  let outside: Awaited<ReturnType<typeof hire>>[];

  beforeAll(async () => {
    w = await world(database, 'ZZ_F585');
    const profile = await installSpecialist(w);
    profileId = profile.id;
    read = await specialistClient(w, profile);
    started = await hire(w, 'ZZ_F585_已发起', w.orgA);
    candidate = await hire(w, 'ZZ_F585_未发起', w.orgA);
    planId = (await w.start(started.cycleId, w.orgA)).id;

    // 部门乙的方案只有一个任务，分别准备当日截止、已逾期、未发起的记录，使五视图都有范围外对照。
    const due = await hire(w, 'ZZ_F585_范围外临期', w.orgB, '2026-11-17');
    const overdue = await hire(w, 'ZZ_F585_范围外逾期', w.orgB, '2026-11-16');
    const notStarted = await hire(w, 'ZZ_F585_范围外未发起', w.orgB);
    outside = [due, overdue, notStarted];
    await w.start(due.cycleId, w.orgB);
    await w.start(overdue.cycleId, w.orgB);

    const updatedName = 'ZZ_F585_档案更名';
    const path = `/api/tenant/personnel/employees/${started.employeeId}`;
    const { revision } = await w.json<{ revision: number }>(await w.api.request('GET', path, w.as));
    const changed = await w.api.request('PATCH', path, {
      ...w.as,
      ifMatch: revision,
      body: { name: updatedName },
    });
    await w.json(changed);
    started.employeeName = updatedName;
  });

  async function grantFields(...visible: Field[]) {
    await w.run(async (tx) => {
      const [current] = await loadObjectPermissions(tx, [profileId], MODULE_OBJECTS.employee.code);
      if (!current) throw new Error('人事专员缺少员工对象授权');
      await replaceObjectRows(tx, w.tenantId, profileId, {
        ...current,
        fields: current.fields.map((field) => {
          const code = field.fieldCode;
          if (code !== 'name' && code !== 'code') return field;
          return { fieldCode: code, view: visible.includes(code), edit: false };
        }),
      });
    });
  }

  async function scopedPage(view: View) {
    const body = await w.json<Page>(await read(`/views/${view}`));
    const employee = view === 'not-started' ? candidate : started;
    const expectedCount = view === 'tasks' ? 3 : 1;
    expect(body.total, view).toBe(expectedCount);
    expect(
      body.items.map(({ cycleId }) => cycleId),
      view,
    ).toEqual(Array(expectedCount).fill(employee.cycleId));
    const serialized = JSON.stringify(body);
    for (const hidden of outside) {
      expect(serialized, view).not.toContain(hidden.cycleId);
      expect(serialized, view).not.toContain(hidden.employeeName);
      expect(serialized, view).not.toContain(hidden.employeeCode);
    }
    return { rows: body.items, employee };
  }

  it.each(views)('AC-ON-F585 %s：真实字段查看权返回当前档案姓名和员工工号，且范围外行不可见', async (view) => {
    await grantFields('name', 'code');
    const unscoped = await w.json<Page>(await w.get(`/views/${view}`));
    const outsideIds = new Set(outside.map(({ cycleId }) => cycleId));
    expect(
      unscoped.items.some(({ cycleId }) => outsideIds.has(cycleId)),
      view,
    ).toBe(true);

    const { rows, employee } = await scopedPage(view);
    for (const row of rows) {
      expect(row).toMatchObject({ employeeName: employee.employeeName, employeeCode: employee.employeeCode });
    }
  });

  it('AC-ON-F585 撤销两项字段查看权后，五视图仍可读，两个键均缺席', async () => {
    await grantFields();
    for (const view of views) {
      const { rows } = await scopedPage(view);
      for (const row of rows) {
        expect(row, view).not.toHaveProperty('employeeName');
        expect(row, view).not.toHaveProperty('employeeCode');
      }
    }
  });

  it.each(['name', 'code'] as const)('AC-ON-F585 只授 %s 字段权时，五视图分别裁剪姓名和工号', async (granted) => {
    await grantFields(granted);
    const shown = keys[granted];
    const hidden = keys[granted === 'name' ? 'code' : 'name'];
    const detail = await w.json(await read(`/plans/${planId}`));
    expect(detail).toHaveProperty(shown, started[shown]);
    expect(detail).not.toHaveProperty(hidden);
    for (const view of views) {
      const { rows, employee } = await scopedPage(view);
      for (const row of rows) {
        expect(row, view).toHaveProperty(shown, employee[shown]);
        expect(row, view).not.toHaveProperty(hidden);
      }
    }
  });

  it('AC-ON-BE16-02 F-087-20 范围内 HR 撤销写权后，五视图和详情的计划、任务均无动作', async ({ onTestFinished }) => {
    await grantFields('name', 'code');
    const detail = () => read(`/plans/${planId}`).then(w.json);
    const before = await detail();
    expect(before).toMatchObject({ employeeName: started.employeeName, employeeCode: started.employeeCode });
    expect(before.availableActions).toContain('terminate');
    expect(before.tasks).toContainEqual(expect.objectContaining({ availableActions: ['remind'] }));
    await w.run(async (tx) => {
      const [plan] = await loadObjectPermissions(tx, [profileId], PLAN);
      onTestFinished(() => w.run((db) => replaceObjectRows(db, w.tenantId, profileId, plan!)));
      await replaceObjectRows(tx, w.tenantId, profileId, {
        ...plan!,
        dataOperations: { create: false, update: false, delete: false },
      });
    });
    for (const view of views) {
      for (const row of (await scopedPage(view)).rows) expect(row).toHaveProperty('availableActions', []);
    }
    const after = await detail();
    for (const item of [after, ...after.tasks]) expect(item).toHaveProperty('availableActions', []);
  });

  it('AC-ON-BE16-02 使用用户只命中专员创建的当前任职，不按档案或入职创建人判断', async () => {
    const other = await w.start(candidate.cycleId, w.orgA);
    const [hr] = await w.run((tx) => tx.select().from(grants).where(eq(grants.profileId, profileId)));
    const path = `/api/tenant/employment/employees/${started.employeeId}/businesses`;
    const ifMatch = (await w.s.getEmployee(started.employeeId)).revision;
    const body = { kind: 'transfer', mode: 'direct', effectiveDate: '2026-11-20', fields: { departmentId: w.orgA } };
    expect((await w.api.request('POST', path, { ...w.as, user: hr!.userId, ifMatch, body })).status).toBe(201);
    const objectCode = EMPLOYMENT;
    const key = { appCode: 'TenantBase', objectCode, targetKind: 'entity', targetCode: objectCode } as const;
    await w.run((tx) => setScopePolicy(tx, w.ctx(), key, { rules: [{ dimension: 'using_user' }] }, 0));
    expect.soft((await w.json(await read('/views'))).counts.initiated).toBe(1);
    expect.soft(await w.json(await read('/views/initiated'))).toMatchObject({ total: 1, items: [{ id: planId }] });
    expect.soft((await read(`/plans/${planId}`)).status).toBe(200);
    expect((await read(`/plans/${other.id}`)).status).toBe(404);
  });
});

it('AC-ON-BE16-02 F-087-20 范围外 HR 即使任职和融入看全部，员工范围仍先于五视图计数、分页和详情', async () => {
  const w = await world(database, 'ZZ_F087_20');
  const profile = await installSpecialist(w);
  const read = await specialistClient(w, profile);
  await w.run((tx) =>
    tx.insert(permissionIdentityScopes).values(
      [EMPLOYMENT, PLAN].map((targetCode) => ({
        tenantId: w.tenantId,
        profileId: profile.id,
        appCode: 'TenantBase',
        targetKind: 'entity' as const,
        targetCode,
        seeAll: true,
      })),
    ),
  );
  const other = await w.start((await w.hire('ZZ_外部甲', w.orgB, '2026-11-17')).cycleId, w.orgB);
  await w.start((await w.hire('ZZ_外部丙', w.orgB, '2026-11-16')).cycleId, w.orgB);
  await w.staff('ZZ_外部乙', w.orgB);
  const expected = { initiated: 0, 'due-soon': 0, overdue: 0, tasks: 0, 'not-started': 0 };
  expect.soft(await w.json(await read('/views'))).toEqual({ counts: expected });
  for (const view of views) expect.soft(await w.json(await read(`/views/${view}`))).toEqual({ total: 0, items: [] });
  const hidden = await read(`/plans/${other.id}`);
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual(await (await read(`/plans/${randomUUID()}`)).json());
});
