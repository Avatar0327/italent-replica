/**
 * F-544（DEC-962 U11）：6.32「一个月内离职各部门占比」规格口径是正式员工、不含实习生
 * （规格 35 F-431 ②）；后端统一裁剪，概览数字、部门占比与明细同一候选。
 * 6.29 等其他离职组件仍含实习生（内部员工 + 实习生）。期望值是手写的人员 ID 集合。
 */
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { ids } from './AC-HA-13a-support.js';
import { parseCsv } from './AC-HA-roster-support.js';
import { uniqueSuffix } from './support/unique.js';
import { MOVEMENT_BASE as BASE, movementClient, movementWorld, type MovementWorld } from './AC-HA-13b-support.js';

const database = useTestDb();
const AS_OF = 'asOf=2026-10-06';

describe('AC-HA-F544 6.32 不含实习生', () => {
  let w: MovementWorld;
  let c: ReturnType<typeof movementClient>;
  beforeAll(async () => {
    w = await movementWorld(database().db);
    c = movementClient(w.db, w.who);
  }, 600_000);

  it('AC-HA-F544-01 / AC-HA-F547-07 入职 15 天即离职的实习生不计入 6.32，正式员工计入；数字 = 部门占比分母 = 明细', async () => {
    const intern = await w.hire('短期实习生', '2026-09-20', w.E, { employType: 'intern' });
    const regular = await w.hire('短期正式员工', '2026-09-25', w.E);
    await w.leave(intern.id, '2026-10-05', { type: w.T.vol });
    await w.leave(regular.id, '2026-10-04', { type: w.T.vol });
    const { p } = w;
    // 全公司：三十天离职的 m30 + 本例正式员工；实习生不计
    await c.expectCount(BASE, '6.32', ids(p.m30, regular), AS_OF);
    await c.expectCount(BASE, '6.32', ids(regular), AS_OF, w.E.id);
    await c.expectCount(BASE, '6.32', ids(regular), `${AS_OF}&departmentId=${w.E.id}`);
    expect(await c.group('6.32', AS_OF, w.E.id)).toMatchObject({ count: 1, ratio: 0.5 });

    const query = `${AS_OF}&departmentId=${w.E.id}&group=${w.E.id}`;
    const path = `${BASE}/components/6.32`;
    const detail = await c.get(`${path}?${query}`);
    expect(detail.status).toBe(200);
    const { items } = (await detail.json()) as { items: { id: string; employeeId: string; organizationId: string }[] };
    expect(items.map(({ id }) => id)).toEqual([regular.id]);
    const file = await c.get(`${path}/export?${query}`);
    expect(file.status).toBe(200);
    expect(file.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(parseCsv(await file.text())).toEqual([
      ['明细行 ID', '员工 ID', '组织 ID'],
      ...items.map(({ id, employeeId, organizationId }) => [id, employeeId, organizationId]),
    ]);
    // 其他离职组件仍含实习生
    await c.expectCount(BASE, '6.29', ids(intern, regular), `${AS_OF}&departmentId=${w.E.id}`);
  });

  /** 重聘（同一员工新周期）：employType 取新周期的雇佣关系。 */
  async function rehire(employeeId: string, date: string, fields: Record<string, unknown>) {
    await w.x.session.business(
      employeeId,
      { kind: 'rehire', mode: 'direct', effectiveDate: date, fields },
      (await w.x.session.getEmployee(employeeId)).revision,
    );
  }

  it('AC-HA-F544-02 先做正式员工半个月离职、再重聘为实习生半个月离职：6.32 仍计正式员工那一次（实习生离职不挤掉它）', async () => {
    const D = await w.org(`短期重聘部-${uniqueSuffix()}`);
    const person = await w.hire('先正式后实习', '2026-05-01', D);
    await w.leave(person.id, '2026-05-15', { type: w.T.vol });
    await rehire(person.id, '2026-06-01', { departmentId: D.id, employType: 'intern' });
    await w.leave(person.id, '2026-06-15', { type: w.T.vol });
    const scoped = `${AS_OF}&departmentId=${D.id}`;
    // 6.32 先按“离职当次为正式员工”裁剪再取末次：计这个人 1 次；数字 = 部门占比分母 = 明细
    await c.expectCount(BASE, '6.32', ids(person), scoped);
    expect(await c.group('6.32', AS_OF, D.id)).toMatchObject({ count: 1 });
    // 其他离职指标的去重口径不变：6.29 仍每人只计最后一次，一个人
    await c.expectCount(BASE, '6.29', ids(person), scoped);
  });

  it('AC-HA-F544-03 正式员工任期满一个月后离职、重聘为实习生半个月离职：6.32 不计（正式员工那次不算短期）', async () => {
    const D = await w.org(`长期后实习部-${uniqueSuffix()}`);
    const person = await w.hire('长期正式后实习', '2026-01-05', D);
    await w.leave(person.id, '2026-03-31', { type: w.T.vol });
    await rehire(person.id, '2026-06-01', { departmentId: D.id, employType: 'intern' });
    await w.leave(person.id, '2026-06-10', { type: w.T.vol });
    await c.expectCount(BASE, '6.32', [], `${AS_OF}&departmentId=${D.id}`);
  });
});
