/**
 * F-693 r3 P2-5：确认人的员工范围超限（解析会抛 413）时，外部人员相关的添加不先解析员工范围——
 * 新建不带上级的外部客户、原键原请求重放、引用已存在的外部上级都照常 201。真实授权器（不替身），夹具同 F-648 超限场景。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { fullAccess, world360, type PersonView } from './AC-360-support.js';
import { accountOf, grantEmployeeView } from './support/f648-accounts.js';
import { externalConfirmerScene } from './support/f648-confirmer-scene.js';
import { exceedScopeLimit, withScope } from './support/f648-scope-limit.js';
import { tenantApi } from './support/tenant-api.js';

const testDb = useTestDb();
const NOW = new Date('2026-10-01T01:00:00Z');

/** 确认人的员工范围超限的场景：返回世界、场景与用确认人链接发请求的函数。 */
async function limited(label: string) {
  const w = await world360(testDb().db, label, { access: fullAccess() });
  const s = await externalConfirmerScene(w, {
    weights: { self: 0, superior: 5, peer: 3, subordinate: 2, customer: 1 },
  });
  await s.attach();
  await s.setSuperior(s.personOf(s.P1.id));
  const token = await s.inviteToken(s.P1.id);
  const account = await accountOf(w, s.confirmer.id);
  await grantEmployeeView(w, account.userId);
  await withScope(w, account.userId, s.alpha.id);
  await exceedScopeLimit(w, account.userId);
  const api = tenantApi(testDb().db, { clock: () => NOW, authorize: undefined });
  const post = (body: object, key: string, ifMatch: number) =>
    api.request('POST', '/api/survey360/link/confirmation/appraisers', {
      tenant: w.tenantId,
      headers: { 'x-survey360-token': token },
      ifMatch,
      idempotencyKey: key,
      body: { roleId: w.role('customer'), ...body },
    });
  return { w, s, post };
}

describe('F-693 r3 P2-5 员工范围超限时外部人员免解析范围', () => {
  it('新建外部客户 / 原键重放 / 引用已存在的外部上级都是 201，不是 413', async () => {
    const { w, s, post } = await limited('f693g');
    const customer = await w.ok<PersonView>(
      w.request('POST', '/people', { ifMatch: 0, body: { name: '外部上级', email: 'up-f693g@example.com' } }),
      201,
    );

    const key = crypto.randomUUID();
    const person = { name: '客户甲', email: 'a-f693g@example.com' };
    const first = await post({ person }, key, 1);
    const firstText = await first.text();
    expect(first.status, firstText).toBe(201);

    const replay = await post({ person }, key, 1);
    expect({ status: replay.status, body: await replay.json() }, '原键原请求重放回执一致').toEqual({
      status: 201,
      body: JSON.parse(firstText),
    });

    const withSuperior = await post(
      { person: { name: '客户乙', email: 'b-f693g@example.com', superiorPersonId: customer.id } },
      crypto.randomUUID(),
      2,
    );
    expect(withSuperior.status, await withSuperior.clone().text()).toBe(201);
  }, 120_000);

  it('超限下上级是范围外员工与随机不存在，都是同形 404，不是 413', async () => {
    const { w, s, post } = await limited('f693h');
    const ref = (superiorPersonId: string) =>
      post(
        { person: { name: '客户丙', email: `${crypto.randomUUID()}@example.com`, superiorPersonId } },
        crypto.randomUUID(),
        1,
      );
    const employee = await ref(s.personOf(s.P1.id));
    const missing = await ref(crypto.randomUUID());
    const text = await missing.text();
    expect(missing.status, text).toBe(404);
    expect({ status: employee.status, body: await employee.text() }).toEqual({ status: 404, body: text });
  }, 120_000);
});
