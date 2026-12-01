/**
 * F-361① S2 第 4 轮 AC-EMP-F361-07e（DEC-1016、设计 §2.3）：循环汇报实名路径的人员范围，
 * 要按员工详情**取数前**的范围复核（按最新任职快照判，同 `requireEmployeeInScope`），而不只看详情取数函数。
 * 夹具：经 PATCH 把路径上的经理（乙）当前任职部门从 C 改到 B；HR 的员工详情范围只含 A、C。
 * 此时员工详情对乙返回 404（最新快照在 B），删除调入 B 记录的 400 信封也不得含乙的姓名与成环日期。
 */
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it, vi } from 'vitest';
import { asApi } from './AC-EMP-F361-support.js';
import type { RecordWorld } from './AC-EMP-F361-support.js';
import { cycleWorld, errorOf, scopeOf, SECRET_MANAGER } from './AC-EMP-F361-disclosure-support.js';
import { controlledApi, type ControlledGrants } from './AC-LNK-support.js';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const database = useTestDb();
const ASOF = '2026-10-01';
const EMPLOYEE = MODULE_OBJECTS.employee.code;
const operator = (w: RecordWorld, grants: ControlledGrants) =>
  controlledApi(w.db, w.as.tenant, w.as.user, grants, '2026-10-01T01:00:00Z');

async function movedManagerWorld(label: string) {
  const world = await cycleWorld(database().db, label);
  await world.patch(world.yiTransfer.id, { departmentId: world.w.b.id });
  return world;
}

describe('循环汇报路径人员：员工详情范围按最新任职快照复核', () => {
  it('经理经 PATCH 调到范围外部门后详情 404：删除 400 只给通用 REPORTING_CYCLE，不含姓名与成环日期', async () => {
    const { w, yi } = await movedManagerWorld('f361-07e-snapshot-out');
    const grants: ControlledGrants = { scopes: { [EMPLOYEE]: scopeOf(w.as.tenant, ASOF, w.a.id, w.c.id) } };
    const detail = await operator(w, grants)('GET', `/api/tenant/employment/employees/${yi.id}`);
    expect(detail.status).toBe(404);

    const error = await errorOf(await w.removeRecord(w.toB.id, {}, asApi(operator(w, grants))));
    expect(error.status).toBe(400);
    expect(error.details).toEqual({
      reason: 'REPORTING_CYCLE',
      fields: { directManagerId: '直线经理会形成循环汇报' },
    });
    expect(error.text).not.toContain(SECRET_MANAGER);
    expect(error.text).not.toContain('2026-09-15');
  });

  it('正对照：员工详情范围含 A、B、C，乙详情 200：给出含姓名的完整路径', async () => {
    const { w, yi } = await movedManagerWorld('f361-07e-snapshot-in');
    const grants: ControlledGrants = { scopes: { [EMPLOYEE]: scopeOf(w.as.tenant, ASOF, w.a.id, w.b.id, w.c.id) } };
    const detail = await operator(w, grants)('GET', `/api/tenant/employment/employees/${yi.id}`);
    expect(detail.status).toBe(200);

    const error = await errorOf(await w.removeRecord(w.toB.id, {}, asApi(operator(w, grants))));
    expect(error.status).toBe(400);
    expect(error.details).toMatchObject({ reason: 'REPORTING_CYCLE' });
    expect(error.text).toContain(SECRET_MANAGER);
  });
});
