/**
 * F-648 第 4 轮 P2-4（DEC-1176）：确认链接候选入口的各种“空响应”在真实授权器下也走同一条语句路径。
 * 此前的绿测把员工侧验权与范围解析换成了不查库的替身，测不出差异；本文件的读取请求走真实授权器（不替身），
 * 五组情形（无账号 / 移出租户 / 账号停用 / 晚挂接 / 账号有员工查看权但范围为空）同时断言状态码、响应原文、SQL 条数。
 * 语句条数用会话级计数（execute 与查询构造器都数），读取前后取差。
 */
import { revokeMembership, setUserStatus, sql, withTenant } from '@italent/db';
import { PERSONNEL_OBJECT } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { fullAccess, world360, type ObjectPermissionBody, type World360 } from './AC-360-support.js';
import { HR } from './support/f061.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';
import { countStatements } from './support/statement-counter.js';
import { cmd, tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const LINK = '/api/survey360/link';

const rowsOf = <T>(result: unknown) => (Array.isArray(result) ? result : (result as { rows: unknown[] }).rows) as T[];

/** 确认人 M 当前绑定的账号及撤销命令要带的版本。 */
async function accountOf(w: World360, employeeId: string) {
  const [bound] = rowsOf<{ user_id: string }>(
    await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(sql`SELECT user_id FROM permission_user_person_links WHERE employee_id = ${employeeId}::uuid`),
    ),
  );
  const userId = bound!.user_id;
  const [membership] = rowsOf<{ revision: number }>(
    await withTenant(w.db, w.tenantId, (tx) =>
      tx.execute(
        sql`SELECT revision FROM tenant_memberships WHERE tenant_id = ${w.tenantId} AND user_id = ${userId}::uuid`,
      ),
    ),
  );
  const [user] = rowsOf<{ revision: number }>(
    await w.db.execute(sql`SELECT revision FROM users WHERE id = ${userId}::uuid`),
  );
  return { userId, membershipRevision: Number(membership!.revision), userRevision: Number(user!.revision) };
}

/**
 * 给确认人账号授予“员工信息查看”的真实身份（走真实权限接口）；不配数据范围时范围为空（AGENTS §2）。
 * 这样“账号有效、有员工查看权、范围为空”是真实授权器里的真实状态，不是替身。
 */
async function grantEmployeeView(w: World360, userId: string) {
  const object = HR.objects.find((o) => o.objectCode === PERSONNEL_OBJECT)!;
  const profileId = await w.defineProfile('员工查看', [object as unknown as ObjectPermissionBody], ['TenantBase']);
  await w.grantProfile(userId, profileId);
}

async function withScope(w: World360, userId: string, orgId: string) {
  await w.ok(
    w.enterprise('PUT', `/scopes/${userId}/TenantBase`, {
      ifMatch: 0,
      body: { kind: 'org_range', orgRanges: [{ orgId, includeDescendants: true }] },
    }),
  );
}

type Probe = { name: string; status: number; text: string; queries: number };

/** 造一个确认人账号有效且已授予员工查看权的现场，再按 arrange 改成某种“没有候选”的情形，最后走真实授权器读候选。 */
async function probe(
  name: string,
  label: string,
  arrange: (w: World360, s: Awaited<ReturnType<typeof externalConfirmerScene>>, userId: string) => Promise<unknown>,
  fresh = true,
): Promise<Probe> {
  const w = await world360(testDb().db, label, { access: fullAccess() });
  const s = await externalConfirmerScene(w);
  await s.attach();
  await s.setSuperior(s.personOf(s.P1.id));
  const token = fresh ? await s.inviteToken(s.P1.id) : s.oldToken;
  const account = await accountOf(w, s.M.id);
  await grantEmployeeView(w, account.userId);
  await arrange(w, s, account.userId);
  // 读取走真实授权器（不替身）：同库、另起一个计数的应用实例
  const counter = countStatements(testDb().db);
  const api = tenantApi(counter.db, { clock: () => new Date('2026-10-01T01:00:00Z'), authorize: undefined });
  const before = counter.count();
  const res = await api.request('GET', `${LINK}/confirmation/candidates`, {
    tenant: w.tenantId,
    headers: { 'x-survey360-token': token },
  });
  return { name, status: res.status, text: await res.text(), queries: counter.count() - before };
}

describe('F-648 P2-4 真实授权器：没有候选的各种情形同状态、同原文、同 SQL 条数', () => {
  it('对照：账号有员工查看权且范围覆盖甲部门时，真实授权器给出候选（证明链路是活的，不是空转）', async () => {
    const result = await probe('有范围', 'f648ra', async (w, s, userId) => withScope(w, userId, s.alpha.id));
    expect(result.status, result.text).toBe(200);
    expect(result.text).toContain('同部门P1');
  });

  it('五组：无账号 / 移出租户 / 账号停用 / 晚挂接 / 范围为空', async () => {
    const probes = [
      await probe('无账号', 'f648rb', (w, s) =>
        withTenant(w.db, w.tenantId, (tx) =>
          tx.execute(sql`DELETE FROM permission_user_person_links WHERE employee_id = ${s.M.id}::uuid`),
        ),
      ),
      await probe('移出租户', 'f648rc', async (w, s) => {
        const account = await accountOf(w, s.M.id);
        await revokeMembership(
          w.db,
          { tenantId: w.tenantId, userId: account.userId, expectedRevision: account.membershipRevision },
          cmd(),
        );
      }),
      await probe('账号停用', 'f648rd', async (w, s) => {
        const account = await accountOf(w, s.M.id);
        await setUserStatus(
          w.db,
          { userId: account.userId, status: 'disabled', expectedRevision: account.userRevision },
          cmd(),
        );
      }),
      // 晚挂接：旧链接在挂接之前签发，挂接之后账号有效、有查看权、给了范围——旧链接也不能读到
      await probe('晚挂接', 'f648re', async (w, s, userId) => withScope(w, userId, s.alpha.id), false),
      await probe('范围为空', 'f648rf', async () => undefined),
    ];
    for (const p of probes) {
      expect(p.status, `${p.name}：${p.text}`).toBe(200);
      expect(p.text, p.name).toBe(probes[0]!.text);
    }
    expect(JSON.parse(probes[0]!.text)).toEqual({ items: [] });
    expect(
      probes.map((p) => `${p.name}:${p.queries}`),
      '五组走同一条语句路径：SQL 条数逐组相同',
    ).toEqual(probes.map((p) => `${p.name}:${probes[0]!.queries}`));
  });
});
