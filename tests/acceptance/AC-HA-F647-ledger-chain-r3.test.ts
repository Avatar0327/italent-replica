/**
 * F-647 第 3 轮：1.06 合同台账的操作类型沿合同实际经过的变更关系回溯（审查 P2-2）。
 * - 分叉续签：初签 A 先被续签为 R，再对 A 同日变更得到 C；R、C 都以 A 为前驱、版本号都是 2，
 *   台账两行必须是 create（C）/ renew（R），不能按版本号比大小把 C 误标成 renew。
 * - 线性两次续签：create / renew / renew 三行，保持不变。
 * 期望值一律手写；租户今天 = 2026-10-06。
 */
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { AS_OF, reportsWorld, type ReportPage, type ReportsWorld } from './AC-HA-F465a-support.js';

const database = useTestDb();
type Contract = { id: string; revision: number };

describe('AC-HA-F647 1.06 合同台账：分叉续签与线性续签的操作类型', () => {
  let w: ReportsWorld;
  let page: ReportPage;
  const rowsOf = (person: { code: string }) =>
    page.items
      .filter((item) => item.code === person.code)
      .map((r) => ({ operation: r.operation, effectiveDate: r.effectiveDate, endDate: r.endDate }));

  async function renew(employeeId: string, target: Contract, effectiveDate: string, endDate: string) {
    const response = await w.call('POST', '/api/tenant/contracts/commands', {
      ifMatch: target.revision,
      body: {
        mode: 'direct',
        operation: 'renew',
        employeeId,
        targetId: target.id,
        fields: { termType: 'fixed', termMonths: 12, signingDate: effectiveDate, effectiveDate, endDate },
      },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return (await response.json()) as Contract;
  }

  beforeAll(async () => {
    w = await reportsWorld(database().db);
    const { p } = w;
    // 分叉：intern 初签 A → 续签 R（2026-08-01 起）→ 对 A 做同生效日变更 C（A 作废）
    const initial = await w.contract(p.intern.id, { effectiveDate: '2026-02-01', endDate: '2026-07-31' });
    await renew(p.intern.id, initial, '2026-08-01', '2027-07-31');
    const response = await w.call('POST', '/api/tenant/contracts/commands', {
      ifMatch: initial.revision,
      body: {
        mode: 'direct',
        operation: 'change',
        employeeId: p.intern.id,
        targetId: initial.id,
        fields: { effectiveDate: '2026-02-01', endDate: '2026-07-15' },
      },
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);

    // 线性：orgAdj 初签 → 续签 → 再续签
    const first = await w.contract(p.orgAdj.id, { effectiveDate: '2024-06-01', endDate: '2025-05-31' });
    const second = await renew(p.orgAdj.id, first, '2025-06-01', '2026-05-31');
    await renew(p.orgAdj.id, second, '2026-06-01', '2027-05-31');
    page = await w.report('1.06', [`asOf=${AS_OF}`, 'pageSize=200']);
  }, 600_000);

  it('P2-2 分叉续签：先续签再变更初签，两行是 create（变更后的初签）/ renew（续签）', () => {
    expect(rowsOf(w.p.intern)).toEqual([
      { operation: 'create', effectiveDate: '2026-02-01', endDate: '2026-07-15' },
      { operation: 'renew', effectiveDate: '2026-08-01', endDate: '2027-07-31' },
    ]);
  });

  it('线性两次续签：create / renew / renew 三行', () => {
    expect(rowsOf(w.p.orgAdj)).toEqual([
      { operation: 'create', effectiveDate: '2024-06-01', endDate: '2025-05-31' },
      { operation: 'renew', effectiveDate: '2025-06-01', endDate: '2026-05-31' },
      { operation: 'renew', effectiveDate: '2026-06-01', endDate: '2027-05-31' },
    ]);
  });
});
