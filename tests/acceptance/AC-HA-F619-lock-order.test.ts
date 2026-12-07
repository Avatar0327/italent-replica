/**
 * AC-HA-F619（F-619 第 2 轮 P2-1）：直接转正 / 直接实习转正携带 placeRegionCode 时，授权读取必须排在员工行锁之后。
 *
 * 屏障（真 PG，普通角色 app_owner）：另一事务持有员工行 → 有权 HR 提交带 fields.placeRegionCode 的转正并排到锁上 →
 * 收回该 HR 的省份编辑权 → 持锁事务放锁（等同回滚，员工 revision 不变）→ 转正必须按收回后的授权 403，
 * 且转正状态、任职版本、业务变更审计、命令台账均不增加。对照组不收回，等完锁后照常成功。
 * 夹具见 support/lock-barrier.ts、support/revocable-rights.ts。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { gateWorld, type GateWorld } from './AC-EXIT-gate-support.js';
import { pg, race, refused, state, type Revoke, type Scenario } from './support/lock-barrier.js';
import './support/exit-gate-enforced.js';
import { revocable, type Request } from './support/revocable-rights.js';
import { tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const BASE = '/api/tenant/employment';
const TODAY = '2026-10-06T01:00:00Z';
const workplace = 'placeRegionCode';
const place = '440000';

/** 只收回省份字段的新增 / 编辑权，对象与其余字段权不动（事务内的调用才生效）。 */
const revokeWorkplace: Revoke = (rights) => {
  rights.deny = (request: Request) =>
    ['object.create', 'object.update'].includes(request.action) && (request.fields ?? []).includes(workplace);
};

function revocableApi(w: GateWorld) {
  const { rights, authorize } = revocable();
  const api = tenantApi(w.db, { authorize, clock: () => new Date(TODAY) });
  const request = (method: string, path: string, options: Parameters<typeof api.request>[2] = {}) =>
    api.request(method, `${BASE}${path}`, { ...w.as, ...options });
  return { rights, request };
}

type Build = (label: string) => Promise<Scenario>;

/** 直接转正：POST /regularizations，单人 + fields.placeRegionCode。 */
const directRegularization: Build = async (label) => {
  const w = await gateWorld(database().db, label);
  const { rights, request } = revocableApi(w);
  const { employee } = await w.hired('合成转正员工', { probation: true });
  const revision = (await w.session.getEmployee(employee.id)).revision;
  return {
    w,
    rights,
    hold: { table: 'employees', id: employee.id },
    send: () =>
      request('POST', '/regularizations', {
        body: {
          mode: 'direct',
          effectiveDate: '2026-10-06',
          probationResult: 'normal',
          items: [{ employeeId: employee.id, revision, fields: { [workplace]: place } }],
        },
      }),
  };
};

/** 直接实习转正：POST /interns/:id/regularize（已走先锁后验权的同单守卫，作回归保护）。 */
const internRegularization: Build = async (label) => {
  const w = await gateWorld(database().db, label);
  const { rights, request } = revocableApi(w);
  const employee = await w.session.employee('合成实习转正员工');
  const hired = await w.session.business(
    employee.id,
    {
      kind: 'hire',
      mode: 'direct',
      effectiveDate: '2026-09-01',
      fields: { departmentId: w.from.id, employType: 'intern' },
    },
    employee.revision,
  );
  expect(hired.status).toBe('effective');
  const revision = (await w.session.getEmployee(employee.id)).revision;
  return {
    w,
    rights,
    hold: { table: 'employees', id: employee.id },
    send: () =>
      request('POST', `/interns/${employee.id}/regularize`, {
        ifMatch: revision,
        body: {
          effectiveDate: '2026-10-06',
          departmentId: w.from.id,
          probation: false,
          fields: { [workplace]: place },
        },
      }),
  };
};

const entries = [
  ['直接转正 POST /regularizations', directRegularization, 200],
  ['直接实习转正 POST /interns/:id/regularize', internRegularization, 201],
] as const;

describe.runIf(pg).each(entries)('AC-HA-F619 %s 等锁期间撤省份编辑权', (_name, build, success) => {
  it('放锁后按收回后的授权拒绝，转正状态 / 任职版本 / 审计 / 台账均不增加', async () => {
    const s = await build(`f619-${uniqueSuffix()}`);
    const before = await state(s.w);
    const r = await race(s, revokeWorkplace);
    expect(r.waited, '请求没有排到锁上，屏障没有生效').toBe(true);
    const text = await r.response.clone().text();
    expect(refused(r.response.status), `等锁期间撤省份编辑权后应 403 / 404，实际 ${r.response.status}：${text}`).toBe(
      true,
    );
    expect(await state(s.w)).toEqual(before);
  });

  it('对照：未撤权，等完锁后照常写入省份', async () => {
    const s = await build(`f619-${uniqueSuffix()}-ok`);
    const before = await state(s.w);
    const r = await race(s, false);
    expect(r.waited, '请求没有排到锁上，屏障没有生效').toBe(true);
    expect(r.response.status, await r.response.clone().text()).toBe(success);
    expect(await state(s.w)).not.toEqual(before);
  });
});
