/**
 * AC-EXIT-F036-05（F-641 第 7 轮 P2-9，DEC-1147、F-036 设计 §6.4）：条件 h 的失败尝试写不进去时，
 * 完整拦路成员与窗口样本不得经数据库异常（消息、绑定参数、cause 链）流进进程日志。
 * 场景：真实审批入口批准一笔迟到离职，窗口内 1001 条拦路项（样本 1000 条 + 样本外 1 条）；
 * 本库撤销 app_user 对生效尝试表的 INSERT 权限，失败尝试写入报 42501。
 * 断言：HTTP 仍是通用 500；业务整体回滚；失败审计仍记 SQLSTATE 42501、业务失败分类；
 * 捕获到的全部控制台输出里没有任何拦路项 ID（含样本外那一条）。恢复权限后同一任务可再次审批，完整成员照常保存。
 * 本文件独占测试库（每个测试文件一个新库），权限改动不影响其他用例。
 */
import './support/exit-gate-enforced.js';
import { inspect } from 'node:util';
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { lateLeaveScene } from './AC-EXIT-F036-05-support.js';

const database = useTestDb();
const METHODS = ['error', 'warn', 'log', 'info', 'debug'] as const;

/** 捕获全部控制台输出，按进程日志的样子展开（错误对象连同自有属性与 cause 链）。 */
function captureConsole() {
  const lines: string[] = [];
  const render = (value: unknown) =>
    typeof value === 'string'
      ? value
      : inspect(value, { depth: 20, maxArrayLength: null, maxStringLength: null, breakLength: Infinity });
  for (const method of METHODS)
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => lines.push(args.map(render).join(' ')));
  return () => lines.join('\n');
}

describe('AC-EXIT-F036-05 失败尝试写入被拒：进程日志不含拦路名单（F-641 第 7 轮 P2-9）', () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(['audit_events', 'employment_outbox'])('F-704：%s 写入拦路样本失败，只记录错误码', async (table) => {
    const { db } = database();
    const x = await lateLeaveScene(db, `f704-${table}`, 'hidden');
    const before = { state: await x.state(), business: await x.business() };
    const id = x.draft!.id;
    const target = sql.identifier(table);
    // 只在失败事件实际带有拦路样本时抛错，避免误测同次审批更早的写入。
    await db.execute(sql`CREATE OR REPLACE FUNCTION f704_fail() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE sample text;
      BEGIN
        sample := coalesce(to_jsonb(NEW)->'after', to_jsonb(NEW)#>'{payload,after}') #>> '{detail,blockers,0,id}';
        IF sample IS NOT NULL THEN
          RAISE EXCEPTION 'blocked %', left(sample, 8) USING ERRCODE = 'P0704';
        END IF;
        RETURN NEW;
      END $$`);
    const action = sql.identifier(table === 'audit_events' ? 'action' : 'event_type');
    await db.execute(sql`CREATE TRIGGER f704 BEFORE INSERT ON ${target} FOR EACH ROW
      WHEN (NEW.${action} = 'employment.activation.failed') EXECUTE FUNCTION f704_fail()`);
    const logs = captureConsole();
    try {
      expect((await x.approve()).status).toBe(500);
      expect(await x.failures()).toEqual([]);
      expect({ state: await x.state(), business: await x.business() }).toEqual(before);
      expect(logs().includes(id.slice(0, 8)), '样本 ID 及其前缀不得进日志').toBe(false);
      expect(logs()).toBe('P0704');
    } finally {
      await db.execute(sql`DROP TRIGGER f704 ON ${target}`);
    }
  });

  it('42501：通用 500、整体回滚、仍按 42501 业务失败归类，日志里没有任何拦路项 ID', async () => {
    const { db } = database();
    const x = await lateLeaveScene(db, 'f641-log-redaction', 'hidden', '2026-10-08');
    await x.seed(x.draft!.id, 999, x.s.to);
    const outside = await x.w.application(x.ids.employee, { departmentId: x.s.from }, { effectiveDate: '2026-10-09' });
    const before = { state: await x.state(), business: await x.business() };

    await db.execute(sql`REVOKE INSERT ON employment_activation_attempts FROM app_user`);
    const logs = captureConsole();
    let denied: Awaited<ReturnType<typeof x.approve>>;
    try {
      denied = await x.approve();
    } finally {
      await db.execute(sql`GRANT INSERT ON employment_activation_attempts TO app_user`);
    }
    const text = logs();
    vi.restoreAllMocks();

    expect(denied).toEqual({ status: 500, body: { error: { code: 'INTERNAL_ERROR', message: '服务器内部错误' } } });
    expect(await x.failures(), '没有任何生效尝试').toEqual([]);
    expect({ state: await x.state(), business: await x.business() }, '业务、时间轴、来源都已回滚').toEqual(before);
    const classified = await withTenant(db, x.w.tenant.id, async (tx) =>
      rowsOf(
        await tx.execute(sql`SELECT outcome, error_code AS "errorCode" FROM audit_command_failures
          WHERE tenant_id=${x.w.tenant.id}`),
      ),
    );
    expect(classified, '失败审计保留 SQLSTATE 与现行分类').toEqual([
      { outcome: 'business_failed', errorCode: '42501' },
    ]);

    // 恢复权限后同一审批任务可再次办理：回滚没有留下半截状态，完整成员照常写入失败尝试；
    // 再用这次保存的真实成员核对上面捕获的日志
    expect((await x.approve()).status).toBe(200);
    const [attempt] = await x.failures();
    expect(attempt).toMatchObject({ outcome: 'failed', reason: 'REBUILD_REQUIRED' });
    const detail = attempt!.detail as { members: string[]; blockers: { id: string }[]; truncated: boolean };
    expect(detail.truncated).toBe(true);
    expect(detail.members, '窗口内 1001 条拦路项').toHaveLength(1001);
    expect(detail.members).toContain(outside.id);
    expect(
      detail.blockers.map(({ id }) => id),
      '最后一条在样本外',
    ).not.toContain(outside.id);

    expect(text, '错误确实写进了进程日志（捕获有效）').toContain('42501');
    expect(text.includes(outside.id), '样本外成员不进日志').toBe(false);
    expect(
      detail.members.filter((id) => text.includes(id)),
      '任何拦路项（样本或完整成员）都不进日志',
    ).toEqual([]);
  }, 600_000);
});
