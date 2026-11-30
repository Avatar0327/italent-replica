/**
 * F-549（DEC-1031 ②）B48 人事看板日期区间：参数 from / to。
 * 口径（00 回执）：时点指标取区间末日 to；窗口指标以 to 为 asOf，窗口起点改为 from；
 * 没有 from 时与 asOf 行为完全一致（原“本年 / 本月”窗口），asOf 与 to 同给且不一致 → 400。
 * 期望值全部手写员工 ID 集合；数字 = 明细总数 = 明细条数（同一入口），导出 CSV 与明细同一集合。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { beforeAll, describe, expect, it } from 'vitest';
import { dayAt } from './AC-EXIT-activation-support.js';
import { retirementWorld } from './AC-RT-support.js';
import {
  DASHBOARD_BASE,
  dashboardClient,
  sorted,
  type DashboardClient,
  type IndicatorCode,
} from './AC-HA-BE12b-support.js';
import { parseCsv, stripBom } from './AC-HA-roster-support.js';

const database = useTestDb();
const TODAY = '2026-10-06';

async function buildWorld() {
  const db = database().db;
  const x = await retirementWorld(db, 'ha-f549', TODAY);
  const old = await x.session.org('早期部门', { establishedOn: '2020-01-01' });
  async function join(name: string, date: string) {
    const employee = await x.session.employee(name);
    const dept = date < '2026-01-01' ? old : x.from;
    await x.session.business(
      employee.id,
      { kind: 'hire', mode: 'direct', effectiveDate: date, fields: { departmentId: dept.id, employType: 'internal' } },
      employee.revision,
    );
    return employee;
  }
  const f = {
    base: x.employee, // 夹具自带：2026-09-01 入职
    jan: await join('一月入职', '2026-01-15'),
    sep: await join('九月入职', '2026-09-10'),
    oct: await join('十月入职', '2026-10-02'),
    y25: await join('去年入职', '2025-06-01'),
    leaveMar: await join('三月离职', '2025-03-01'),
    leaveAug: await join('八月离职', '2025-04-01'),
  };
  await x.effectiveExit(f.leaveMar.id, '2026-03-10');
  await x.effectiveExit(f.leaveAug.id, '2026-08-20');
  return { x, f, tenant: x.session.tenant.id, user: x.session.user.id, db };
}
type World = Awaited<ReturnType<typeof buildWorld>>;

describe('F-549 B48 日期区间（from / to）', () => {
  let w: World;
  let board: DashboardClient;
  beforeAll(async () => {
    w = await buildWorld();
    board = dashboardClient(w.db, { tenant: w.tenant, user: w.user }, { now: () => dayAt(TODAY) });
  }, 600_000);

  const ids = (...employees: { id: string }[]) => employees.map((employee) => employee.id);
  /** 数字 = 明细总数 = 明细条数 = 期望集合；全部带同一段区间参数。 */
  async function expectRange(code: IndicatorCode, range: string, expected: readonly string[]) {
    const overview = await board.get(`${DASHBOARD_BASE}?${range}`);
    expect(overview.status, await overview.clone().text()).toBe(200);
    const row = ((await overview.json()) as { indicators: { code: string; value: number }[] }).indicators.find(
      (item) => item.code === code,
    )!;
    const response = await board.get(`${DASHBOARD_BASE}/indicators/${code}?${range}&page=1&pageSize=100`);
    expect(response.status, await response.clone().text()).toBe(200);
    const detail = (await response.json()) as { total: number; items: { id: string }[] };
    expect({ value: row.value, total: detail.total, count: detail.items.length }, `${code} ${range}`).toEqual({
      value: expected.length,
      total: expected.length,
      count: expected.length,
    });
    expect(sorted(detail.items.map((item) => item.id)), `${code} ${range} 明细`).toEqual(sorted(expected));
  }

  it('窗口指标：from 把“本年入职”的起点改到 from，终点是 to（原窗口 = 年初 .. asOf 不变）', async () => {
    const { f } = w;
    await expectRange('entriesThisYear', `asOf=${TODAY}`, ids(f.base, f.jan, f.sep, f.oct));
    await expectRange('entriesThisYear', `from=2025-01-01&to=${TODAY}`, [
      // 2025 年入职的两位后来离职的也计入（本年入职不看后来是否离职）
      ...ids(f.base, f.jan, f.sep, f.oct, f.y25, f.leaveMar, f.leaveAug),
    ]);
    await expectRange('entriesThisYear', `from=2026-09-05&to=${TODAY}`, ids(f.sep, f.oct));
    await expectRange('entriesThisYear', 'from=2026-09-05&to=2026-09-30', ids(f.sep));
  });

  it('窗口指标：本月入职 / 本年离职 / 本月离职也按 [from, to] 取数', async () => {
    const { f } = w;
    await expectRange('entriesThisMonth', `from=2026-09-01&to=${TODAY}`, ids(f.base, f.sep, f.oct));
    await expectRange('leavesThisYear', `asOf=${TODAY}`, ids(f.leaveMar, f.leaveAug));
    await expectRange('leavesThisYear', `from=2026-08-01&to=${TODAY}`, ids(f.leaveAug));
    await expectRange('leavesThisMonth', `from=2026-03-01&to=2026-03-31`, ids(f.leaveMar));
  });

  it('时点指标取 to：to 之后才入职 / 才离职的人不在“在职员工”里，响应 asOf 回显 to 并回显 from', async () => {
    const { f } = w;
    // 2026-09-15：十月入职的人还没入职，八月离职的人（8-20 离职）已不在职
    const response = await board.get(`${DASHBOARD_BASE}?from=2026-09-01&to=2026-09-15`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { asOf: string; from?: string };
    expect(body).toMatchObject({ asOf: '2026-09-15', from: '2026-09-01' });
    await expectRange('regularEmployees', 'from=2026-09-01&to=2026-09-15', [...ids(f.base, f.jan, f.sep, f.y25)]);
    await expectRange('regularEmployees', `from=2026-09-01&to=${TODAY}`, [...ids(f.base, f.jan, f.sep, f.oct, f.y25)]);
  });

  it('只给 to（不给 from）等同 asOf=to；明细 / 导出也回显区间，导出 CSV 与明细同一集合', async () => {
    const { f } = w;
    await expectRange('entriesThisYear', 'to=2026-09-15', ids(f.base, f.jan, f.sep));
    const detail = await board.get(`${DASHBOARD_BASE}/indicators/entriesThisYear?from=2026-09-05&to=${TODAY}`);
    expect(await detail.json()).toMatchObject({ asOf: TODAY, from: '2026-09-05', total: 2 });
    const exported = await board.get(`${DASHBOARD_BASE}/indicators/entriesThisYear/export?from=2026-09-05&to=${TODAY}`);
    expect(exported.status, await exported.clone().text()).toBe(200);
    const lines = parseCsv(stripBom(await exported.text())).filter((line) => line.some(Boolean));
    expect(lines.length - 1).toBe(2);
  });

  it('非法区间一律 400：from 晚于 to、日期非法、asOf 与 to 同给且不一致、重复参数', async () => {
    for (const query of [
      'from=2026-10-07&to=2026-10-06',
      'from=2026-13-01&to=2026-10-06',
      'from=2026-09-01&to=2026-02-30',
      'from=2026-09-01&to=bad',
      `asOf=2026-09-30&from=2026-09-01&to=${TODAY}`,
      'from=2026-09-01&from=2026-09-02&to=2026-10-06',
    ]) {
      for (const path of [
        `${DASHBOARD_BASE}?${query}`,
        `${DASHBOARD_BASE}/indicators/entriesThisYear?${query}`,
        `${DASHBOARD_BASE}/indicators/entriesThisYear/export?${query}`,
      ]) {
        const response = await board.get(path);
        expect(response.status, `${path} ${await response.clone().text()}`).toBe(400);
      }
    }
    // asOf 与 to 相同则放行
    const same = await board.get(`${DASHBOARD_BASE}?asOf=${TODAY}&from=2026-09-01&to=${TODAY}`);
    expect(same.status).toBe(200);
  });

  it('只给 from 不给 to：以 asOf（缺省租户今天）为末日；from 晚于该末日 → 400', async () => {
    const { f } = w;
    await expectRange('entriesThisYear', 'from=2026-09-05', ids(f.sep, f.oct));
    const late = await board.get(`${DASHBOARD_BASE}?from=2026-10-07`);
    expect(late.status).toBe(400);
  });
});
