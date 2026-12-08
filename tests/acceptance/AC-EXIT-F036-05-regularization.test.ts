/**
 * AC-EXIT-F036-05（F-641 第 2 轮，DEC-1157 选项 Z）：已接受的披露例外——隐藏在途转正令步骤 0b 保持 DEC-725 阻断。
 * 同一受限审批人、同一迟到离职，两份夹具只差“有 / 无一条他看不见的在途实习转正”（计划日 10-07，晚于最后工作日、早于顺延后的 10-09）：
 *  · 有隐藏转正：离职停在 approved、失败码 EXIT_REGULARIZATION_IN_FLIGHT、任职记录 / 转正申请 / 落地类审计零写入；
 *  · 无隐藏转正：离职 effective；
 *  · 其余受限读者看得见的出口（审批回执、通用详情、离职详情含 effects 与冻结视图、待办）除“状态与落地后果”外逐字一致，
 *    且有隐藏转正那份的任何出口都不出现转正的编号、部门、计划日与种类。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { sql, withTenant } from '@italent/db';
import { describe, expect, it } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { inFlightRegularization, lateLeaveScene, stripIds } from './AC-EXIT-F036-05-support.js';
import { setExitTermination, UNTICKED_REGULARIZATIONS } from './support/exit-termination.js';

const database = useTestDb();
type Scene = Awaited<ReturnType<typeof lateLeaveScene>>;

const scene = async (withRegularization: boolean) => {
  const x = await lateLeaveScene(database().db, 'f641g', 'none');
  x.restrict();
  await setExitTermination(x.w.db, x.w.tenant.id, x.w.hr.id, UNTICKED_REGULARIZATIONS);
  return { x, reg: withRegularization ? await inFlightRegularization(x, 'hidden') : undefined };
};

/** 受限审批人批准后能看到的全部公开出口。 */
const outputs = async (x: Scene) => {
  const approval = await x.approve();
  return {
    approval,
    business: await x.business(),
    reads: await x.reads(),
    todos: await x.w.todos(x.ids.outHead),
  };
};

/** 两套夹具各自的随机标识、编号换成占位后再比较。 */
const normalized = (x: Scene, value: unknown) => {
  const text = Object.entries(x.ids).reduce(
    (json, [name, id]) => json.split(id).join(`<${name}>`),
    JSON.stringify(value),
  );
  return stripIds(JSON.parse(text.replace(/APV_[0-9a-f]{32}/g, '<code>')));
};

const flatten = (value: unknown, path = ''): [string, unknown][] =>
  value && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, child]) => flatten(child, `${path}.${key}`))
    : [[path, value]];

/** 已接受的差异：离职停在 approved 还是落地为 effective 本身，以及落地才会产生的后果（任职记录、生效事件与生效阶段效果）。 */
const ACCEPTED = [
  /^\.business\.(status|effectiveDate|activation|record|fields\.employType)/,
  /^\.reads\.generic\.body\.(status|activation|record)/,
  /^\.reads\.exit\.body\.(status|activation|events\.3|effects\.1)/,
];

const rowsOfTenant = <T>(x: Scene, statement: ReturnType<typeof sql>) =>
  withTenant(x.w.db, x.w.tenant.id, async (tx) => rowsOf<T>(await tx.execute(statement)));

/** 落地才会写的审计动作；失败回执不得产生其中任何一条。 */
const LANDING_AUDIT = ['employment.exit.effective', 'employment.leave.rescheduled', 'employment.record.create'];
const writes = async (x: Scene, regularizationId: string) => ({
  records: await rowsOfTenant<{ n: number }>(
    x,
    sql`SELECT count(*)::int AS n FROM employment_records WHERE tenant_id=${x.w.tenant.id}
      AND employee_id=${x.ids.employee}::uuid`,
  ),
  regularization: await rowsOfTenant<{ version: number; state: string }>(
    x,
    sql`SELECT p.version_no AS version, s.state FROM employment_payload_versions p
      JOIN employment_state_events s ON s.tenant_id=p.tenant_id AND s.business_id=p.business_id
      WHERE p.tenant_id=${x.w.tenant.id} AND p.business_id=${regularizationId}::uuid ORDER BY s.event_no`,
  ),
  landingAudit: await rowsOfTenant<{ action: string; n: number }>(
    x,
    sql`SELECT action, count(*)::int AS n FROM audit_events WHERE tenant_id=${x.w.tenant.id}
      AND (scope_employee_id=${x.ids.employee}::uuid OR object_id=${x.ids.leave})
      AND (action = ANY(${`{${LANDING_AUDIT.join(',')},employment.business.state.effective}`}::text[]))
      GROUP BY action ORDER BY action`,
  ),
  state: await x.state(),
});

describe('AC-EXIT-F036-05 已接受的披露例外（DEC-1157 Z）：隐藏在途转正令步骤 0b 阻断', () => {
  it('有隐藏转正：离职 approved、失败码 EXIT_REGULARIZATION_IN_FLIGHT，任职记录 / 转正申请 / 落地类审计零写入', async () => {
    const { x, reg } = await scene(true);
    expect((await x.read(`/api/tenant/employment/businesses/${reg!.id}`)).status).toBe(404);
    const before = await writes(x, reg!.id);
    const { approval, business } = await outputs(x);
    expect(approval.status).toBe(200);
    expect(business).toMatchObject({
      status: 'approved',
      activation: { status: 'failed', failureCount: 1, failureReason: 'EXIT_REGULARIZATION_IN_FLIGHT' },
    });
    expect((await x.failures()).map(({ trigger, outcome, reason }) => ({ trigger, outcome, reason }))).toEqual([
      { trigger: 'approval', outcome: 'failed', reason: 'EXIT_REGULARIZATION_IN_FLIGHT' },
    ]);
    expect(await writes(x, reg!.id)).toEqual(before);
    expect(before.regularization).toEqual([{ version: 1, state: 'in_review' }]);
  });

  it('无隐藏转正：同一审批人批准同一迟到离职，立即 effective', async () => {
    const { x } = await scene(false);
    const { business } = await outputs(x);
    expect(business).toMatchObject({ status: 'effective', activation: null });
    expect(await x.failures()).toEqual([]);
  });

  it('成对对拍：除“状态与落地后果”外，审批回执、通用详情、离职详情（含 effects 与冻结视图）、待办逐字一致', async () => {
    const clean = await scene(false);
    const hidden = await scene(true);
    const expected = normalized(clean.x, await outputs(clean.x));
    const actual = normalized(hidden.x, await outputs(hidden.x));
    const actualPaths = new Map(flatten(actual));
    const unaccepted = [...new Set([...flatten(expected).map(([path]) => path), ...actualPaths.keys()])]
      .filter((path) => !ACCEPTED.some((accepted) => accepted.test(path)))
      .filter((path) => JSON.stringify(new Map(flatten(expected)).get(path)) !== JSON.stringify(actualPaths.get(path)));
    expect(unaccepted, '除已接受的状态与落地后果外，不应有任何出口不同').toEqual([]);
    // 对拍确有覆盖：被允许的差异正是 effective ↔ approved，而不是整段被放过
    expect(flatten(expected)).toContainEqual(['.reads.exit.body.status', 'effective']);
    expect(flatten(actual)).toContainEqual(['.reads.exit.body.status', 'approved']);
    expect(flatten(actual)).toContainEqual(['.reads.exit.body.effects.0.kind', 'establishment_pre_released']);
  });

  it('有隐藏转正那份的任何出口都不出现转正的编号、部门、计划日与种类（只有失败码这一处可区分）', async () => {
    const { x, reg } = await scene(true);
    const text = JSON.stringify(await outputs(x)).replaceAll('EXIT_REGULARIZATION_IN_FLIGHT', '<code>');
    expect(text).not.toContain(reg!.id);
    expect(text).not.toContain(reg!.department);
    expect(text).not.toContain('2026-10-07');
    expect(text).not.toMatch(/regulariz|转正/i);
    expect(text).not.toContain('hiddenCount');
  });
});
