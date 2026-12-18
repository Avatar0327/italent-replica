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

/**
 * 受限审批人批准后能看到的全部公开出口：审批回执、通用详情（业务读取）、离职详情、审批待办、生效待办。
 * 全部走同一个受限身份、同一个授权器（x.read 与 x.activationTodos 共用 scene() 里的 restrict）；
 * 审批待办也经同一入口读，不再用默认放行的 w.todos。全范围 HR 的读取另列在 hrView() 里，不混进对拍。
 */
const outputs = async (x: Scene) => {
  const approval = await x.approve();
  const reads = await x.reads();
  return {
    approval,
    reads,
    todos: await x.read('/api/tenant/approval/todos'),
    activationTodos: await x.activationTodos(),
  };
};

/** 全范围 HR（默认放行的授权器）看到的业务详情：只用来确认失败 / 落地的真实结果，不参与受限读者的对拍。 */
const hrView = async (x: Scene) => ({ business: await x.business() });

/** 两套夹具各自的随机标识、编号换成占位后再比较。 */
const normalized = (x: Scene, value: unknown): Json => {
  const text = Object.entries(x.ids).reduce(
    (json, [name, id]) => json.split(id).join(`<${name}>`),
    JSON.stringify(value),
  );
  return stripIds(JSON.parse(text.replace(/APV_[0-9a-f]{32}/g, '<code>'))) as Json;
};

const flatten = (value: unknown, path = ''): [string, unknown][] =>
  value && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, child]) => flatten(child, `${path}.${key}`))
    : [[path, value]];

// 对拍的响应体是任意形状的 JSON，逐路径改写
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

/**
 * 已接受的差异，逐字段写明取值：离职停在 approved（生效日仍是顺延前的计划日），而不是落地为 effective——
 * 落地才有的任职记录、生效事件、生效阶段效果随之缺席；失败状态按 EXIT_REGULARIZATION_IN_FLIGHT 一种码，三处出口一致。
 * 由“无隐藏转正”的出口按这张表改写出期望，再与“有隐藏转正”的出口整体比较——表外任何字段（含名称、备注）不同都会红。
 */
function expectedWhenBlocked(clean: Json): Json {
  const expected = structuredClone(clean);
  const failure = { status: 'failed', failureCount: 1, failureReason: 'EXIT_REGULARIZATION_IN_FLIGHT' };
  const live = { blockedByBusinessId: null, lastAttemptAt: '<time>' };
  Object.assign(expected.reads.generic.body, { status: 'approved' });
  expected.reads.generic.body.activation = { ...failure, ...live };
  Object.assign(expected.reads.exit.body, { status: 'approved' });
  expected.reads.exit.body.activation = { status: 'failed', reason: failure.failureReason, blockedByBusinessId: null };
  expected.reads.exit.body.events.splice(3, 1);
  expected.reads.exit.body.effects.splice(1, 1);
  expected.activationTodos.body.items = [
    {
      id: '<leave>',
      employeeId: '<employee>',
      kind: 'leave',
      effectiveDate: '2026-10-06',
      activation: { ...failure, ...live },
    },
  ];
  return expected;
}

/** 与期望不同的路径（含期望里没有而实际多出来的字段）。 */
const mismatches = (expected: unknown, actual: unknown) => {
  const want = new Map(flatten(expected));
  const got = new Map(flatten(actual));
  return [...new Set([...want.keys(), ...got.keys()])].filter(
    (path) => JSON.stringify(want.get(path)) !== JSON.stringify(got.get(path)),
  );
};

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
    const { approval, reads } = await outputs(x);
    const business = reads.generic.body;
    expect(approval.status).toBe(200);
    // 受限读者读到的业务详情与全范围 HR 读到的，在失败状态上一致
    const failed = {
      status: 'approved',
      activation: { status: 'failed', failureCount: 1, failureReason: 'EXIT_REGULARIZATION_IN_FLIGHT' },
    };
    expect(business).toMatchObject(failed);
    expect((await hrView(x)).business).toMatchObject(failed);
    expect((await x.failures()).map(({ trigger, outcome, reason }) => ({ trigger, outcome, reason }))).toEqual([
      { trigger: 'approval', outcome: 'failed', reason: 'EXIT_REGULARIZATION_IN_FLIGHT' },
    ]);
    expect(await writes(x, reg!.id)).toEqual(before);
    expect(before.regularization).toEqual([{ version: 1, state: 'in_review' }]);
  });

  it('无隐藏转正：同一审批人批准同一迟到离职，立即 effective', async () => {
    const { x } = await scene(false);
    const business = (await outputs(x)).reads.generic.body;
    expect(business).toMatchObject({ status: 'effective', activation: null });
    expect((await hrView(x)).business).toMatchObject({ status: 'effective', activation: null });
    expect(await x.failures()).toEqual([]);
  });

  it('成对对拍：同一受限身份读全部公开出口（含生效待办），按表改写后整体逐字一致', async () => {
    const clean = await scene(false);
    const hidden = await scene(true);
    const expected = expectedWhenBlocked(normalized(clean.x, await outputs(clean.x)));
    const actual = normalized(hidden.x, await outputs(hidden.x));
    expect(mismatches(expected, actual), '表外字段不应有任何差异').toEqual([]);
    expect(actual).toEqual(expected);
    // 对拍确有覆盖：审批待办、生效待办、effects、事件都在被比较的内容里；
    // 阻断那份离职详情的第一项效果仍是“编制预释放”（审批阶段已发生，与落地与否无关）
    expect(flatten(actual).map(([path]) => path)).toEqual(
      expect.arrayContaining([
        '.activationTodos.body.items.0.activation.failureReason',
        '.reads.exit.body.effects.0.kind',
        '.todos.status',
      ]),
    );
    expect(flatten(actual)).toContainEqual(['.reads.exit.body.effects.0.kind', 'establishment_pre_released']);
  });

  it('反向自证：有隐藏转正那份只多漏一个名称或备注，对拍也会红', async () => {
    const clean = await scene(false);
    const hidden = await scene(true);
    const expected = expectedWhenBlocked(normalized(clean.x, await outputs(clean.x)));
    const actual = normalized(hidden.x, await outputs(hidden.x));
    const leaks: [string, (body: Json) => void][] = [
      ['名称', (body) => (body.activationTodos.body.items[0].blockerName = '合成转正员工')],
      ['备注', (body) => (body.reads.exit.body.activation.remark = '转正备注')],
      ['通用详情备注', (body) => (body.reads.generic.body.activation.remark = '转正备注')],
    ];
    for (const [label, leak] of leaks) {
      const leaked = structuredClone(actual);
      leak(leaked);
      expect(mismatches(expected, leaked), `只漏${label}也应被发现`).not.toEqual([]);
    }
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
