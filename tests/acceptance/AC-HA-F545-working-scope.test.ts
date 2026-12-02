/**
 * F-545（DEC-962 U12）：人事看板合同 6 / 8 / 19 与在途 17 / 18 的候选落实整板人员范围（雇佣关系 内部员工 + 实习生）。
 * 外部人员（劳务 / 外包）的合同、调动、离职不进这五个指标；内部员工与实习生照常计入。
 * 每个指标都断言“数字 = 明细总数 = 明细条数 = 手写期望集合”。合同类 6 / 8 期望合同 ID，19 期望申请单 ID，
 * 17 / 18 期望业务单 ID。
 */
import './support/exit-gate-enforced.js';
import { randomUUID } from 'node:crypto';
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { dayAt } from './AC-EXIT-activation-support.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { dashboardClient, type DashboardClient } from './AC-HA-BE12b-support.js';
import { boardClient, CONTRACT_BOARD_BASE } from './AC-HA-13a-support.js';

const database = useTestDb();
const TODAY = '2026-10-06';
type Kind = 'internal' | 'intern' | 'external';
const KINDS: Kind[] = ['internal', 'intern', 'external'];

async function buildWorld() {
  const x = await downstreamWorld(database().db, 'ha-f545-working', TODAY);
  const tenant = x.session.tenant.id;
  const user = x.session.user.id;
  const type = await x.contractType('劳动合同');
  const company = (await (
    await x.contracts('POST', '/master-data/companies', { ifMatch: 0, body: { code: randomUUID(), name: '合成法人' } })
  ).json()) as { id: string };

  /** 按雇佣关系入职；一人一个 kind，名称带 kind 便于排错。 */
  async function join(name: string, kind: Kind) {
    const employee = await x.session.employee(`${name}-${kind}`);
    await x.session.business(
      employee.id,
      {
        kind: 'hire',
        mode: 'direct',
        effectiveDate: '2026-09-01',
        fields: { departmentId: x.from.id, employType: kind },
      },
      employee.revision,
    );
    return employee;
  }
  async function contract(employeeId: string, endDate: string) {
    const response = await x.contracts('POST', '/commands', {
      ifMatch: 0,
      body: {
        operation: 'create',
        mode: 'direct',
        employeeId,
        fields: {
          typeId: type,
          companyId: company.id,
          effectiveDate: '2025-01-01',
          termType: 'fixed',
          termMonths: 12,
          signingDate: '2024-12-20',
          endDate,
        },
      },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return ((await response.json()) as { id: string }).id;
  }
  async function review(employeeId: string, targetId: string) {
    const id = randomUUID();
    await x.sqlRows(sql`INSERT INTO contract_requests(id,tenant_id,employee_id,number,type_id,company_id,term_type,
        effective_date,end_date,signing_count,operation,mode,status,created_by,target_id)
      VALUES (${id}::uuid,${tenant},${employeeId}::uuid,${`REQ-${randomUUID()}`},${type}::uuid,
        ${company.id}::uuid,'fixed','2026-10-27','2027-10-26',2,'renew','application','in_review',${user}::uuid,
        ${targetId}::uuid)`);
    return id;
  }

  const byKind = <T>(make: (kind: Kind) => Promise<T>) =>
    Promise.all(KINDS.map(async (kind) => [kind, await make(kind)] as const)).then((pairs) =>
      Object.fromEntries(pairs),
    ) as Promise<Record<Kind, T>>;

  const expiring = await byKind(async (kind) => {
    const employee = await join('二十天后到期', kind);
    return { employee, id: await contract(employee.id, '2026-10-26') };
  });
  const overdue = await byKind(async (kind) => {
    const employee = await join('昨天已过期', kind);
    return { employee, id: await contract(employee.id, '2026-10-05') };
  });
  const approving = await byKind(async (kind) => {
    const employee = await join('续签审批中', kind);
    const target = await contract(employee.id, '2027-06-30');
    return { employee, id: await review(employee.id, target) };
  });
  const transfers = await byKind(async (kind) => {
    const employee = await join('调动审批中', kind);
    return { employee, id: (await x.transferIn('in_review', '2026-10-20', employee.id)).id };
  });
  const exits = await byKind(async (kind) => {
    const employee = await join('离职审批中', kind);
    return { employee, id: (await x.submittedLeave('2026-10-20', employee.id)).id };
  });
  return { x, tenant, user, join, contract, review, expiring, overdue, approving, transfers, exits };
}
type World = Awaited<ReturnType<typeof buildWorld>>;

describe('F-545 人事看板 合同 / 在途 指标的整板人员范围', () => {
  let w: World;
  let board: DashboardClient;
  beforeAll(async () => {
    w = await buildWorld();
    board = dashboardClient(database().db, { tenant: w.tenant, user: w.user }, { now: () => dayAt(TODAY) });
  }, 300_000);
  const worked = (group: Record<Kind, { id: string }>) => [group.internal.id, group.intern.id];

  it('指标 6：未来 30 天合同到期只计内部员工与实习生，外部人员的劳务合同不计', async () => {
    await board.expectIndicator('contractExpiring30', worked(w.expiring));
  });

  it('指标 8：合同已过期只计内部员工与实习生，外部人员的过期合同不计', async () => {
    await board.expectIndicator('contractOverdue', worked(w.overdue));
  });

  it('指标 19：合同审批中只计内部员工与实习生的申请，外部人员的申请不计', async () => {
    await board.expectIndicator('contractApproving', worked(w.approving));
  });

  it('指标 17：调动中只计内部员工与实习生，外部人员的在途调动不计', async () => {
    await board.expectIndicator('transferInProgress', worked(w.transfers));
  });

  it('指标 18：离职中只计内部员工与实习生，外部人员的在途离职不计', async () => {
    await board.expectIndicator('exitInProgress', worked(w.exits));
  });

  // 雇佣关系取任职时间轴上覆盖看板 asOf 的那一段：开始日当天起算、最后工作日次日止；重聘间隙里没有关系，不借用前后的周期。
  describe('按 asOf 取任职时间轴上的雇佣关系', () => {
    const FIRST_DAY = '2026-09-01';
    const LAST_WORK_DAY = '2026-09-20';
    const REHIRE_DAY = '2026-10-01';
    const dayBefore = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const dayAfter = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

    it('指标 19：开始日之前不计（不借用未来的雇佣关系），开始日当天起计', async () => {
      await board.expectIndicator('contractApproving', [], dayBefore(FIRST_DAY));
      await board.expectIndicator('contractApproving', worked(w.approving), FIRST_DAY);
    });

    it('指标 6 与合同看板 3.1.17 用同一候选：开始日之前都为空，开始日当天起一致', async () => {
      const employee = await w.join('开始日前到期', 'internal');
      const contractId = await w.contract(employee.id, '2026-09-15');
      const admin = boardClient(database().db, { tenant: w.tenant, user: w.user });
      for (const [asOf, expected] of [
        [dayBefore(FIRST_DAY), []],
        [FIRST_DAY, [contractId]],
      ] as const) {
        await board.expectIndicator('contractExpiring30', expected, asOf);
        await admin.expectCount(CONTRACT_BOARD_BASE, '3.1.17', expected, `asOf=${asOf}`);
      }
    });

    it('指标 19：最后工作日当天仍计，次日起（含重聘前的间隙）不计，重聘当天起按新周期（实习生）的雇佣关系再计', async () => {
      const employee = await w.join('先正式后重聘', 'internal');
      const target = await w.contract(employee.id, '2027-06-30');
      const request = await w.review(employee.id, target);
      await w.x.effectiveExit(employee.id, LAST_WORK_DAY);
      const base = worked(w.approving);
      await board.expectIndicator('contractApproving', [...base, request], LAST_WORK_DAY);
      await board.expectIndicator('contractApproving', base, dayAfter(LAST_WORK_DAY));
      await board.expectIndicator('contractApproving', base, dayBefore(REHIRE_DAY));
      // 重聘为实习生的新周期：当天起按新周期的雇佣关系（实习生在口径内）
      await w.x.session.business(
        employee.id,
        {
          kind: 'rehire',
          mode: 'direct',
          effectiveDate: REHIRE_DAY,
          fields: { departmentId: w.x.from.id, employType: 'intern' },
        },
        (await w.x.session.getEmployee(employee.id)).revision,
      );
      await board.expectIndicator('contractApproving', [...base, request], REHIRE_DAY);
    });
  });
});
