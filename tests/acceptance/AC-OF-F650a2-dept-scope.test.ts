/**
 * F-650a2 r2b 服务端护栏：前端新建回查确认失败后，若仍带着已移出候选（数据范围缩小）的旧部门、换新命令 ID 再提交，
 * 服务端按数据范围拒绝（offer/service.ts createOffer → requireDepartment），不落库。只加测试，不改后端。
 */
import { randomUUID } from 'node:crypto';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { errorOf, offerRealWorld } from './AC-OF-BE14a-support.js';
import { uniqueSuffix } from './support/unique.js';

const testDb = useTestDb();

describe('AC-OF-F650a2 新建 Offer：部门移出数据范围后的服务端护栏', () => {
  it('旧部门 + 新命令 ID 再提交：404 拒绝，不新增 Offer；换成范围内部门同一载荷可建', async () => {
    const w = await offerRealWorld(testDb().db, 'f650a2-dept-scope');
    const dept = await w.seeder.request('POST', '/api/tenant/org/organizations', {
      user: w.user.id,
      tenant: w.tenant.id,
      ifMatch: 0,
      body: {
        name: `合成部门乙${uniqueSuffix()}`,
        parents: { admin: { parentId: w.tenant.id } },
        establishedOn: '2026-01-01',
      },
    });
    expect(dept.status, await dept.clone().text()).toBe(201);
    const old = ((await dept.json()) as { id: string }).id;
    let revision = 1;
    const scopeTo = async (orgIds: string[]) => {
      const response = await w.seed.api.request('PUT', `/api/tenant/permission/scopes/${w.member.id}/TenantBase`, {
        ...w.seed.asAdmin,
        ifMatch: revision,
        body: { kind: 'org_range', orgRanges: orgIds.map((orgId) => ({ orgId, includeDescendants: false })) },
      });
      expect(response.status, await response.clone().text()).toBe(200);
      revision = ((await response.json()) as { revision: number }).revision;
    };
    await scopeTo([w.department.id, old]);
    await scopeTo([w.department.id]);
    const before = await w.count();
    const body = { entry: 'intern', ...w.internFields(), departmentId: old };
    const retried = await w.real('POST', '', { ifMatch: 0, idempotencyKey: randomUUID(), body });
    expect(retried.status, await retried.clone().text()).toBe(404);
    expect((await errorOf(retried)).code).toBe('NOT_FOUND');
    expect(await w.count()).toBe(before);
    const ok = await w.real('POST', '', { ifMatch: 0, body: { ...body, departmentId: w.department.id } });
    expect(ok.status, await ok.clone().text()).toBe(201);
    expect(await w.count()).toBe(before + 1);
  });
});
