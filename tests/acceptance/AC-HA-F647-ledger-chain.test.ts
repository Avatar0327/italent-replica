/**
 * F-647 / DEC-1174②：1.06 合同台账按合同链取现行版本。
 * 变更 / 编辑导入会作废或终止原版本、另插一条新版本；旧口径把新版本排除，原版本又已作废或已终止，
 * 台账于是丢行（生效日不变 → 整行消失；生效日更晚 → 只剩已终止的旧版本）。
 * 现口径：每次实际签订一行，取链上没有变更后继的现行版本，操作类型取该次签订的 create / renew（沿变更关系回溯到签订申请）。
 * 期望值一律手写；租户今天 = 2026-10-06。
 */
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  allow,
  AS_OF,
  CONTRACT_OBJECT,
  reportsWorld,
  type ReportPage,
  type ReportsWorld,
} from './AC-HA-F465a-support.js';

const database = useTestDb();
type Contract = { id: string; revision: number };
const sorted = (values: readonly string[]) => [...values].sort();

describe('AC-HA-F647 1.06 合同台账：变更 / 编辑导入后按合同链取现行版本', () => {
  let w: ReportsWorld;
  let before: ReportPage;
  let after: ReportPage;
  let other: ReportsWorld;
  let oct1Contract: Contract & { number: string };
  let orgAdjContract: Contract & { number: string };
  const rowsOf = (page: ReportPage, person: { code: string }) => page.items.filter((item) => item.code === person.code);

  async function post(path: string, ifMatch: number, body: unknown) {
    const response = await w.call('POST', path, { ifMatch, body });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return (await response.json()) as Contract;
  }
  const change = (employeeId: string, target: Contract, fields: Record<string, string>) =>
    post('/api/tenant/contracts/commands', target.revision, {
      operation: 'change',
      mode: 'direct',
      employeeId,
      targetId: target.id,
      fields,
    });
  const terminate = (employeeId: string, target: Contract, actualTerminationDate: string) =>
    post('/api/tenant/contracts/commands', target.revision, {
      operation: 'terminate',
      mode: 'direct',
      employeeId,
      targetId: target.id,
      fields: { actualTerminationDate },
    });
  /** 编辑导入（DEC-167）：原合同作废，新版本带 edit 申请。 */
  async function editImport(employeeId: string, target: Contract & { number: string }, fields: Record<string, string>) {
    const response = await w.call('POST', '/api/tenant/contracts/imports', {
      ifMatch: 0,
      body: {
        mode: 'edit',
        rows: [{ employeeId, revision: target.revision, fields: { number: target.number, ...fields } }],
      },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    return ((await response.json()) as { items: Contract[] }).items[0]!;
  }

  beforeAll(async () => {
    w = await reportsWorld(database().db);
    other = await reportsWorld(database().db); // 另一个租户的同形夹具，用来证明台账不串租户
    const { p } = w;
    // 未变更的两份合同：变更前后台账行必须逐字段一致
    const fresh = { effectiveDate: '2026-10-01', endDate: '2027-09-30' };
    oct1Contract = (await w.contract(p.oct1.id, fresh)) as Contract & { number: string };
    orgAdjContract = (await w.contract(p.orgAdj.id, {
      effectiveDate: '2025-06-01',
      endDate: '2027-05-31',
    })) as Contract & { number: string };
    // 实习生：签订 → 生效日更晚的变更 → 终止
    const internFirst = await w.contract(p.intern.id, { effectiveDate: '2026-02-01', endDate: '2027-01-31' });
    before = await w.report('1.06', [`asOf=${AS_OF}`, 'pageSize=200']);

    // old：生效日不变的变更（原版本作废）
    await change(p.old.id, w.contracts.old, { effectiveDate: '2026-01-01', endDate: '2026-11-30' });
    // reg：续签链上的当前合同做生效日更晚的变更（原版本终止）
    await change(p.reg.id, w.contracts.regRenewed, { effectiveDate: '2026-06-01', endDate: '2027-05-31' });
    // base：编辑导入（原版本作废）
    await editImport(p.base.id, w.contracts.base as Contract & { number: string }, { endDate: '2027-12-31' });
    // intern：先做生效日更晚的变更，再终止现行版本
    const internChanged = await change(p.intern.id, internFirst, {
      effectiveDate: '2026-05-01',
      endDate: '2027-04-30',
    });
    await terminate(p.intern.id, internChanged, '2026-09-30');
    after = await w.report('1.06', [`asOf=${AS_OF}`, 'pageSize=200']);
  }, 600_000);

  it('生效日不变的变更：原版本已作废，台账仍有这一份合同，取变更后的现行版本', () => {
    const rows = rowsOf(after, w.p.old);
    expect(rows.map((r) => ({ operation: r.operation, effectiveDate: r.effectiveDate, endDate: r.endDate }))).toEqual([
      { operation: 'create', effectiveDate: '2026-01-01', endDate: '2026-11-30' },
    ]);
  });

  it('生效日更晚的变更：不再只剩已终止旧版本；续签链上的两次签订各一行，续签不被吞掉', () => {
    const rows = rowsOf(after, w.p.reg);
    expect(rows.map((r) => ({ operation: r.operation, effectiveDate: r.effectiveDate, endDate: r.endDate }))).toEqual([
      { operation: 'create', effectiveDate: '2025-02-01', endDate: '2026-01-31' },
      { operation: 'renew', effectiveDate: '2026-06-01', endDate: '2027-05-31' },
    ]);
  });

  it('编辑导入产生的新版本：原版本已作废，台账取编辑后的版本，操作类型仍是原签订的 create', () => {
    const rows = rowsOf(after, w.p.base);
    expect(rows.map((r) => ({ operation: r.operation, effectiveDate: r.effectiveDate, endDate: r.endDate }))).toEqual([
      { operation: 'create', effectiveDate: '2026-09-01', endDate: '2027-12-31' },
    ]);
  });

  it('已终止合同：变更后再终止，仍是一行，取现行版本并带实际终止日', () => {
    const rows = rowsOf(after, w.p.intern);
    expect(
      rows.map((r) => ({ operation: r.operation, effectiveDate: r.effectiveDate, actual: r.actualTerminationDate })),
    ).toEqual([{ operation: 'create', effectiveDate: '2026-05-01', actual: '2026-09-30' }]);
  });

  it('台账行数 = 签订次数：old 1 + reg 2 + base 1 + intern 1 + 两份未变更合同 = 7，total 与本页一致', () => {
    expect(after.items).toHaveLength(7);
    expect(after.total).toBe(7);
  });

  it('回归对照：未变更合同的台账行与手写的旧口径整行一致（变更前后各核一次，字段任一回退都会失败）', () => {
    // 期望值按夹具入参手写（旧口径对未变更合同的输出），不取自新查询
    const expected = (
      person: { id: string; code: string },
      number: string,
      name: string,
      dates: Record<string, string>,
    ) => ({
      employeeId: person.id,
      employeeName: name,
      code: person.code,
      number,
      typeName: '劳动合同',
      companyName: '合成法人公司',
      operation: 'create',
      termType: 'fixed',
      termMonths: 12,
      actualTerminationDate: null,
      ...dates,
    });
    const oct1 = expected(w.p.oct1, oct1Contract.number, '十月一日入职', {
      signingDate: '2026-10-01',
      effectiveDate: '2026-10-01',
      endDate: '2027-09-30',
    });
    const orgAdj = expected(w.p.orgAdj, orgAdjContract.number, '组织调整', {
      signingDate: '2025-06-01',
      effectiveDate: '2025-06-01',
      endDate: '2027-05-31',
    });
    for (const page of [before, after]) {
      expect(rowsOf(page, w.p.oct1)).toEqual([oct1]);
      expect(rowsOf(page, w.p.orgAdj)).toEqual([orgAdj]);
    }
  });

  it('分页：数据范围与总数同谓词，第二页不丢行也不重复', async () => {
    const first = await w.report('1.06', [`asOf=${AS_OF}`, 'pageSize=4', 'page=1']);
    const second = await w.report('1.06', [`asOf=${AS_OF}`, 'pageSize=4', 'page=2']);
    expect(first.total).toBe(7);
    expect(second.total).toBe(7);
    const numbers = [...first.items, ...second.items].map((r) => `${r.code}:${r.effectiveDate}`);
    expect(new Set(numbers).size).toBe(7);
  });

  it('越权：数据范围只含 old / reg 时只见这两人的 3 行；范围为空 fail-closed', async () => {
    const scoped = w.restricted(allow, { personIds: [w.p.old.id, w.p.reg.id] });
    const page = await w.report('1.06', [`asOf=${AS_OF}`, 'pageSize=200'], scoped);
    expect(sorted(page.items.map((r) => `${r.code}:${r.operation}`))).toEqual(
      sorted([`${w.p.old.code}:create`, `${w.p.reg.code}:create`, `${w.p.reg.code}:renew`]),
    );
    expect(page.total).toBe(3);
    const empty = w.restricted(allow, { personIds: [] });
    const none = await empty(w.reportPath('1.06', `asOf=${AS_OF}`));
    expect(none.status).toBe(200);
    expect(((await none.json()) as ReportPage).total).toBe(0);
  });

  it('越权：缺合同对象查看权 → 403；无合同编号 / 终止日期字段权 → 这两列在现行版本行里同样缺席', async () => {
    const noContract = w.restricted((request) => request.resource !== CONTRACT_OBJECT);
    expect((await noContract(w.reportPath('1.06'))).status).toBe(403);
    const blind = w.restricted(allow, { hidden: { [CONTRACT_OBJECT]: ['number', 'endDate'] } });
    const page = await w.report('1.06', [`asOf=${AS_OF}`, 'pageSize=200'], blind);
    expect(page.total).toBe(7);
    for (const item of page.items) {
      expect(item).not.toHaveProperty('number');
      expect(item).not.toHaveProperty('endDate');
    }
  });

  it('租户隔离：另一租户同形夹具的变更不进本租户台账，本租户仍是 7 行，另一租户的终止日只落在它自己的台账里', async () => {
    const { p } = other;
    const response = await other.call('POST', '/api/tenant/contracts/commands', {
      ifMatch: other.contracts.old.revision,
      body: {
        operation: 'change',
        mode: 'direct',
        employeeId: p.old.id,
        targetId: other.contracts.old.id,
        fields: { effectiveDate: '2026-01-01', endDate: '2026-10-31' },
      },
    });
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    const mine = await w.report('1.06', [`asOf=${AS_OF}`, 'pageSize=200']);
    expect(mine.total).toBe(7);
    expect(rowsOf(mine, w.p.old).map((r) => r.endDate)).toEqual(['2026-11-30']);
    const theirs = await other.report('1.06', [`asOf=${AS_OF}`, 'pageSize=200']);
    expect(rowsOf(theirs, p.old).map((r) => r.endDate)).toEqual(['2026-10-31']);
  });
});
