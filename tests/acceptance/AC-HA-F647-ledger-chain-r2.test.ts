/**
 * F-647 第 2 轮：1.06 合同台账的两类链路缺口（审查 P2-1 / P2-2）。
 * - 连续变更：第二次变更作废中间版本，原版本（第一次变更时已终止）不得重新进入台账。
 * - 变更合同类型后续签：变更沿用签订次数，续签按新类型重新计数，也可能得到同一个次数，
 *   两次签订（初签、续签）仍各占一行，操作类型分别是 create / renew。
 * 期望值一律手写；租户今天 = 2026-10-06。
 */
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { AS_OF, reportsWorld, type ReportPage, type ReportsWorld } from './AC-HA-F465a-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
type Contract = { id: string; revision: number };

describe('AC-HA-F647 1.06 合同台账：连续变更与变更类型后续签', () => {
  let w: ReportsWorld;
  let page: ReportPage;
  const rowsOf = (person: { code: string }) =>
    page.items
      .filter((item) => item.code === person.code)
      .map((r) => ({
        operation: r.operation,
        typeName: r.typeName,
        effectiveDate: r.effectiveDate,
        endDate: r.endDate,
      }));

  async function command(employeeId: string, ifMatch: number, body: Record<string, unknown>) {
    const response = await w.call('POST', '/api/tenant/contracts/commands', {
      ifMatch,
      body: { mode: 'direct', employeeId, ...body },
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return (await response.json()) as Contract;
  }
  const change = (employeeId: string, target: Contract, fields: Record<string, string | number>) =>
    command(employeeId, target.revision, { operation: 'change', targetId: target.id, fields });

  beforeAll(async () => {
    w = await reportsWorld(database().db);
    const { p } = w;
    // P2-1：old 的合同 2026-01-01～2026-12-31，先变更到更晚的生效日（原版本终止），再同生效日改终止日（中间版本作废）
    const first = await change(p.old.id, w.contracts.old, { effectiveDate: '2026-06-01', endDate: '2027-05-31' });
    await change(p.old.id, first, { effectiveDate: '2026-06-01', endDate: '2027-06-30' });

    // P2-2：intern 签订 A 类 → 变更为此前没签过的 B 类（同生效日，原版本作废）→ 续签 B 类
    const type = await w.call('POST', '/api/tenant/contracts/master-data/types', {
      ifMatch: 0,
      body: { code: `F647_${uniqueSuffix()}`, name: '劳务合同' },
    });
    expect(type.status, await type.clone().text()).toBe(201);
    const typeB = (await type.json()) as { id: string };
    const initial = await w.contract(p.intern.id, { effectiveDate: '2026-02-01', endDate: '2026-07-31' });
    const changed = await change(p.intern.id, initial, { typeId: typeB.id, effectiveDate: '2026-02-01' });
    await command(p.intern.id, changed.revision, {
      operation: 'renew',
      targetId: changed.id,
      fields: {
        typeId: typeB.id,
        termType: 'fixed',
        termMonths: 12,
        signingDate: '2026-08-01',
        effectiveDate: '2026-08-01',
        endDate: '2027-07-31',
      },
    });
    page = await w.report('1.06', [`asOf=${AS_OF}`, 'pageSize=200']);
  }, 600_000);

  it('P2-1 连续变更：同一次签订只留最新版本，被替代的原版本不重新进入台账', () => {
    expect(rowsOf(w.p.old)).toEqual([
      { operation: 'create', typeName: '劳动合同', effectiveDate: '2026-06-01', endDate: '2027-06-30' },
    ]);
  });

  it('P2-2 变更类型后续签：初签与续签各一行，操作类型分别是 create / renew', () => {
    expect(rowsOf(w.p.intern)).toEqual([
      { operation: 'create', typeName: '劳务合同', effectiveDate: '2026-02-01', endDate: '2026-07-31' },
      { operation: 'renew', typeName: '劳务合同', effectiveDate: '2026-08-01', endDate: '2027-07-31' },
    ]);
  });

  it('台账总数与本页一致：old 1 + reg 2 + base 1 + intern 2 = 6', () => {
    expect(page.items).toHaveLength(6);
    expect(page.total).toBe(6);
  });
});
