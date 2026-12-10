/**
 * AC-TRF-68（F-640 第 6 轮 P2-1，DEC-746 / DEC-1143② / DEC-1189）：字段来源接口对受限读者的来源元数据（sourceBusinessId、
 * kind、reason）不随“链上有没有读者看不见的 D”而变。两个会让它变的情形各一组有 D / 无 D 对照：
 * ① 延迟继承：H、D 工作地相同，L 落地时的真实来源是 D（读者看不见，公开 ID 置空）还是 H（可见，公开 ID 指向 H）；
 * ② 同值确认：已物化的直办调动 D 占住时间轴位置，触发重继承，L 工作地的来源从 hr-record / same-value-confirmation 变成 inherit。
 * 比较口径：整个 HTTP 返回逐字比较，只把两个世界里已知的对应夹具 ID 映射成同一角色名，不用整体 UUID 通配
 * （通配会把“一边是某个 ID、另一边是别的 ID”也抹平）。有权者（看全部）仍读到真实来源与台账（设计 §11.13）。
 */
import { createUser, grantMembership } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { EMPTY_SCOPE } from '../../apps/api/src/modules/permission/scope-types.js';
import { createTransfer, deferralWorld, ledger } from './AC-EMP-27-deferral-support.js';
import { controlledApi } from './AC-LNK-support.js';
import { landingState } from './AC-ORG-38-support.js';
import { businessRevision, lateScene, MULTI_FORM } from './AC-TRF-67-support.js';
import { orgScope, revocable } from './support/revocable-rights.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const db = () => database().db;
const EMP = MODULE_OBJECTS.employmentRecord.code;
const EMPLOYMENT = '/api/tenant/employment';

type Row = { fieldCode: string; value: unknown; origin: Record<string, unknown> | null };
type OriginsBody = { fields: Row[] };

/** 只把已知的对应夹具 ID 映射成角色名；映射表之外的 UUID 原样保留，两个世界里不一致就会被比出来。 */
const mapKnown = (body: string, known: Record<string, string>) =>
  Object.entries(known).reduce((text, [id, role]) => text.replaceAll(id, `<${role}>`), body);

async function readOrigins(response: Response) {
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as OriginsBody };
}

const placeRow = (body: OriginsBody) => body.fields.find(({ fieldCode }) => fieldCode === 'preset:place')!;

/** 范围只含“使用用户”：只看得到该用户自己创建的记录与员工（无任何组织维度）。 */
const creatorScope = (creatorId: string) => ({
  ...EMPTY_SCOPE,
  hasDataPermission: true,
  terms: [{ dimension: 'using_user' as const, orgIds: [], personIds: [], creatorId }],
});

describe('AC-TRF-68 第 6 轮 P2-1 ① 延迟继承：来源业务 ID 不随隐藏的 D 变化', () => {
  /** H 与 D 的工作地相同；D 由另一位 HR 先于 L 办理（L 落地时它是 L 的真实前驱）；读者是 H、L 的创建人。 */
  async function world(label: string, withD: boolean) {
    const w = await deferralWorld(db(), `f640-r6-1-${label}-${uniqueSuffix()}`, 'both');
    let d: string | undefined;
    if (withD) {
      const other = await createUser(
        w.db,
        { email: `other-hr-${uniqueSuffix()}@example.com`, displayName: 'HR' },
        cmd(),
      );
      await grantMembership(w.db, { tenantId: w.session.tenant.id, userId: other.id, expectedRevision: 0 }, cmd());
      const api = controlledApi(w.db, w.session.tenant.id, other.id, {}, '2026-10-01T02:00:00Z');
      const created = await api('POST', `${EMPLOYMENT}/employees/${w.employee.id}/businesses`, {
        ifMatch: (await w.session.getEmployee(w.employee.id)).revision,
        body: {
          kind: 'transfer',
          mode: 'direct',
          effectiveDate: '2026-10-03',
          fields: { departmentId: w.from.id },
          formId: w.formId,
        },
      });
      expect(created.status, await created.clone().text()).toBe(201);
      d = ((await created.json()) as { id: string }).id;
    }
    w.session.setNow('2026-10-01T03:00:00Z');
    const l = await createTransfer(w, 'direct', '2026-10-05', { departmentId: w.from.id });
    // 直办的未来调动在办理时就已物化并写 resolved 行（S6）；读取时点晚于生效日即视为已落地，不必再跑定时任务
    const reader = controlledApi(
      w.db,
      w.session.tenant.id,
      w.session.user.id,
      { scopes: { [EMP]: creatorScope(w.session.user.id) } },
      '2026-11-02T01:00:00Z',
    );
    const read = async (path: string) => readOrigins(await reader('GET', `${EMPLOYMENT}${path}`));
    const known = {
      [w.hire.id]: 'H',
      [l.id]: 'L',
      [w.employee.id]: 'E',
      [w.employee.code]: 'employeeNo',
      [w.from.id]: 'from',
      [w.to.id]: 'to',
      [w.position.id]: 'position',
      [w.post.id]: 'post',
      [w.sibling.id]: 'sibling',
      [w.target.id]: 'target',
      ...(d ? { [d]: 'D' } : {}),
    };
    return { w, l, d, read, known };
  }

  it('受限读者：有 D / 无 D 的来源接口整个 HTTP 返回逐字相同，来源业务 ID 不指向 H 也不指向 D', async () => {
    const bare = await world('bare', false);
    const withD = await world('d', true);
    const a = await bare.read(`/businesses/${bare.l.id}/field-origins`);
    const b = await withD.read(`/businesses/${withD.l.id}/field-origins`);
    expect(a.status).toBe(200);
    expect(b.status).toBe(a.status);
    // 前提：台账里 L 的工作地来源是落地解析出来的 resolved，来源单是 H（受限读者的投影不改台账）
    expect(
      (await ledger(bare.w, bare.l.id)).find((row) => row.field === 'preset:place' && row.kind === 'resolved'),
    ).toMatchObject({
      source: bare.w.hire.id,
    });
    expect(mapKnown(b.text, withD.known)).toBe(mapKnown(a.text, bare.known));
    // 原始 ID 的来源关系：受限读者的公开来源业务 ID 恒为 null（H 可读、D 不可读，但它随前驱变化，一律不给）
    for (const body of [a.body, b.body])
      expect(body.fields.flatMap(({ origin }) => (origin ? [origin.sourceBusinessId] : [])).filter(Boolean)).toEqual(
        [],
      );
  }, 360_000);

  it('有权者（看全部）：来源业务 ID 仍是真实前驱，D 在链上时指向 D、没有时指向 H；台账原样', async () => {
    const bare = await world('auth-bare', false);
    const withD = await world('auth-d', true);
    for (const [x, source] of [
      [bare, bare.w.hire.id],
      [withD, withD.d],
    ] as const) {
      x.w.session.setNow('2026-11-02T01:00:00Z');
      const response = await x.w.session.request('GET', `/businesses/${x.l.id}/field-origins`);
      expect(response.status).toBe(200);
      expect(placeRow((await response.json()) as OriginsBody)).toMatchObject({
        value: '原地点',
        origin: { kind: 'resolved', sourceBusinessId: source, reason: null, at: '2026-10-01T03:00:00.000Z' },
      });
      expect((await ledger(x.w, x.l.id, ['preset:place'])).filter(({ kind }) => kind === 'resolved')).toMatchObject([
        { kind: 'resolved', source, value: '原地点', reason: null },
      ]);
    }
  }, 360_000);
});

describe('AC-TRF-68 第 6 轮 P2-1 ② 同值确认：来源种类与原因不随隐藏的 D 变化', () => {
  /** 与 AC-TRF-67-reinherit-hidden 同一段历史；D 换成已物化的直办调动（占住时间轴位置，部门不在读者范围）。 */
  async function world(label: string, hiddenDirect: boolean) {
    const s = await lateScene(db(), `f640-r6-2-${label}-${uniqueSuffix()}`);
    const late = await s.lateTransfer({ departmentId: s.market.id });
    const confirmed = await s.w.request('PATCH', `/records/${late.id}`, {
      ifMatch: await businessRevision(s.w, late.id),
      body: { fields: { place: '原地点' } },
    });
    expect(confirmed.status, await confirmed.clone().text()).toBe(200);
    const hire = await s.w.record(s.person.recordId, '2026-10-15');
    const edited = await s.w.request('POST', '/records/batch-edit', {
      body: {
        items: [{ id: hire.id, revision: await businessRevision(s.w, hire.id) }],
        patch: { fields: { place: '前驱新地点' } },
      },
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
    let d: string | undefined;
    if (hiddenDirect) {
      s.w.setNow('2026-10-02T01:00:00Z');
      d = (
        await s.w.business(
          s.person.id,
          {
            kind: 'transfer',
            mode: 'direct',
            effectiveDate: '2026-10-09',
            fields: { departmentId: s.rd.id },
            formId: MULTI_FORM,
          },
          await s.revision(),
        )
      ).id;
    }
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });
    const { rights, authorize } = revocable();
    const api = tenantApi(db(), { authorize, clock: () => new Date('2026-10-15T01:00:00Z') });
    const scope = orgScope(s.w.tenant.id, '2026-10-15', s.sales.id, s.market.id);
    const terms = [{ dimension: 'organization' as const, orgIds: [s.sales.id, s.market.id], personIds: [] }];
    rights.objectScopes = { [EMP]: { ...scope, terms } };
    rights.entryScope = rights.objectScopes[EMP];
    const read = (path: string) =>
      api.request('GET', `${EMPLOYMENT}${path}`, { user: s.w.user.id, tenant: s.w.tenant.id });
    const known = {
      [hire.id]: 'H',
      [late.id]: 'L',
      [s.person.id]: 'E',
      [s.person.code]: 'employeeNo',
      [s.sales.id]: 'sales',
      [s.market.id]: 'market',
      [s.rd.id]: 'rd',
      [s.wang.id]: 'wang',
      [s.li.id]: 'li',
      [s.zhao.id]: 'zhao',
      ...(d ? { [d]: 'D' } : {}),
    };
    const ledgerOf = async () =>
      (await landingState(db(), s.w.tenant.id, s.person.id)).origins.filter(
        ({ id, field }) => id === late.id && field === 'preset:place',
      );
    return { s, late, d, read, known, ledgerOf };
  }

  it('受限读者：有 / 无隐藏直办调动 D，来源接口整个 HTTP 返回逐字相同（含 kind、reason）', async () => {
    const bare = await world('bare', false);
    const withD = await world('d', true);
    const a = await readOrigins(await bare.read(`/businesses/${bare.late.id}/field-origins`));
    const b = await readOrigins(await withD.read(`/businesses/${withD.late.id}/field-origins`));
    expect(a.status).toBe(200);
    expect(b.status).toBe(a.status);
    expect((await withD.read(`/businesses/${withD.d}`)).status, 'D 对读者不可见').toBe(404);
    expect(placeRow(a.body).value).toBe('原地点');
    expect(mapKnown(b.text, withD.known)).toBe(mapKnown(a.text, bare.known));
  }, 360_000);

  it('有权者（看全部）：台账与来源接口保留真实的来源种类与原因', async () => {
    const withD = await world('auth-d', true);
    const bare = await world('auth-bare', false);
    const origin = async (x: Awaited<ReturnType<typeof world>>) => {
      const response = await x.s.w.request('GET', `/businesses/${x.late.id}/field-origins`);
      expect(response.status).toBe(200);
      return placeRow((await response.json()) as OriginsBody).origin;
    };
    expect(await origin(bare)).toMatchObject({
      kind: 'hr-record',
      reason: 'same-value-confirmation',
      sourceBusinessId: null,
      at: '2026-10-01T01:00:00.000Z',
    });
    expect(await origin(withD)).toMatchObject({
      kind: 'inherit',
      reason: null,
      sourceBusinessId: withD.d,
      at: '2026-10-12T01:00:00.000Z',
    });
    expect(await bare.ledgerOf()).toContainEqual({
      id: bare.late.id,
      field: 'preset:place',
      kind: 'hr-record',
      source: null,
      value: '原地点',
    });
    expect(await withD.ledgerOf()).toContainEqual({
      id: withD.late.id,
      field: 'preset:place',
      kind: 'inherit',
      source: withD.d,
      value: '原地点',
    });
  }, 360_000);
});
