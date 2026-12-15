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
const ORDER = sql`SELECT id FROM offers ORDER BY created_at DESC, id DESC`;

type Candidates = { items: Record<string, unknown>[]; total: number; page: number; pageSize: number };

async function candidates(w: OfferRealWorld, query = ''): Promise<Candidates> {
  const response = await w.real('GET', `${PATH}${query}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as Candidates;
}

const campus = (w: OfferRealWorld, extra: Record<string, unknown> = {}) => w.social({ offerType: 'campus', ...extra });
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
    for (const id of [outside.id, foreign.id]) expect(idsOf(body)).not.toContain(id);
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
    const rows = await withTenant(w.db, w.tenant.id, (tx) => tx.execute(ORDER));
    const order = rowsOf<{ id: string }>(rows).map((row) => row.id);
    const seen: unknown[] = [];
    for (const page of [1, 2, 3]) {
      const body = await candidates(w, `?page=${page}&pageSize=2`);
      expect(body).toMatchObject({ total: 5, page, pageSize: 2 });
      seen.push(...idsOf(body));
    }
    expect(seen).toEqual(order);
    expect((await candidates(w, '?page=4&pageSize=2')).items).toEqual([]);
    expect((await w.real('GET', `${PATH}?pageSize=0`)).status).toBe(400);
  });

  it('没有新建 Offer 的操作权返回 403；姓名 / 邮箱 / 部门的查看权被撤（编辑权随之失效）同样整体 403，不返回、不可检索', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-perm');
    const own = await campus(w);
    const byEmail = `?keyword=${encodeURIComponent(String(own.personalEmail))}`;
    for (const field of ['personalEmail', 'departmentId', 'name']) {
      await w.permitObject(MODULE_OBJECTS.offer, [field]);
      for (const query of ['', byEmail]) {
        const response = await w.real('GET', `${PATH}${query}`);
        expect(response.status, field).toBe(403);
        expect(await response.text()).not.toContain(own.id);
      }
    }
    await w.permitObject(MODULE_OBJECTS.offer);
    expect((await candidates(w, byEmail)).total).toBe(1);
    await w.setOps({ create: false });
    expect((await w.real('GET', PATH)).status).toBe(403);
  });

  it('入口与新建实习 Offer 工具栏同口径：列表新建按钮、entry、campusOfferId 与实习必填四项的编辑权缺一都返回 403', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-entry');
    await campus(w);
    await candidates(w);
    await w.denyButtons(['create']);
    expect((await w.real('GET', PATH)).status).toBe(403);
    for (const field of ['entry', 'campusOfferId', 'plannedEntryDate', 'name', 'personalEmail', 'departmentId']) {
      await w.denyEdit([field]);
      expect((await w.real('GET', PATH)).status, field).toBe(403);
    }
    await w.denyEdit([]);
    expect((await candidates(w)).total).toBe(1);
  });

  it('没有 Offer id 的查看权时整体 403：不披露任何候选 id，也不从未裁剪行补回', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-noid');
    const offer = await campus(w);
    await w.permitObject(MODULE_OBJECTS.offer, ['id']);
    const response = await w.real('GET', PATH);
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain(offer.id);
  });

  it('无 Offer id 查看权先判 403：超长关键字（101 字符）也不得变成 400；有 id 查看权时仍 400', async () => {
    const w = await offerRealWorld(testDb().db, 'f728-noid-long');
    const offer = await campus(w);
    const long = `${PATH}?keyword=${'合'.repeat(101)}`;
    expect((await w.real('GET', long)).status).toBe(400);
    await w.permitObject(MODULE_OBJECTS.offer, ['id']);
    const response = await w.real('GET', long);
    expect(response.status).toBe(403);
    expect((await errorOf(response.clone())).details).toMatchObject({ reason: 'CANDIDATE_ID_HIDDEN' });
    expect(await response.text()).not.toContain(offer.id);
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
    for (const id of [outside.id, foreign.id, randomUUID()]) expect((await earlyIntern(w, id)).status).toBe(404);
    for (const id of [invalid.id, outside.id]) expect(listed).not.toContain(id);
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
