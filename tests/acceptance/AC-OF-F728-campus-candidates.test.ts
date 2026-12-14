/**
 * F-728 / DEC-1314：GET /api/tenant/offers/campus-candidates —— “校招生提前实习”可选的校招 Offer 候选（分页读取）。
 * 口径必须与 POST（entry=campus_early_intern）的 campusCarried 一致：offerType=campus、未失效、在同一数据范围内。
 * 普通成员（真实授权器）数据范围只有录用部门 A；造数走全放行的另一实例。
 */
import { randomUUID } from 'node:crypto';
import { sql, withTenant } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { errorOf, offerRealWorld, offerWorld, type OfferRealWorld } from './AC-OF-BE14a-support.js';
import { rowsOf } from './AC-OF-BE14b1-support.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();
const PATH = '/campus-candidates';

interface Candidates {
  readonly items: Record<string, unknown>[];
  readonly total: number;
  readonly page: number;
  readonly pageSize: number;
}

async function candidates(w: OfferRealWorld, query = ''): Promise<Candidates> {
  const response = await w.real('GET', `${PATH}${query}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Candidates;
}

const campus = (w: OfferRealWorld, extra: Record<string, unknown> = {}) =>
  w.social({ offerType: 'campus', ...extra });
const idsOf = (body: Candidates) => body.items.map((item) => item.id);

/** 范围外的录用部门（普通成员只有部门 A）。 */
async function outsideDepartment(w: OfferRealWorld) {
  const response = await w.seeder.request('POST', '/api/tenant/org/organizations', {
    user: w.user.id,
    tenant: w.tenant.id,
    ifMatch: 0,
    body: {
      name: `范围外录用部门${uniqueSuffix()}`,
      parents: { admin: { parentId: w.tenant.id } },
      establishedOn: '2026-01-01',
    },
  });
  expect(response.status, await response.clone().text()).toBe(201);
  return ((await response.json()) as { id: string }).id;
}

/** 与新建校招生提前实习同一请求：校招 Offer 的姓名 / 邮箱由服务端带出。 */
function earlyIntern(w: OfferRealWorld, campusOfferId: string) {
  const { name: _name, personalEmail: _email, ...rest } = w.internFields();
  return w.real('POST', '', { ifMatch: 0, body: { entry: 'campus_early_intern', campusOfferId, ...rest } });
}

describe('AC-OF-F728 校招候选读取', () => {
  it('只返回校招且未失效的 Offer；社招、实习、已失效的校招不出现，返回固定形状', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-filter');
    const valid = await campus(w, { name: '合成校招甲' });
    await w.social({ name: '合成社招' });
    await w.intern({ name: '合成实习' });
    const invalid = await campus(w, { name: '合成已失效校招' });
    await w.invalidated(invalid.id);
    const body = await candidates(w);
    expect(body).toMatchObject({ total: 1, page: 1, pageSize: 50 });
    expect(body.items).toEqual([
      { id: valid.id, name: '合成校招甲', personalEmail: valid.personalEmail, departmentName: expect.any(String) },
    ]);
    expect(idsOf(body)).not.toContain(invalid.id);
  });

  it('数据范围：范围外部门与其他租户的校招 Offer 不出现', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-scope');
    const inside = await campus(w);
    const outside = await campus(w, { departmentId: await outsideDepartment(w) });
    const other = await offerWorld(testDb().db, 'f728-scope-other');
    const foreign = await other.social({ offerType: 'campus' });
    const body = await candidates(w);
    expect(idsOf(body)).toEqual([inside.id]);
    expect(body.total).toBe(1);
    expect(idsOf(body)).not.toContain(outside.id);
    expect(idsOf(body)).not.toContain(foreign.id);
  });

  it('关键字按姓名模糊匹配；% 与 _ 按字面匹配；个人邮箱同样可检索；不命中返回空列表', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-keyword');
    const percent = await campus(w, { name: '合成100%达成' });
    const underscore = await campus(w, { name: '合成a_b' });
    await campus(w, { name: '合成a1b' });
    const plain = await campus(w, { name: '合成张三', personalEmail: `f728-${uniqueSuffix()}@example.com` });
    const q = (keyword: string) => `?keyword=${encodeURIComponent(keyword)}`;
    expect(idsOf(await candidates(w, q('张')))).toEqual([plain.id]);
    expect(idsOf(await candidates(w, q('0%')))).toEqual([percent.id]);
    expect(idsOf(await candidates(w, q('a_b')))).toEqual([underscore.id]);
    expect(idsOf(await candidates(w, q('%')))).toEqual([percent.id]);
    expect(idsOf(await candidates(w, q(String(plain.personalEmail).slice(0, 14))))).toEqual([plain.id]);
    expect(await candidates(w, q('不存在的姓名'))).toMatchObject({ items: [], total: 0 });
    expect((await candidates(w, q('   '))).total).toBe(4);
  });

  it('分页：total 为全量，页间不重不漏，顺序为创建时间倒序 + id 倒序', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-page');
    for (let i = 0; i < 5; i += 1) await campus(w, { name: `合成分页${i}` });
    const order = rowsOf<{ id: string }>(
      await withTenant(w.db, w.tenant.id, (tx) =>
        tx.execute(sql`SELECT id FROM offers ORDER BY created_at DESC, id DESC`),
      ),
    ).map((row) => row.id);
    const seen: unknown[] = [];
    for (const page of [1, 2, 3]) {
      const body = await candidates(w, `?page=${page}&pageSize=2`);
      expect(body).toMatchObject({ total: 5, page, pageSize: 2 });
      seen.push(...idsOf(body));
    }
    expect(seen).toEqual(order);
    expect((await candidates(w, '?page=4&pageSize=2')).items).toEqual([]);
    const bad = await w.real('GET', `${PATH}?pageSize=0`);
    expect(bad.status).toBe(400);
  });

  it('没有新建 Offer 的操作权（入口不可用）返回 403；字段查看权被撤的字段不返回', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-perm');
    await campus(w);
    await w.permitObject(MODULE_OBJECTS.offer, ['personalEmail']);
    const noEmail = await candidates(w);
    expect(noEmail.items[0]).not.toHaveProperty('personalEmail');
    expect(noEmail.items[0]).toHaveProperty('name');
    await w.permitObject(MODULE_OBJECTS.offer, ['departmentId']);
    const noDepartment = await candidates(w);
    expect(noDepartment.items[0]).not.toHaveProperty('departmentName');
    expect(noDepartment.items[0]).not.toHaveProperty('departmentId');
    await w.permitObject(MODULE_OBJECTS.offer, ['name']);
    const noName = await candidates(w);
    expect(noName.items[0]).not.toHaveProperty('name');
    // 看不见的字段不得经关键字检索泄露
    const hidden = await w.real('GET', `${PATH}?keyword=${encodeURIComponent('合成')}`);
    expect(hidden.status).toBe(403);
    expect((await errorOf(hidden)).details).toMatchObject({ reason: 'FILTER_FIELD_HIDDEN' });
    await w.setOps({ create: false });
    const denied = await w.real('GET', PATH);
    expect(denied.status).toBe(403);
  });

  it('与 POST 同口径：候选里的每一份都能拿去新建；非候选（社招 / 已失效 / 范围外 / 跨租户）新建同样被拒', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-consistent');
    const valid = [await campus(w), await campus(w)];
    const invalid = await campus(w);
    await w.invalidated(invalid.id);
    const social = await w.social();
    const outside = await campus(w, { departmentId: await outsideDepartment(w) });
    const foreign = await (await offerWorld(testDb().db, 'f728-consistent-other')).social({ offerType: 'campus' });
    const listed = idsOf(await candidates(w));
    expect([...listed].sort()).toEqual(valid.map((offer) => offer.id).sort());
    for (const id of listed) {
      const created = await earlyIntern(w, String(id));
      expect(created.status, await created.clone().text()).toBe(201);
    }
    for (const offer of [invalid, social]) {
      const rejected = await earlyIntern(w, offer.id);
      expect(rejected.status).toBe(400);
      expect((await errorOf(rejected)).details).toMatchObject({ reason: 'OFFER_CAMPUS_REQUIRED' });
    }
    for (const id of [outside.id, foreign.id, randomUUID()]) {
      expect((await earlyIntern(w, id)).status).toBe(404);
    }
    expect(listed).not.toContain(invalid.id);
    expect(listed).not.toContain(outside.id);
  });

  it('路由不被 /:id 吞：campus-candidates 不按 Offer ID 解析（无 400 / 404），管理员全放行实例同样 200', async () => {
    const w = await offerWorld(testDb().db, 'f728-route');
    const offer = await w.social({ offerType: 'campus' });
    const response = await w.request('GET', PATH);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ total: 1, items: [{ id: offer.id }] });
    expect((await w.request('GET', `/${offer.id}`)).status).toBe(200);
  });
});
