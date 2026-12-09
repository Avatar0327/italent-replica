/**
 * AC-EXIT-F036-05（F-641 第 2 轮，DEC-1147）：回执口径的“同一入口”边界——受限审批人感知隐藏对象的所有出口都按
 * 操作人可见集合判定。成对夹具只差隐藏对象存在与否；对拍只把两套夹具事先对应的随机标识映射成同名占位。
 *  ① 离职详情 effects（含已办冻结视图）不泄露隐藏草稿被作废；② 真实审批人范围为空照样按可见集合判；
 *  ③ 先按可见性过滤再截断（1000 / 1001 临界）；④ 已落地记录按最新有效记录部门（与详情 / 列表同口径）判可见。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { corresponding, lateLeaveScene, receipt } from './AC-EXIT-F036-05-support.js';

const database = useTestDb();
type Scene = Awaited<ReturnType<typeof lateLeaveScene>>;
const scene = (label: string, hidden: Parameters<typeof lateLeaveScene>[2]) =>
  lateLeaveScene(database().db, `f641d-${label}`, hidden);
const body = (value: unknown) => (value as { body: Record<string, unknown> }).body;

/** 区间内再加一条看得见的草稿（调出部门、计划日晚于隐藏的那批，排在窗口最后）。 */
const visibleDraft = (x: Scene) =>
  x.w.application(x.ids.employee, { departmentId: x.s.from }, { effectiveDate: '2026-10-09' });

describe('AC-EXIT-F036-05 同一入口：受限审批人可见集合', () => {
  it('离职详情与通用详情：隐藏草稿存在与否，受限审批人读到的状态与完整响应逐字一致（含 effects、已办冻结视图）', async () => {
    const clean = await scene('read', 'none');
    clean.restrict();
    const hidden = await scene('read', 'hidden');
    hidden.restrict();
    await receipt(clean);
    await receipt(hidden);
    // 前提：同一受限身份读不到隐藏的申请；它确实已被离职效果作废（实际作废、台账、审计不变）
    expect((await hidden.read(`/api/tenant/employment/businesses/${hidden.draft!.id}`)).status).toBe(404);
    expect((await hidden.w.business(hidden.draft!.id)).status).toBe('voided');

    const expected = await clean.reads();
    const actual = await hidden.reads();
    const codeOf = (reads: typeof actual) => body(reads.exit).code as string;
    const mapClean = corresponding(clean, [codeOf(expected), '<code>']);
    const mapHidden = corresponding(hidden, [codeOf(actual), '<code>'], [hidden.draft!.id, '<draft>']);
    expect(actual.generic.status).toBe(expected.generic.status);
    expect(actual.exit.status).toBe(expected.exit.status);
    // DEC-1182 B1：employeeRevision 是员工整体版本号，隐藏草稿的创建会让它加 1（受限读者借此感知隐藏对象）。
    // 离职 / 退休已办详情不再公开这个字段；对拍整份逐字比较，不再抹平它
    expect(actual.generic.body).not.toHaveProperty('employeeRevision');
    expect(expected.generic.body).not.toHaveProperty('employeeRevision');
    expect(mapHidden(actual.generic.body)).toEqual(mapClean(expected.generic.body));
    expect(mapHidden(actual.exit.body)).toEqual(mapClean(expected.exit.body));

    // 全范围 HR 仍看到作废这条申请的汇总（只是受限读者不再看到）
    const hr = await hidden.w.request(hidden.ids.hr, 'GET', `/api/tenant/employment/exits/${hidden.leave.id}`);
    const effects = ((await hr.json()) as { effects: { kind: string }[] }).effects;
    expect(effects.map(({ kind }) => kind)).toContain('application_voided');
  });

  it('真实审批人但任职范围为空：与没有隐藏草稿的回执逐字一致，并且落地成功', async () => {
    const clean = await scene('empty', 'none');
    clean.emptyScope();
    const hidden = await scene('empty', 'hidden');
    hidden.emptyScope();
    const expected = await receipt(clean);
    const actual = await receipt(hidden);
    expect(actual).toEqual(expected);
    expect(actual).toMatchObject({ approval: { status: 200 }, business: { status: 'effective', activation: null } });
  });
});

describe('AC-EXIT-F036-05 先按可见性过滤，再截断（LATE_WINDOW_LIMIT = 1000）', () => {
  const crowded = async (label: string, hiddenCount: number, withVisible: boolean) => {
    const x = await scene(label, 'hidden');
    await x.keepApplications();
    await x.seed(x.draft!.id, hiddenCount - 1, x.s.to);
    const visible = withVisible ? await visibleDraft(x) : undefined;
    return { x, visible };
  };

  it('1001 条隐藏、没有可见项：受限审批人的回执与没有任何草稿的夹具逐字一致', async () => {
    const clean = await scene('cut-1001', 'none');
    await clean.keepApplications();
    clean.restrict();
    const { x } = await crowded('cut-1001', 1001, false);
    x.restrict();
    expect(await receipt(x)).toEqual(await receipt(clean));
  });

  it('1000 条隐藏 + 1 条可见：REBUILD_REQUIRED，只列这一条，未截断，零写入', async () => {
    const { x, visible } = await crowded('cut-1000', 1000, true);
    x.restrict();
    const before = await x.state();
    await x.approve();
    expect(await x.failures()).toMatchObject([
      { reason: 'REBUILD_REQUIRED', detail: { blockers: [{ id: visible!.id }], truncated: false } },
    ]);
    expect(await x.state()).toEqual(before);
  });

  it('1001 条隐藏 + 1 条可见（可见项排在被截断的位置之后）：仍报这一条', async () => {
    const { x, visible } = await crowded('cut-1002', 1001, true);
    x.restrict();
    await x.approve();
    expect(await x.failures()).toMatchObject([
      { reason: 'REBUILD_REQUIRED', detail: { blockers: [{ id: visible!.id }], truncated: false } },
    ]);
  });

  it('全范围审批人遇到 1001 条：保留内部超限闸门——REBUILD_REQUIRED、truncated、零写入', async () => {
    const { x } = await crowded('cut-all', 1001, false);
    const before = await x.state();
    await x.approve();
    expect(await x.failures()).toMatchObject([{ reason: 'REBUILD_REQUIRED', detail: { truncated: true } }]);
    expect(await x.state()).toEqual(before);
  });
});

describe('AC-EXIT-F036-05 已落地记录按最新有效记录部门判可见（与详情 / 列表同口径）', () => {
  it('多拦：落地时在可见部门、后改到范围外 → 详情看不见，回执与没有这条记录时一致', async () => {
    const clean = await scene('snap-over', 'none');
    clean.restrict();
    const x = await scene('snap-over', 'none');
    await x.land(x.s.from, x.s.to);
    x.restrict();
    expect(await receipt(x)).toEqual(await receipt(clean));
  });

  it('少拦：落地时在范围外、后改到可见部门 → 详情看得见，必须报 REBUILD_REQUIRED 并列出它', async () => {
    const x = await scene('snap-under', 'none');
    const landed = await x.land(x.s.to, x.s.from);
    x.restrict();
    await x.approve();
    expect(await x.failures()).toMatchObject([
      { reason: 'REBUILD_REQUIRED', detail: { blockers: [{ id: landed.id }] } },
    ]);
  });
});
