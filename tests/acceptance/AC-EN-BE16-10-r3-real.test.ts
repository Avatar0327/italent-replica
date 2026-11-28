/**
 * AC-EN-BE16-10 第 3 轮（Sol 第 2 轮复审 P2-1 / P2-5a / P2-5b）：真实授权器、HTTP、合成数据。
 * - P2-1：码列表的筛选字段先校验当前字段查看权，无权不得借筛选推断该字段；
 * - P2-5a：方案审计按查阅者当前权限复核日志前后快照涉及的全部组织，不只看方案当前的组织；
 * - 第 4 轮：快照谓词只放行空快照（NULL），非空的 JSON 数组、标量按缺 orgId 处理，fail-closed；
 * - P2-5b：方案日志里的关联码字段（revokedCodes）在列表、详情、字段筛选中按当前二维码对象的审计可见权裁剪。
 */
import { insertAuditEvent, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { REAL_NOW, realWorld, type RealWorld } from './AC-EN-BE16-10-real-support.js';

const database = useTestDb();
type Items = { items: { id: string; [key: string]: unknown }[] };
type Receipt = { id: string; revision: number };

async function body<T>(response: Response, status: number): Promise<T> {
  expect(response.status, await response.clone().text()).toBe(status);
  return (await response.json()) as T;
}

describe('AC-EN-BE16-10 第 3 轮 真实授权器', () => {
  let w: RealWorld;
  beforeAll(async () => {
    w = await realWorld(database().db);
  });

  it('P2-1 只有 status 查看权：列表看不到 purpose，也不能用 purpose 筛选推断它', async () => {
    const orgA = await w.org('ZZ_BE16_R3_P21');
    const scheme = await w.scheme(orgA.id, 'ZZ_BE16_R3_P21_SCHEME');
    const code = await w.seedCode({ purpose: 'add_pending', schemeId: scheme.id });
    const op = await w.operator('r3-p21', { orgs: [orgA.id], qrFields: ['status'] });

    const plain = await body<Items>(await op.request('GET', '/codes?limit=100'), 200);
    expect(plain.items.map((item) => item.id)).toContain(code.id);
    for (const item of plain.items) expect(Object.keys(item).sort()).toEqual(['id', 'revision', 'status']);

    // 无论筛选值命中与否，都得到同一个拒绝，不能靠“有无结果”推断用途。
    for (const purpose of ['add_pending', 'collection_shared']) {
      const refused = await op.request('GET', `/codes?purpose=${purpose}&limit=100`);
      expect({ purpose, status: refused.status }).toEqual({ purpose, status: 403 });
    }

    const viewer = await w.operator('r3-p21-ok', { orgs: [orgA.id], qrFields: ['purpose', 'status'] });
    const filtered = await body<Items>(await viewer.request('GET', '/codes?purpose=add_pending&limit=100'), 200);
    expect(filtered.items.map((item) => item.id)).toEqual([code.id]);
  });

  async function moveScheme(orgFrom: { id: string }, orgTo: { id: string }) {
    const scheme = await w.scheme(orgFrom.id, `ZZ_BE16_R3_MOVE_${orgTo.id.slice(0, 8)}`);
    const admin = w.world.asAdmin;
    const moved = await body<Receipt>(
      await w.setup.request('PATCH', `/api/tenant/onboarding/add-schemes/${scheme.id}`, {
        ...admin,
        ifMatch: scheme.revision,
        body: { orgId: orgTo.id },
      }),
      200,
    );
    const renamed = await body<Receipt>(
      await w.setup.request('PATCH', `/api/tenant/onboarding/add-schemes/${scheme.id}`, {
        ...admin,
        ifMatch: moved.revision,
        body: { name: `ZZ_BE16_R3_RENAMED_${orgTo.id.slice(0, 8)}` },
      }),
      200,
    );
    return { scheme, renamed };
  }

  it('P2-5a 方案由 A 改到 B：只有 B 范围的查阅者在列表与详情都看不到涉及 A 的日志，也拿不到 A 的组织 ID', async () => {
    const orgA = await w.org('ZZ_BE16_R3_A');
    const orgB = await w.org('ZZ_BE16_R3_B');
    const { scheme } = await moveScheme(orgA, orgB);
    const both = await w.auditor('r3-both');
    await both.setScope({ kind: 'org_range', orgRanges: [w.inclusive(orgA.id), w.inclusive(orgB.id)] });
    const onlyB = await w.auditor('r3-onlyb');
    await onlyB.setScope({ kind: 'org_range', orgRanges: [w.inclusive(orgB.id)] });

    const logsOf = async (viewer: { as: { user: string; tenant: string } }) =>
      (await w.audit.dataChanges(viewer.as, { objectType: 'onboarding-add-scheme', limit: '100' })).items.filter(
        (log) => log.objectId === scheme.id,
      );
    // 控制组：两个组织都在范围内时，创建、修改组织、改名三条日志都可见。
    const full = await logsOf(both);
    expect(full).toHaveLength(3);

    // 创建（after 在 A）与修改组织（before 在 A）都涉及 A，B 范围的查阅者不可见；只有后来改名那条（A 已不涉及）可见。
    const seen = await logsOf(onlyB);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.action).toBe('onboarding.addSchemes.update');
    expect(JSON.stringify(seen)).not.toContain(orgA.id);
    for (const log of full.filter((item) => item.id !== seen[0]!.id))
      expect((await w.audit.get(`/data-changes/${log.id}`, onlyB.as)).status, log.id).toBe(404);
    const detail = await w.audit.dataChange(onlyB.as, seen[0]!.id);
    expect(JSON.stringify(detail)).not.toContain(orgA.id);
  });

  it('P2-5b 方案归档日志里的 revokedCodes 按二维码对象的审计可见权裁剪（列表、详情、字段筛选）', async () => {
    const orgA = await w.org('ZZ_BE16_R3_ARCH');
    const scheme = await w.scheme(orgA.id, 'ZZ_BE16_R3_ARCH_SCHEME');
    const code = await w.seedCode({ purpose: 'add_pending', schemeId: scheme.id });
    const archive = await w.setup.request('DELETE', `/api/tenant/onboarding/add-schemes/${scheme.id}`, {
      ...w.world.asAdmin,
      ifMatch: scheme.revision,
    });
    expect(archive.status, await archive.clone().text()).toBe(204);
    const noQr = await w.auditor('r3-noqr', { qr: false });
    const withQr = await w.auditor('r3-withqr');
    for (const viewer of [noQr, withQr])
      await viewer.setScope({ kind: 'org_range', orgRanges: [w.inclusive(orgA.id)] });

    const archiveOf = async (viewer: { as: { user: string; tenant: string } }, extra: Record<string, string> = {}) =>
      (await w.audit.dataChanges(viewer.as, { objectType: 'onboarding-add-scheme', limit: '100', ...extra })).items;
    const archived = (items: Awaited<ReturnType<typeof archiveOf>>) =>
      items.find((log) => log.objectId === scheme.id && log.action === 'onboarding.addSchemes.archive');

    // 控制组：有二维码审计可见权的查阅者能读到被撤销的码。
    const full = archived(await archiveOf(withQr));
    expect(JSON.stringify(full)).toContain(code.id);
    expect(archived(await archiveOf(withQr, { field: 'revokedCodes' }))).toBeDefined();

    // 无二维码审计可见权：归档日志本身可见，但列表、详情、字段筛选都不含码编号，也不能按 revokedCodes 筛出这条。
    const list = await archiveOf(noQr);
    const log = archived(list);
    expect(log, '方案归档日志本身仍可见').toBeDefined();
    expect(JSON.stringify(list)).not.toContain(code.id);
    expect(JSON.stringify(log)).not.toContain('revokedCodes');
    const detail = await w.audit.dataChange(noQr.as, log!.id);
    expect(JSON.stringify(detail)).not.toContain(code.id);
    expect(JSON.stringify(detail)).not.toContain('revokedCodes');
    expect(archived(await archiveOf(noQr, { field: 'revokedCodes' }))).toBeUndefined();
  });

  it('第 4 轮 方案日志的非空快照只要不是带 orgId 的对象（数组、标量）就不可见，只有空快照放行', async () => {
    const orgA = await w.org('ZZ_BE16_R4_SNAP');
    const scheme = await w.scheme(orgA.id, 'ZZ_BE16_R4_SNAP_SCHEME');
    const viewer = await w.auditor('r4-snap');
    await viewer.setScope({ kind: 'org_range', orgRanges: [w.inclusive(orgA.id)] });
    const logsOf = async () =>
      (await w.audit.dataChanges(viewer.as, { objectType: 'onboarding-add-scheme', limit: '100' })).items.filter(
        (log) => log.objectId === scheme.id,
      );
    // 控制组：创建那条的 before 为空快照、after 是带 orgId 的对象，范围内可见。
    expect(await logsOf()).toHaveLength(1);

    const seed = (action: string, before: unknown, after: unknown) =>
      withTenant(w.db, w.world.tenant.id, (tx) =>
        insertAuditEvent(tx, {
          tenantId: w.world.tenant.id,
          actorUserId: null,
          action,
          objectType: 'onboarding-add-scheme',
          objectId: scheme.id,
          before,
          after,
          // 审计接口的时钟固定在 REAL_NOW，晚于它的日志算“未来”，不会出现在列表里。
          occurredAt: new Date(REAL_NOW),
        }),
      );
    // 数组或标量快照取不到 orgId：无论在 before 还是 after，都按缺失处理、不可见。
    await seed('onboarding.addSchemes.update', [{ orgId: orgA.id }], { orgId: orgA.id, name: 'x' });
    await seed('onboarding.addSchemes.update', { orgId: orgA.id, name: 'x' }, [{ orgId: orgA.id }]);
    await seed('onboarding.addSchemes.update', 'scalar', { orgId: orgA.id, name: 'x' });
    await seed('onboarding.addSchemes.update', { orgId: orgA.id, name: 'x' }, 42);
    // 对照：before 为空快照、after 是范围内的对象，仍可见（空快照放行）。
    await seed('onboarding.addSchemes.update', null, { orgId: orgA.id, name: 'ok' });
    const seen = await logsOf();
    expect(seen).toHaveLength(2);
    expect(seen.map((log) => log.action)).toEqual(expect.arrayContaining(['onboarding.addSchemes.update']));
  });
});
