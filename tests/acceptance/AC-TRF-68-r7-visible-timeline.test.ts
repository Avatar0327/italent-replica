import { grantMembership, sql, withTenant } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { employmentSession } from './AC-EMP-support.js';
import { controlledApi } from './AC-LNK-support.js';
import { landingState, rename } from './AC-ORG-38-support.js';
import { cmd, seedTenantWithMember } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const EMP = MODULE_OBJECTS.employmentRecord.code;
const asOf = '2026-10-07';

type Origin = { kind: string; at: string | null; sourceBusinessId: string | null; reason: string | null };
type Origins = { fields: { fieldCode: string; value: unknown; origin: Origin | null }[] };
type Page = { items: { id: string; effectiveDate: string; stopDate: string; isCurrent: boolean }[]; total: number };

type Placement = 'between' | 'later-write' | 'future-first' | 'visible-first';

async function world(withD: boolean, withRename = false, placement: Placement = 'between') {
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
  async function addSuccessor() {
    const actor =
      placement === 'visible-first' ? session.user : (await seedTenantWithMember(db, 'f640-r8-writer')).user;
    if (actor.id !== session.user.id)
      await grantMembership(db, { tenantId: session.tenant.id, userId: actor.id, expectedRevision: 0 }, cmd());
    const clock = placement === 'later-write' ? '2026-10-12T01:00:00Z' : '2026-10-02T01:00:00Z';
    const write = controlledApi(db, session.tenant.id, actor.id, {}, clock);
    const response = await write('POST', `/api/tenant/employment/employees/${employee.id}/businesses`, {
      ifMatch: (await session.getEmployee(employee.id)).revision,
      body: {
        kind: 'transfer',
        mode: 'direct',
        effectiveDate: placement === 'between' ? '2026-10-05' : '2026-10-15',
        fields: { departmentId: dept.id, place: '同一工作地' },
      },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }
  let hidden = withD && placement !== 'later-write' ? await addSuccessor() : undefined;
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
  if (withD && placement === 'later-write') hidden = await addSuccessor();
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
  if (hidden && placement !== 'visible-first') {
    expect((await read(`/businesses/${hidden}`)).status).toBe(404);
    expect((await read(`/records/${hidden}`)).status).toBe(404);
  }
  const known = {
    [employee.id]: '<员工>',
    [hire.id]: '<H>',
    [late.id]: '<L>',
    [dept.id]: '<部门>',
    [session.tenant.id]: '<租户>',
    [hire.record!.staffId]: '<任职周期>',
    ...(adjustment ? { [adjustment]: '<O>' } : {}),
    ...(hidden ? { [hidden]: '<D>' } : {}),
  };
  const mapIds = (body: string) => Object.entries(known).reduce((text, [id, role]) => text.replaceAll(id, role), body);
  return { db, session, employee, hire, hidden, adjustment, late, read, reader, mapIds };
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

type World = Awaited<ReturnType<typeof world>>;
type TimelineMetadata = { stopDate: string; isCurrent: boolean; isLatest: boolean; isInserted: boolean };

async function pairedWorlds(placement: Placement = 'between') {
  const bare = await world(false, false, placement);
  const withD = await world(true, false, placement);
  // 员工聚合 revision 是独立的写并发游标。本轮只比较区间披露，夹具先对齐该公开输入，正文只映射已知标识。
  const { revision } = await withD.session.getEmployee(withD.employee.id);
  await withTenant(bare.db, bare.session.tenant.id, (tx) =>
    tx.execute(sql`UPDATE employment_employees SET revision=${revision}
      WHERE tenant_id=${bare.session.tenant.id} AND id=${bare.employee.id}`),
  );
  return { bare, withD };
}

describe('AC-TRF-68 F-640 第 8 轮：同一可见时间轴服务任职读口与回执', () => {
  let pair: Awaited<ReturnType<typeof pairedWorlds>>;
  beforeAll(async () => {
    pair = await pairedWorlds();
  });

  it.each([
    ['全租户任职列表', (_w: World): string => '/records'],
    ['单员工任职列表', (w: World): string => `/employees/${w.employee.id}/records`],
    ['任职记录详情', (w: World): string => `/records/${w.hire.id}`],
    ['任职业务嵌套记录', (w: World): string => `/businesses/${w.hire.id}`],
  ] as const)('%s 的响应保持字节一致', async (_name, path) => {
    const { bare, withD } = pair;
    const a = await responseText(await bare.read(`${path(bare)}?asOf=${asOf}`));
    const b = await responseText(await withD.read(`${path(withD)}?asOf=${asOf}`));
    expect(withD.mapIds(b)).toBe(bare.mapIds(a));
    const payload = JSON.parse(b) as Page & TimelineMetadata & { record?: TimelineMetadata };
    const hire = payload.items?.find(({ id }) => id === withD.hire.id) ?? payload.record ?? payload;
    expect(hire).toMatchObject({ stopDate: '2026-10-09', isCurrent: true });
  });

  it('同值编辑的首次回执和同键回执保持字节一致', async () => {
    const { bare, withD } = pair;
    const edit = async (w: World, key: string) =>
      responseText(
        await w.reader('PATCH', `/api/tenant/employment/records/${w.hire.id}`, {
          ifMatch: w.hire.revision,
          key,
          body: { fields: { place: '同一工作地' } },
        }),
      );
    const keys = [uniqueSuffix(), uniqueSuffix()] as const;
    for (const attempt of ['首次', '重放']) {
      const a = await edit(bare, keys[0]);
      const b = await edit(withD, keys[1]);
      expect(withD.mapIds(b), attempt).toBe(bare.mapIds(a));
      expect(JSON.parse(b)).toMatchObject({ record: { stopDate: '2026-10-09', isCurrent: false } });
    }
  });

  it('全范围读者在 10-07 仍读取真实区间', async () => {
    const { bare, withD } = pair;
    expect(await bare.session.record(bare.hire.id, asOf)).toMatchObject({ stopDate: '2026-10-09', isCurrent: true });
    expect(await withD.session.record(withD.hire.id, asOf)).toMatchObject({ stopDate: '2026-10-04', isCurrent: false });
    expect(await withD.session.record(withD.hidden!, asOf)).toMatchObject({ isCurrent: true });
  });

  it.each([
    ['later-write', 'isLatest', true, false],
    ['future-first', 'isInserted', false, true],
  ] as const)('隐藏后继 %s 不改变受限读者的 %s', async (placement, field, shown, truth) => {
    const { bare, withD } = await pairedWorlds(placement);
    const readLate = async (w: World) => responseText(await w.read(`/records/${w.late.id}`));
    const a = await readLate(bare);
    const b = await readLate(withD);
    expect((JSON.parse(b) as TimelineMetadata)[field]).toBe(shown);
    expect(withD.mapIds(b)).toBe(bare.mapIds(a));
    expect((await bare.session.record(bare.late.id))[field]).toBe(shown);
    expect((await withD.session.record(withD.late.id))[field]).toBe(truth);
  });

  it('可见后继先写入时，受限读者仍能看到插入标记', async () => {
    const w = await world(true, false, 'visible-first');
    const text = await responseText(await w.read(`/records/${w.late.id}`));
    expect(JSON.parse(text)).toMatchObject({ stopDate: '2026-10-14', isLatest: false, isInserted: true });
  });
});
