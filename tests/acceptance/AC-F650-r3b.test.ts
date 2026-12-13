/**
 * F-650a1 r3b：r2b 审查遗留的 3 个 P2，全部用真实授权器（普通成员 + 数据范围）验证。
 * P2-2a 编辑读取在无 revision 字段查看权时仍带 revision；P2-2b 编辑读取与 PUT 同一写范围口径；
 * P2-6 摘要新增字段只在“Offer 编辑成功 + 当前仍有编辑权与范围”时投影，其他命令保持八键。
 */
import { randomUUID } from 'node:crypto';
import { MODULE_OBJECTS } from '@italent/domain';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { offerRealWorld, type OfferRealWorld } from './AC-OF-BE14a-support.js';

const testDb = useTestDb();
const OFFER = 'TenantBase.Offer';
const resultOf = (w: OfferRealWorld, commandId: string) => w.realApi('GET', `/api/tenant/commands/${commandId}/result`);

/** 给 Offer 配一条空范围的策略（成员没有 HRBP 角色，规则解析为空）；kind 决定它管详情页还是写入实体。 */
const emptyScope = (w: OfferRealWorld, kind: 'page' | 'entity') => insertPolicy(w, kind, 'organization', 'hrbp');
/** 管理单元规则：成员的数据范围就是录用部门（夹具里配的 org_range）。 */
const managementScope = (w: OfferRealWorld, kind: 'page' | 'entity') => insertPolicy(w, kind, 'management', null);
const insertPolicy = (w: OfferRealWorld, kind: 'page' | 'entity', dimension: string, role: string | null) =>
  withTenant(w.db, w.tenant.id, async (tx) => {
    const target = kind === 'page' ? `${OFFER}.detail` : OFFER;
    await tx.execute(sql`WITH p AS (INSERT INTO permission_scope_policies(tenant_id, app_code, object_code,
        target_kind, target_code) VALUES (${w.tenant.id}, 'TenantBase', ${OFFER}, ${kind}, ${target}) RETURNING id)
      INSERT INTO permission_scope_policy_rules(tenant_id, policy_id, dimension, role_code)
      SELECT ${w.tenant.id}, id, ${dimension}, ${role} FROM p`);
  });

describe('P2-2a 无 revision 字段查看权时编辑读取仍带 revision', () => {
  it('能读到 revision、保存、再按命令 ID 回查', async () => {
    const w = await offerRealWorld(testDb().db, 'r3b-revision');
    await w.permitObject(MODULE_OBJECTS.offer, ['revision']);
    const offer = await w.intern();
    const plain = await w.real('GET', `/${offer.id}`);
    expect(plain.status, await plain.clone().text()).toBe(200);
    expect(await plain.json()).not.toHaveProperty('revision');
    const editing = await w.real('GET', `/${offer.id}/editing`);
    expect(editing.status, await editing.clone().text()).toBe(200);
    const read = (await editing.json()) as { revision?: number };
    expect(read.revision).toBe(offer.revision);
    const saved = await w.real('PUT', `/${offer.id}`, {
      ifMatch: read.revision!,
      idempotencyKey: 'r3b-no-rev',
      body: { name: '合成改名' },
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect((await resultOf(w, 'r3b-no-rev')).status).toBe(200);
  });

  // r4（r3b 审查 P2-2a 变体）：实习 Offer 改必审字段后同事务重新进入审批，审批中的实习待发没有已接线的行操作。
  // 真实的“保存即重新发起审批”链路由 AC-OF-BE14b3-p2-4-reapproval 覆盖；这里只用可信造数落到保存后的状态。
  it('实习 Offer 保存后进入审批、行操作为空：编辑读取仍带 revision，按原命令回查可核对', async () => {
    const w = await offerRealWorld(testDb().db, 'r4-reapproval');
    await w.permitObject(MODULE_OBJECTS.offer, ['revision']);
    const offer = await w.intern();
    const saved = await w.real('PUT', `/${offer.id}`, {
      ifMatch: offer.revision,
      idempotencyKey: 'r4-reapproval',
      body: { salaryAfterRegular: 7000 },
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    await w.force(offer.id, 'approval_status', 'approving');
    const result = (await (await resultOf(w, 'r4-reapproval')).json()) as { status: string; revision: number };
    expect(result.status).toBe('succeeded');
    const editing = await w.real('GET', `/${offer.id}/editing`);
    expect(editing.status, await editing.clone().text()).toBe(200);
    const read = (await editing.json()) as { revision?: number; rowActions?: { primary: string[]; menu: string[] } };
    expect(read.rowActions).toEqual({ primary: [], menu: [] });
    expect(read.revision).toBe(result.revision);
  });
});

describe('P2-2b 编辑读取与 PUT 使用同一写范围', () => {
  it('详情范围为空、实体允许：编辑读取与保存都放行', async () => {
    const w = await offerRealWorld(testDb().db, 'r3b-detail-empty');
    const offer = await w.intern();
    await emptyScope(w, 'page');
    expect((await w.real('GET', `/${offer.id}`)).status).toBe(404);
    const editing = await w.real('GET', `/${offer.id}/editing`);
    expect(editing.status, await editing.clone().text()).toBe(200);
    const saved = await w.real('PUT', `/${offer.id}`, { ifMatch: offer.revision, body: { name: '合成改名' } });
    expect(saved.status, await saved.clone().text()).toBe(200);
  });

  it('详情允许、实体范围为空：编辑读取与保存都 404，不交出现值', async () => {
    const w = await offerRealWorld(testDb().db, 'r3b-entity-empty');
    const offer = await w.intern();
    await managementScope(w, 'page');
    await emptyScope(w, 'entity');
    expect((await w.real('GET', `/${offer.id}`)).status).toBe(200);
    const editing = await w.real('GET', `/${offer.id}/editing`);
    expect(editing.status, await editing.clone().text()).toBe(404);
    const saved = await w.real('PUT', `/${offer.id}`, { ifMatch: offer.revision, body: { name: '合成改名' } });
    expect(saved.status, await saved.clone().text()).toBe(404);
  });
});

describe('P2-6 命令摘要的新增字段随当前权限投影', () => {
  /** 已发 Offer 上“编辑并同步”：没有待入职可推送，结果 skipped。 */
  async function syncedEdit(w: OfferRealWorld, key: string) {
    const offer = await w.intern();
    await w.force(offer.id, 'status', 'sent');
    const saved = await w.real('PUT', `/${offer.id}`, {
      ifMatch: offer.revision,
      idempotencyKey: key,
      body: { name: '合成同步改名', syncPendingEntry: true },
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await saved.json()).toMatchObject({ entrySync: 'skipped' });
    return offer;
  }

  it('当前仍有编辑权与范围：摘要带 entrySync', async () => {
    const w = await offerRealWorld(testDb().db, 'r3b-sync-ok');
    const offer = await syncedEdit(w, 'r3b-sync-ok');
    expect(await (await resultOf(w, 'r3b-sync-ok')).json()).toMatchObject({
      businessId: offer.id,
      entrySync: 'skipped',
    });
  });

  it('撤销 Offer 编辑权后：摘要仍可回查，但不再带 entrySync', async () => {
    const w = await offerRealWorld(testDb().db, 'r3b-sync-revoked');
    const offer = await syncedEdit(w, 'r3b-sync-revoked');
    await w.dropUpdate();
    const summary = await resultOf(w, 'r3b-sync-revoked');
    expect(summary.status).toBe(200);
    const body = await summary.json();
    expect(body).toMatchObject({ businessId: offer.id, status: 'succeeded' });
    expect(body).not.toHaveProperty('entrySync');
  });

  it('撤销数据范围后：摘要不再带 entrySync', async () => {
    const w = await offerRealWorld(testDb().db, 'r3b-sync-scope');
    await syncedEdit(w, 'r3b-sync-scope');
    await emptyScope(w, 'entity');
    const summary = await resultOf(w, 'r3b-sync-scope');
    expect(summary.status).toBe(200);
    expect(await summary.json()).not.toHaveProperty('entrySync');
  });

  it('其他命令类型的台账正文即使带同名键，也保持八键摘要', async () => {
    const w = await offerRealWorld(testDb().db, 'r3b-other-command');
    const body = { id: randomUUID(), revision: 3, kind: 'x', entrySync: 'pushed', replacedOfferId: randomUUID() };
    await withTenant(w.db, w.tenant.id, (tx) =>
      tx.execute(sql`INSERT INTO command_ledger(tenant_id, command_id, request_hash, response_status, response_body,
        actor_user_id, command_type) VALUES (${w.tenant.id}, 'r3b-other', 'h', 200, ${JSON.stringify(body)}::jsonb,
        ${w.member.id}::uuid, 'POST /api/tenant/offers/:id/transfer')`),
    );
    const summary = await resultOf(w, 'r3b-other');
    expect(summary.status).toBe(200);
    const read = await summary.json();
    expect(read).toMatchObject({ businessId: body.id, revision: 3 });
    expect(read).not.toHaveProperty('entrySync');
    expect(read).not.toHaveProperty('replacedOfferId');
  });
});
