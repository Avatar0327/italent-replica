/**
 * AC-EN-BE16-10 第 2 轮（Sol 审查 P1-1 / P2-1 / P2-5）：真实授权器下的扫码管理。
 * - P1-1：签发 / 重置 / 撤销只校验 Q 对象操作权与 QrManage 按钮，服务端生成的 status、issuedAt 等不进字段编辑校验；
 * - P2-1：添加码复用当前任职设置范围，列表先过滤再 LIMIT，范围外与不存在同 404，重放重新验范围；
 * - P2-5：方案与码的审计接入审计可见性规则，按当前范围与字段权裁剪，撤权后不可见。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { realWorld, type RealWorld } from './AC-EN-BE16-10-real-support.js';

const database = useTestDb();
type Items = { items: { id: string; [key: string]: unknown }[] };

async function body<T>(response: Response, status: number): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

describe('AC-EN-BE16-10 第 2 轮 真实授权器', () => {
  let w: RealWorld;
  let inside: { id: string };
  let outside: { id: string };
  let collectionId: string;
  beforeAll(async () => {
    w = await realWorld(database().db);
    inside = await w.org('ZZ_BE16_R2_IN');
    outside = await w.org('ZZ_BE16_R2_OUT');
  });

  it('P1-1 有 QrManage 与对象操作权的普通成员可签发、重置、撤销；缺按钮或缺操作权各自 403', async () => {
    const op = await w.operator('p11-ok', { orgs: [inside.id] });
    const scheme = await w.scheme(inside.id, 'ZZ_BE16_P11_SCHEME');
    const issued = await body<{ id: string; revision: number }>(
      await op.request('POST', '/codes', { ifMatch: 0, body: { purpose: 'add_pending', schemeId: scheme.id } }),
      201,
    );
    const reset = await body<{ id: string; revision: number }>(
      await op.request('POST', `/codes/${issued.id}/reset`, { ifMatch: issued.revision, body: {} }),
      200,
    );
    await body(await op.request('POST', `/codes/${reset.id}/revoke`, { ifMatch: reset.revision }), 200);
    const collection = await body<{ id: string }>(
      await op.request('POST', '/codes', { ifMatch: 0, body: { purpose: 'collection_shared' } }),
      201,
    );
    collectionId = collection.id;

    const noButton = await w.operator('p11-nobtn', { orgs: [inside.id], buttons: ['BE16.QrShare'] });
    const noCreate = await w.operator('p11-nocreate', { orgs: [inside.id], create: false });
    const noUpdate = await w.operator('p11-noupdate', { orgs: [inside.id], update: false });
    const spec = { ifMatch: 0, body: { purpose: 'add_pending', schemeId: scheme.id } };
    expect((await noButton.request('POST', '/codes', spec)).status).toBe(403);
    expect((await noCreate.request('POST', '/codes', spec)).status).toBe(403);
    expect((await noUpdate.request('POST', `/codes/${collectionId}/revoke`, { ifMatch: 1 })).status).toBe(403);
    expect((await noButton.request('POST', `/codes/${collectionId}/reset`, { ifMatch: 1, body: {} })).status).toBe(403);
  });

  it('P2-1 范围外方案不能签发：与方案不存在同 404；列表先按范围过滤再 LIMIT；逐条动作范围外同 404', async () => {
    // 单独的组织，避免同一租户里别的用例留下的范围内码混进列表。
    const mine = await w.org('ZZ_BE16_P21_MINE');
    const op = await w.operator('p21', { orgs: [mine.id] });
    const schemeIn = await w.scheme(mine.id, 'ZZ_BE16_P21_IN');
    const schemeOut = await w.scheme(outside.id, 'ZZ_BE16_P21_OUT');
    const spec = (schemeId: string) => ({ ifMatch: 0, body: { purpose: 'add_pending', schemeId } });
    const refused = await op.request('POST', '/codes', spec(schemeOut.id));
    const missing = await op.request('POST', '/codes', spec(randomUUID()));
    expect(refused.status).toBe(404);
    expect({ status: refused.status, ...(await refused.json()) }).toEqual({
      status: missing.status,
      ...(await missing.json()),
    });

    const codeIn = await w.seedCode({ purpose: 'add_pending', schemeId: schemeIn.id });
    const outs = [];
    for (let i = 0; i < 5; i += 1) {
      const out = await w.scheme(outside.id, `ZZ_BE16_P21_OUT_${i}`);
      outs.push(await w.seedCode({ purpose: 'add_pending', schemeId: out.id }));
    }
    const first = await body<Items>(await op.request('GET', '/codes?purpose=add_pending&limit=1'), 200);
    expect(first.items.map((item) => item.id)).toEqual([codeIn.id]);
    const all = await body<Items>(await op.request('GET', '/codes?purpose=add_pending&limit=100'), 200);
    expect(all.items.map((item) => item.id)).toEqual([codeIn.id]);

    const [out] = outs;
    for (const [method, path, extra] of [
      ['POST', `/codes/${out!.id}/reset`, { ifMatch: 1, body: {} }],
      ['POST', `/codes/${out!.id}/revoke`, { ifMatch: 1 }],
      ['GET', `/codes/${out!.id}/preview`, {}],
    ] as const)
      expect((await op.request(method, path, extra)).status, `${method} ${path}`).toBe(404);
    expect((await op.request('GET', `/codes/${codeIn.id}/preview`)).status).toBe(200);
  });

  it('P2-1 重放同一命令时重新验范围：范围被收回后同键重放得 404，不回放旧回执', async () => {
    const op = await w.operator('p21-replay', { orgs: [inside.id] });
    const scheme = await w.scheme(inside.id, 'ZZ_BE16_P21_REPLAY');
    const request = {
      ifMatch: 0,
      idempotencyKey: `be16-r2-${randomUUID()}`,
      body: { purpose: 'add_pending', schemeId: scheme.id },
    };
    expect((await op.request('POST', '/codes', request)).status).toBe(201);
    expect((await op.request('POST', '/codes', request)).status).toBe(201);
    await op.setScope({ kind: 'org_range', orgRanges: [w.inclusive(outside.id)] });
    expect((await op.request('POST', '/codes', request)).status).toBe(404);
  });

  it('P2-1 没有数据范围（默认空）的成员：列表为空，采集码与添加码一律 404，不是 403 也不是 201', async () => {
    const op = await w.operator('p21-empty', { orgs: null });
    const scheme = await w.scheme(inside.id, 'ZZ_BE16_P21_EMPTY');
    expect((await body<Items>(await op.request('GET', '/codes?limit=100'), 200)).items).toEqual([]);
    for (const input of [{ purpose: 'collection_shared' }, { purpose: 'add_pending', schemeId: scheme.id }])
      expect((await op.request('POST', '/codes', { ifMatch: 0, body: input })).status).toBe(404);
  });

  it('P2-1 列表按当前字段权裁剪：只有 purpose 查看权时只返回 id、revision 与 purpose', async () => {
    const op = await w.operator('p21-fields', { orgs: [inside.id], qrFields: ['purpose'] });
    const scheme = await w.scheme(inside.id, 'ZZ_BE16_P21_FIELDS');
    await w.seedCode({ purpose: 'add_pending', schemeId: scheme.id });
    const { items } = await body<Items>(await op.request('GET', '/codes?purpose=add_pending&limit=100'), 200);
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) expect(Object.keys(item).sort()).toEqual(['id', 'purpose', 'revision']);
  });

  it('P2-5 方案与码的审计：范围内、有字段权的查阅者可见，范围外不可见，撤权后不可见，只含非敏感元数据', async () => {
    const viewer = await w.auditor();
    await viewer.setScope({ kind: 'org_range', orgRanges: [w.inclusive(inside.id)] });
    const schemeIn = await w.scheme(inside.id, 'ZZ_BE16_P25_IN');
    const schemeOut = await w.scheme(outside.id, 'ZZ_BE16_P25_OUT');
    const codeIn = await w.seedCode({ purpose: 'add_pending', schemeId: schemeIn.id });
    const codeOut = await w.seedCode({ purpose: 'add_pending', schemeId: schemeOut.id });

    const seen = async (objectType: string) =>
      (await w.audit.dataChanges(viewer.as, { objectType, limit: '100' })).items;
    const schemeLogs = await seen('onboarding-add-scheme');
    expect(schemeLogs.map((log) => log.objectId)).toContain(schemeIn.id);
    expect(schemeLogs.map((log) => log.objectId)).not.toContain(schemeOut.id);
    const codeLogs = await seen('onboarding-public-code');
    expect(codeLogs.map((log) => log.objectId)).toContain(codeIn.id);
    expect(codeLogs.map((log) => log.objectId)).not.toContain(codeOut.id);
    expect(codeLogs.map((log) => log.objectId)).toContain(collectionId);
    expect(JSON.stringify(codeLogs)).not.toMatch(/digest|sealed|secret|token|link/i);

    const detailIn = await w.audit.dataChange(viewer.as, codeLogs.find((log) => log.objectId === codeIn.id)!.id);
    expect(JSON.stringify(detailIn)).not.toMatch(/digest|sealed|secret|token|link/i);

    await viewer.setScope({ kind: 'default' });
    expect(await seen('onboarding-add-scheme')).toEqual([]);
    expect(await seen('onboarding-public-code')).toEqual([]);
    expect(
      (await w.audit.get(`/data-changes/${codeLogs.find((log) => log.objectId === codeIn.id)!.id}`, viewer.as)).status,
    ).toBe(404);
  });
});
