import { createUser, grantMembership } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { employmentSession } from './AC-EMP-support.js';
import { controlledApi } from './AC-LNK-support.js';
import { landingState, rename } from './AC-ORG-38-support.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const EMP = MODULE_OBJECTS.employmentRecord.code;
const asOf = '2026-10-07';

type Origin = { kind: string; at: string | null; sourceBusinessId: string | null; reason: string | null };
type Origins = { fields: { fieldCode: string; value: unknown; origin: Origin | null }[] };
type Page = { items: { id: string; effectiveDate: string; stopDate: string; isCurrent: boolean }[]; total: number };

async function world(withD: boolean, withRename = false) {
  const db = database().db;
  const session = await employmentSession(db, 'f640-r7');
  const dept = await session.org('合成部门', { code: 'F640_R7_DEPT', establishedOn: '2026-01-01' });
  const employee = await session.employee('合成员工', 'F640_R7_EMP');
  const hire = await session.business(
    employee.id,
    {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: '2026-10-01',
      fields: { departmentId: dept.id, place: '同一工作地' },
    },
    employee.revision,
  );
  let hidden: string | undefined;
  if (withD) {
    const other = await createUser(db, { email: `r7-${uniqueSuffix()}@example.com`, displayName: '另一位 HR' }, cmd());
    await grantMembership(db, { tenantId: session.tenant.id, userId: other.id, expectedRevision: 0 }, cmd());
    const write = controlledApi(db, session.tenant.id, other.id, {}, '2026-10-02T01:00:00Z');
    const response = await write('POST', `/api/tenant/employment/employees/${employee.id}/businesses`, {
      ifMatch: (await session.getEmployee(employee.id)).revision,
      body: {
        kind: 'transfer',
        mode: 'direct',
        effectiveDate: '2026-10-05',
        fields: { departmentId: dept.id, place: '同一工作地' },
      },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    hidden = ((await response.json()) as { id: string }).id;
  }
  if (withRename) await rename({ db, session }, dept, '2026-10-07');
  session.setNow('2026-10-11T01:00:00Z');
  const late = await session.business(
    employee.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-10',
      fields: { departmentId: dept.id, place: '同一工作地' },
    },
    (await session.getEmployee(employee.id)).revision,
  );
  const adjustment = withRename
    ? (await session.records(employee.id, '2026-10-11')).find(({ kind }) => kind === 'org_adjustment')?.id
    : undefined;
  const reader = controlledApi(
    db,
    session.tenant.id,
    session.user.id,
    {
      scopes: {
        [EMP]: {
          ...EMPTY_SCOPE,
          hasDataPermission: true,
          terms: [{ dimension: 'using_user', orgIds: [], personIds: [], creatorId: session.user.id }],
        },
      },
    },
    '2026-10-11T01:00:00Z',
  );
  const read = (path: string) => reader('GET', `/api/tenant/employment${path}`);
  if (hidden) {
    expect((await read(`/businesses/${hidden}`)).status).toBe(404);
    expect((await read(`/records/${hidden}`)).status).toBe(404);
  }
  const known = {
    [employee.id]: '<员工>',
    [hire.id]: '<H>',
    [late.id]: '<L>',
    [dept.id]: '<部门>',
    ...(adjustment ? { [adjustment]: '<O>' } : {}),
    ...(hidden ? { [hidden]: '<D>' } : {}),
  };
  const mapIds = (body: string) => Object.entries(known).reduce((text, [id, role]) => text.replaceAll(id, role), body);
  return { db, session, employee, hire, hidden, adjustment, late, read, mapIds };
}

const place = (text: string) =>
  (JSON.parse(text) as Origins).fields.find(({ fieldCode }) => fieldCode === 'preset:place')!;

async function responseText(response: Response) {
  const text = await response.text();
  expect(response.status, text).toBe(200);
  return text;
}

describe('AC-TRF-68 F-640 第 7 轮：隐藏任职记录的读口对照', () => {
  it('组织更名 O 的复制来源对受限读者一致，授权读者和台账保留真实前驱', async () => {
    const bare = await world(false, true);
    const withD = await world(true, true);
    const bodies = [];
    for (const w of [bare, withD]) {
      expect(w.adjustment).toBeDefined();
      const path = `/businesses/${w.adjustment}/field-origins`;
      const text = await responseText(await w.read(path));
      expect(place(text).value).toBe('同一工作地');
      bodies.push(w.mapIds(text));
      const trueSource = w.hidden ?? w.hire.id;
      const authorized = place(await responseText(await w.session.request('GET', path)));
      expect(authorized.origin).toMatchObject({
        kind: 'copy',
        at: expect.any(String),
        reason: null,
        sourceBusinessId: trueSource,
      });
      const state = await landingState(w.db, w.session.tenant.id, w.employee.id);
      expect(state.origins.filter(({ id, field }) => id === w.adjustment && field === 'preset:place')).toEqual([
        { id: w.adjustment, field: 'preset:place', kind: 'copy', source: trueSource, value: '同一工作地' },
      ]);
    }
    expect(bodies[1], 'O 的来源 HTTP 正文不应因 D 改变').toBe(bodies[0]);
  }, 360_000);

  it('全租户任职列表正文的截止日期与当前状态只取决于可见时间轴', async () => {
    const bare = await world(false);
    const withD = await world(true);
    const query = `/records?asOf=${asOf}`;
    const a = await responseText(await bare.read(query));
    const b = await responseText(await withD.read(query));
    expect(JSON.parse(a)).toMatchObject({
      total: 2,
      items: [
        { id: bare.late.id, effectiveDate: '2026-10-10', stopDate: '9999-12-31', isCurrent: false },
        { id: bare.hire.id, effectiveDate: '2026-10-01', stopDate: '2026-10-09', isCurrent: true },
      ],
    });
    expect(withD.mapIds(b), 'H 的截止日和当前状态不能因隐藏的 D 改变').toBe(bare.mapIds(a));
    const full = JSON.parse(await responseText(await withD.session.request('GET', query))) as Page;
    expect(full.total).toBe(3);
    expect(full.items.find(({ id }) => id === withD.hire.id)).toMatchObject({
      stopDate: '2026-10-04',
      isCurrent: false,
    });
    expect(full.items.find(({ id }) => id === withD.hidden)).toMatchObject({ isCurrent: true });
  }, 360_000);

  it('current=true / false 与 asOf 在筛选前使用可见区间，total 与分页一致', async () => {
    const bare = await world(false);
    const withD = await world(true);
    for (const [date, current, key] of [
      [asOf, true, 'hire'],
      [asOf, false, 'late'],
      ['2026-10-10', true, 'late'],
      ['2026-10-10', false, 'hire'],
    ] as const) {
      const query = `/records?asOf=${date}&current=${current}&pageSize=1`;
      const a = await responseText(await bare.read(query));
      const b = await responseText(await withD.read(query));
      expect(JSON.parse(a)).toMatchObject({ total: 1, items: [{ id: bare[key].id, isCurrent: current }] });
      expect(withD.mapIds(b), `asOf=${date}&current=${current}`).toBe(bare.mapIds(a));
    }
    const full = JSON.parse(
      await responseText(await withD.session.request('GET', `/records?asOf=${asOf}&current=true`)),
    ) as Page;
    expect(full.items.map(({ id }) => id)).toEqual([withD.hidden]);
  }, 360_000);
});
