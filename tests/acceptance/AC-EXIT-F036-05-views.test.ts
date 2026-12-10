/**
 * AC-EXIT-F036-05（F-641 第 3 轮，DEC-1147）：迟到离职 / 退休的其余公开出口与受限读者当前范围。
 *  ① 退休已办详情（含 effects）与离职一样不泄露隐藏草稿被作废；
 *  ② 兼职申请作废效果按“申请自己的部门与发起人”判可见：范围内的有权受限 HR 仍看得到，范围外的看不到。
 */
import './support/exit-gate-enforced.js';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { composeBusiness } from '../../apps/api/src/modules/employment/approval-content.js';
import { corresponding, lateLeaveScene, receipt } from './AC-EXIT-F036-05-support.js';

const database = useTestDb();
const body = (value: unknown) => (value as { body: Record<string, unknown> }).body;

describe('AC-EXIT-F036-05 退休已办详情：受限审批人读到的 effects 与有无隐藏草稿无关', () => {
  const retire = (label: string, hidden: 'none' | 'hidden') =>
    lateLeaveScene(database().db, `f641v-${label}`, hidden, '2026-10-08', 'retirement');

  it('隐藏草稿存在与否，受限审批人读到的退休详情完整响应逐字一致；全范围 HR 仍看到作废汇总', async () => {
    const clean = await retire('ret', 'none');
    clean.restrict();
    const hidden = await retire('ret', 'hidden');
    hidden.restrict();
    await receipt(clean);
    await receipt(hidden);
    expect((await hidden.w.business(hidden.draft!.id)).status).toBe('voided');
    const expected = (await clean.reads()).exit;
    const actual = (await hidden.reads()).exit;
    expect(actual.status).toBe(200);
    const codeOf = (value: typeof actual) => body(value).code as string;
    const mapClean = corresponding(clean, [codeOf(expected), '<code>']);
    const mapHidden = corresponding(hidden, [codeOf(actual), '<code>'], [hidden.draft!.id, '<draft>']);
    expect(mapHidden(actual.body)).toEqual(mapClean(expected.body));
    // DEC-1182 B1：退休已办的通用详情也不公开 employeeRevision（隐藏草稿的创建会让它加 1），整份逐字一致
    const [genericClean, genericHidden] = [(await clean.reads()).generic, (await hidden.reads()).generic];
    expect(genericHidden.body).not.toHaveProperty('employeeRevision');
    expect(mapHidden(genericHidden.body)).toEqual(mapClean(genericClean.body));
    const hr = await hidden.w.request(hidden.ids.hr, 'GET', `/api/tenant/employment/retirements/${hidden.leave.id}`);
    const effects = ((await hr.json()) as { effects: { kind: string }[] }).effects;
    expect(effects.map(({ kind }) => kind)).toContain('application_voided');
  });
});

describe('AC-EXIT-F036-05 兼职申请作废效果：按申请自己的部门与发起人判可见（有权受限 HR 不被误滤）', () => {
  const run = async (label: string, where: 'inside' | 'outside') => {
    const x = await lateLeaveScene(database().db, `f641p-${label}`, 'none');
    const request = await x.partTimeRequest(where === 'inside' ? x.s.from : x.s.to);
    x.restrict();
    await receipt(x);
    const effects = async () =>
      ((await x.reads()).exit.body as { effects: { kind: string; count: number }[] }).effects.filter(
        ({ kind }) => kind === 'part_time_request_voided',
      );
    return { x, request, effects };
  };

  it('申请部门在读者范围内：有权受限读者看到“兼职申请已作废”，实际作废与台账不变', async () => {
    const { x, request, effects } = await run('in', 'inside');
    expect(await effects()).toEqual([expect.objectContaining({ count: 1 })]);
    expect(await x.voidedLedger()).toEqual([{ kind: 'part_time_request_voided', target_id: request }]);
  });

  it('申请部门在读者范围外：受限读者看不到该效果，实际作废与台账照旧', async () => {
    const { x, request, effects } = await run('out', 'outside');
    expect(await effects()).toEqual([]);
    expect(await x.voidedLedger()).toEqual([{ kind: 'part_time_request_voided', target_id: request }]);
  });
});

describe('AC-EXIT-F036-05 历史 REBUILD_REQUIRED：按读取人当前范围投影（已办通用详情、离职详情、生效待办）', () => {
  /** 办理人执行时范围含调入部门（看得见区间内的草稿）→ 失败记 REBUILD_REQUIRED；之后再调整他的范围。 */
  const failed = async (label: string) => {
    const x = await lateLeaveScene(database().db, `f641h-${label}`, 'hidden');
    x.restrict(x.s.from, x.s.to);
    await x.approve();
    return x;
  };
  const reasons = async (x: Awaited<ReturnType<typeof failed>>, actor?: string) => {
    const { generic, exit } = await x.reads();
    const todos = await x.activationTodos(actor);
    // 通用详情与待办用 failureReason，离职详情（列表同形）用 reason
    type Activation = { activation?: { failureReason?: string | null; reason?: string | null } };
    const reasonOf = ({ activation }: Activation) => activation?.failureReason ?? activation?.reason ?? null;
    return {
      generic: reasonOf(generic.body as Activation),
      exit: reasonOf(exit.body as Activation),
      todos: todos.body.items.map((item) => reasonOf(item as Activation)),
    };
  };

  it('撤权前：看得见拦路项的读者三处都看到 REBUILD_REQUIRED', async () => {
    const x = await failed('before');
    expect(await reasons(x)).toEqual({
      generic: 'REBUILD_REQUIRED',
      exit: 'REBUILD_REQUIRED',
      todos: ['REBUILD_REQUIRED'],
    });
  });

  it('撤去拦路项所在部门的范围（仍看得见这笔离职）：三处都不再给出原因；内部尝试与全范围 HR 不变', async () => {
    const x = await failed('revoked');
    // 授权读者：范围仍含拦路项所在部门（failed() 的办理范围），原因照给；撤权只影响之后的读取
    const authorized = await x.activationTodos(x.ids.hr);
    expect(authorized.body.items.map((item) => (item.activation as { failureReason: string }).failureReason)).toEqual([
      'REBUILD_REQUIRED',
    ]);
    x.restrict(x.s.from);
    expect((await x.reads()).exit.status).toBe(200);
    expect(await reasons(x)).toEqual({ generic: null, exit: null, todos: [null] });
    expect(await x.failures()).toMatchObject([
      { reason: 'REBUILD_REQUIRED', detail: { blockers: [{ id: x.draft!.id }] } },
    ]);
  });

  it('范围被清空：已办冻结视图仍可读（DEC-834④），但失败原因不再给出，待办列表为空', async () => {
    const x = await failed('empty');
    x.emptyScope();
    expect((await x.reads()).exit.status).toBe(200);
    expect(await reasons(x)).toEqual({ generic: null, exit: null, todos: [] });
  });
});

describe('AC-EXIT-F036-05 离职 / 退休列表行：历史 REBUILD_REQUIRED 与详情同口径（DEC-1182）', () => {
  const failedList = async (kind: 'leave' | 'retirement', label: string) => {
    const x = await lateLeaveScene(database().db, `f641l-${label}`, 'hidden', '2026-10-08', kind);
    x.restrict(x.s.from, x.s.to);
    await x.approve();
    const path = kind === 'leave' ? '/api/tenant/employment/exits' : '/api/tenant/employment/retirements';
    const row = async () => {
      const response = await x.read(`${path}?view=all`);
      expect(response.status).toBe(200);
      const items = (response.body as { items: { id: string; activation: { reason: string | null } | null }[] }).items;
      return items.find((item) => item.id === x.ids.leave)?.activation?.reason ?? null;
    };
    return { x, row };
  };

  it.each(['leave', 'retirement'] as const)(
    '%s：撤权前给出原因码，撤去拦路项所在部门后列表行不再给出',
    async (kind) => {
      const { x, row } = await failedList(kind, kind);
      expect(await row()).toBe('REBUILD_REQUIRED');
      x.restrict(x.s.from);
      expect(await row()).toBeNull();
      expect(await x.failures()).toMatchObject([
        { reason: 'REBUILD_REQUIRED', detail: { blockers: [{ id: x.draft!.id }] } },
      ]);
    },
  );
});

describe('AC-EXIT-F036-05 employeeRevision 只在离职 / 退休已办详情省略（DEC-1182 B1），其余业务类型不动', () => {
  const frozen = { business: { fields: {}, customFields: {}, record: null } } as never;
  const live = (kind: string) => ({ id: 'b', kind, revision: 2, employeeRevision: 7, status: 'effective' });

  it.each(['leave', 'retirement'])('%s 已办详情不含 employeeRevision，其余流程事实照旧', (kind) => {
    const shown = composeBusiness(live(kind), frozen, new Set());
    expect(shown).not.toHaveProperty('employeeRevision');
    expect(shown).toMatchObject({ id: 'b', kind, revision: 2, status: 'effective' });
  });

  it.each(['transfer', 'regularization', 'hire'])('%s 已办详情仍带 employeeRevision', (kind) => {
    expect(composeBusiness(live(kind), frozen, new Set())).toMatchObject({ employeeRevision: 7 });
  });
});
