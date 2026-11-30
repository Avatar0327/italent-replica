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
  return { x, tenant, user, expiring, overdue, approving, transfers, exits };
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
});
