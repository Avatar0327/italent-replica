import { randomUUID } from 'node:crypto';
import { pgErrorCode, sql, withTenant, type Db, type Tx } from '@italent/db';
import { tenantLocalDate } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { beforeAll, expect, it, vi } from 'vitest';
import { AppError } from '../../apps/api/src/errors.js';
import { JobRound } from '../../apps/api/src/job-round.js';
import { CalcBlocked, type CalcHandler } from '../../apps/api/src/modules/succession/calc-contract.js';
import { dispatchCalcJobs } from '../../apps/api/src/modules/succession/calc-jobs.js';
import { changeCalcRun, enqueueCalcRun, runCalcPage } from '../../apps/api/src/modules/succession/calc-worker.js';
import { platformGuard } from '../../apps/api/src/modules/succession/platform-routes.js';
import { insertSession, makeOperator, newUser, rowsOf } from './support/auth-s1a.js';
import { seedTenantWithMember } from './support/tenant-api.js';

const database = useTestDb();
const now = new Date('2026-10-11T08:00:00Z');
beforeAll(async () => {
  const { db } = database();
  await db.execute(sql`CREATE TABLE f783_effects(tenant_id uuid NOT NULL, run_id uuid, object_id uuid,
    PRIMARY KEY(tenant_id,run_id,object_id))`);
  await db.execute(sql`SELECT enable_tenant_isolation('f783_effects')`);
  await db.execute(sql`GRANT SELECT, INSERT ON f783_effects TO app_user`);
});

async function fixture() {
  const { db } = database();
  const { tenant, user } = await seedTenantWithMember(db, 'f783a-calc');
  const tenantId = tenant.id;
  const kind = 'org_stats';
  const inTenant = <T>(run: (tx: Tx) => Promise<T>) => withTenant(db, tenantId, run);
  const create = (count = 1) =>
    inTenant((tx) =>
      enqueueCalcRun(
        tx,
        {
          tenantId,
          kind,
          trigger: 'manual',
          requestedBy: user.id,
          commandId: randomUUID(),
          businessDate: tenantLocalDate(now, tenant.timezone),
          objects: Array.from({ length: count }, () => ({ objectId: randomUUID(), objectType: 'org' as const })),
        },
        now,
      ),
    );
  const read = (id: string) =>
    inTenant(
      async (tx) =>
        rowsOf<{ revision: number; status: string; consecutive_conflicts: number }>(
          await tx.execute(sql`SELECT r.*,
      (SELECT count(*)::int FROM f783_effects WHERE run_id=r.id) effects,
      (SELECT count(*)::int FROM succession_calc_run_objects WHERE run_id=r.id AND outcome IS NOT NULL) processed,
      (SELECT count(*)::int FROM audit_events WHERE object_id=r.id::text) audits
      FROM succession_calc_runs r WHERE id=${id}`),
        )[0]!,
    );
  const handler: CalcHandler = {
    kind,
    objectType: 'org',
    authorizePage: async () => user.id,
    execute: async ({ tx, run }, object) => {
      await tx.execute(sql`INSERT INTO f783_effects VALUES (${tenantId},${run.id},${object.objectId})`);
      return 'written';
    },
  };
  const page = (id: string, over: Partial<CalcHandler> = {}, hold?: (tx: Tx) => Promise<void>) =>
    runCalcPage(db, tenantId, id, [{ ...handler, ...over }], now, undefined, hold);
  const dispatch = async (over: Partial<CalcHandler> = {}) => {
    const round = new JobRound();
    const complete = vi.spyOn(round, 'complete');
    const fail = vi.spyOn(round, 'fail');
    const result = await dispatchCalcJobs(
      { db, clock: () => now, round },
      { tenantId, kind },
      [{ kind, runTenant: async () => {} }],
      [{ ...handler, ...over }],
    );
    expect(result.items[0]?.error).toBeUndefined();
    return { complete, fail, ids: result.items[0]!.runIds };
  };
  return { db, tenantId, create, read, page, dispatch, handler, inTenant };
}
const storage = (code: string) => new Error('合成存储错误', { cause: Object.assign(new Error(), { code }) });
const deadlock = {
  preparePage: async () => {
    throw storage('40P01');
  },
};

function barrier() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, ready };
}

it.runIf(testDbMode() === 'pg').each([0, 1])('C1 真 PG 两个任务页互等，%i 先等待，失败页下一轮接续', async (first) => {
  const w = await fixture();
  const ids = [await w.create(), await w.create()];
  const gates = [barrier(), barrier()];
  const held = [barrier(), barrier()];
  const pids: number[] = [];
  const victims: string[] = [];
  const pages = ids.map((id, i) =>
    w.page(id, {
      execute: async (ctx, object) => {
        await w.handler.execute(ctx, object);
        const [row] = rowsOf<{ pid: number }>(
          await ctx.tx.execute(sql`
      SELECT pg_backend_pid() pid,pg_advisory_xact_lock(783,${i}::int)`),
        );
        pids[i] = row!.pid;
        held[i]!.open();
        await gates[i]!.ready;
        try {
          await ctx.tx.execute(sql`SELECT pg_advisory_xact_lock(783,${1 - i}::int)`);
        } catch (error) {
          if (pgErrorCode(error) === '40P01') victims.push(id);
          throw error;
        }
        return 'written';
      },
    }),
  );
  try {
    await Promise.all(
      held.map((gate, i) =>
        Promise.race([
          gate.ready,
          pages[i]!.then(() => {
            throw Error('未取得第一把锁');
          }),
        ]),
      ),
    );
    gates[first]!.open();
    await vi.waitFor(
      async () => {
        const rows = rowsOf(
          await w.db.execute(sql`SELECT pid FROM pg_locks
        WHERE pid=${pids[first]!} AND locktype='advisory' AND NOT granted
        AND ${pids[1 - first]!}::int=ANY(pg_blocking_pids(pid))`),
        );
        expect(rows).toEqual([{ pid: pids[first] }]);
      },
      { interval: 10, timeout: 5000 },
    );
  } finally {
    gates.forEach((g) => g.open());
    await Promise.allSettled(pages);
  }
  const states = await Promise.all(pages);
  expect(victims).toHaveLength(1);
  expect(states.sort()).toEqual(['pending', 'succeeded']);
  const id = victims[0]!;
  expect(await w.read(id)).toMatchObject({
    status: 'pending',
    phase: 0,
    revision: 2,
    consecutive_conflicts: 1,
    processed: 0,
    effects: 0,
    started_at: null,
    block_reason: null,
  });
  const next = await w.dispatch();
  expect(next.ids).toEqual([id]);
  expect(next.complete).toHaveBeenCalledWith(w.tenantId, 1);
  expect(await w.read(id)).toMatchObject({
    status: 'succeeded',
    revision: 3,
    consecutive_conflicts: 0,
    processed: 1,
    effects: 1,
  });
});

it('C2/C3 前四次保留 pending，第五次 blocked，人工重试清零后完成', async () => {
  const w = await fixture();
  const id = await w.create();
  for (let n = 1; n <= 4; n++) {
    expect(await w.page(id, deadlock)).toBe('pending');
    expect(await w.read(id)).toMatchObject({
      revision: 1 + n,
      consecutive_conflicts: n,
      block_reason: null,
      attempt_no: 1,
    });
  }
  const blocked = await w.dispatch(deadlock);
  expect(blocked.fail).toHaveBeenCalledWith(w.tenantId, { code: 'INTERNAL_ERROR' });
  const result = await w.read(id);
  expect(result).toMatchObject({
    status: 'blocked',
    revision: 6,
    consecutive_conflicts: 5,
    block_reason: 'STORAGE_UNAVAILABLE',
    last_error_code: 'STORAGE_UNAVAILABLE',
    audits: 6,
  });
  await w.inTenant((tx) => changeCalcRun(tx, w.tenantId, id, result.revision, 'retry', randomUUID(), now));
  expect(await w.read(id)).toMatchObject({ status: 'pending', revision: 7, attempt_no: 2, consecutive_conflicts: 0 });
  expect(await w.page(id)).toBe('succeeded');
  expect(await w.read(id)).toMatchObject({ consecutive_conflicts: 0, effects: 1 });
});

it('C2 成功一页重置，running 的下一次冲突从 1 开始', async () => {
  const w = await fixture();
  const id = await w.create(201);
  for (let i = 0; i < 4; i++) await w.page(id, deadlock);
  expect(await w.page(id)).toBe('running');
  expect(await w.read(id)).toMatchObject({ phase: 1, consecutive_conflicts: 0, effects: 200 });
  expect(await w.page(id, deadlock)).toBe('running');
  expect(await w.read(id)).toMatchObject({ phase: 1, consecutive_conflicts: 1, effects: 200 });
  expect(await w.page(id)).toBe('succeeded');
  expect(await w.read(id)).toMatchObject({ phase: 2, consecutive_conflicts: 0, effects: 201 });
});

it.each(['40001', '55P03', '其他', 'CalcBlocked'])('C4 %s 首次失败直接 blocked，不计入死锁', async (code) => {
  const w = await fixture();
  const id = await w.create();
  const error =
    code === 'CalcBlocked' ? new CalcBlocked('RULE_CACHE_STALE') : code === '其他' ? new Error() : storage(code);
  expect(
    await w.page(id, {
      execute: async () => {
        throw error;
      },
    }),
  ).toBe('blocked');
  const reason = code === 'CalcBlocked' ? 'RULE_CACHE_STALE' : 'STORAGE_UNAVAILABLE';
  expect(await w.read(id)).toMatchObject({
    block_reason: reason,
    last_error_code: reason,
    consecutive_conflicts: 0,
    revision: 2,
  });
});

it('C4 两个 worker 在同一版本回滚，迟到的失败回查保留先提交的计数', async () => {
  const w = await fixture();
  const id = await w.create();
  const rolledBack = barrier();
  const resume = barrier();
  const delayed: Db = Object.create(w.db);
  delayed.transaction = async (callback, config) => {
    try {
      return await w.db.transaction(callback, config);
    } catch (error) {
      rolledBack.open();
      await resume.ready;
      throw error;
    }
  };
  const progress = { advanced: false };
  const first = runCalcPage(delayed, w.tenantId, id, [{ ...w.handler, ...deadlock }], now, progress);
  try {
    await Promise.race([
      rolledBack.ready,
      first.then(() => {
        throw Error('页没有回滚');
      }),
    ]);
    expect(await w.page(id, deadlock)).toBe('pending');
  } finally {
    resume.open();
    await first;
  }
  expect(await first).toBe('pending');
  expect(progress.advanced).toBe(false);
  expect(await w.read(id)).toMatchObject({ revision: 2, consecutive_conflicts: 1, audits: 2, effects: 0 });
});

it('C5 同轮另一任务成功仍不能将含 pending 的租户计为完成或失败', async () => {
  const w = await fixture();
  const pending = await w.create();
  const other = await w.create();
  const seen: string[] = [];
  const round = await w.dispatch({
    preparePage: async ({ run }) => {
      seen.push(run.id);
      if (run.id === pending) throw storage('40P01');
    },
  });
  expect(seen.sort()).toEqual([pending, other].sort());
  expect(round.fail).not.toHaveBeenCalled();
  expect(round.complete).not.toHaveBeenCalled();
  expect(await w.read(other)).toMatchObject({ status: 'succeeded', effects: 1 });
  expect(await w.read(pending)).toMatchObject({ status: 'pending', consecutive_conflicts: 1, effects: 0 });
});

it('页末 hold 的死锁可接续，身份错误仍外抛并回滚', async () => {
  const w = await fixture();
  const id = await w.create();
  const guard = vi.fn(async () => {}).mockRejectedValueOnce(storage('40P01'));
  expect(await w.page(id, {}, guard)).toBe('pending');
  expect(guard).toHaveBeenCalledTimes(2);
  const denied = new AppError('UNAUTHENTICATED', '合成身份失效');
  await expect(
    w.page(id, {}, async () => {
      throw denied;
    }),
  ).rejects.toBe(denied);
  expect(await w.read(id)).toMatchObject({ status: 'pending', consecutive_conflicts: 1, revision: 2, effects: 0 });
  expect(await w.page(id)).toBe('succeeded');
});

async function platformPage() {
  const w = await fixture();
  const { id: userId } = await newUser(w.db);
  await makeOperator(w.db, userId);
  const sessionId = await insertSession(w.db, userId, {
    createdAt: now,
    lastSeenAt: now,
    expiresAt: new Date(now.getTime() + 3600000),
  });
  const guard = platformGuard(userId, { userId, sessionId, epoch: '0', lockNow: () => now.toISOString() });
  await w.inTenant(guard.before);
  return { ...w, id: await w.create(), guard, sessionId };
}

// 只在当前外层页事务的 SQL 执行点注入数据库异常，保留真实的平台复核与角色切换。
function injectPlatformError(tx: Tx, at: 'hold' | 'restore', codes: string[]) {
  const execute = tx.execute.bind(tx);
  tx.execute = (async (statement: Parameters<Tx['execute']>[0]) => {
    const prefix =
      typeof statement === 'string'
        ? statement
        : (statement.getSQL().queryChunks[0] as { value?: string[] })?.value?.join('');
    try {
      if (at === 'restore' && prefix === 'SET LOCAL ROLE app_user') return await execute(sql`SELECT 1/0`);
      const result = await execute(statement);
      if (at === 'hold' && prefix?.includes('auth_hold_platform('))
        await execute(sql`DO $$ BEGIN RAISE deadlock_detected; END $$`);
      return result;
    } catch (error) {
      codes.push(pgErrorCode(error) ?? 'unknown');
      throw error;
    }
  }) as Tx['execute'];
}

it('DEC-1569 P2-2 真实平台页末复核首次 40P01 后保留 pending，定时接续', async () => {
  const w = await platformPage();
  const codes: string[] = [];
  const result = await w.page(
    w.id,
    {
      preparePage: async ({ tx }) => injectPlatformError(tx, 'hold', codes),
    },
    w.guard.hold,
  );
  expect(codes[0]).toBe('40P01');
  expect(result, '复核与角色恢复的 SQLSTATE ' + codes.join('/')).toBe('pending');
  expect(await w.read(w.id)).toMatchObject({
    status: 'pending',
    revision: 2,
    consecutive_conflicts: 1,
    effects: 0,
    processed: 0,
  });
  expect((await w.dispatch()).ids).toEqual([w.id]);
  expect(await w.read(w.id)).toMatchObject({ status: 'succeeded', consecutive_conflicts: 0, effects: 1, processed: 1 });
});

it('DEC-1569 P2-2 平台会话撤销时恢复租户角色，原身份错误外抛且不阻断任务', async () => {
  const w = await platformPage();
  await w.db.execute(sql`UPDATE auth_sessions SET revoked_at=${now.toISOString()}::timestamptz,revoke_reason='logout'
    WHERE id=${w.sessionId}`);
  await w.inTenant(async (tx) => {
    await expect(w.guard.hold!(tx)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(rowsOf(await tx.execute(sql`SELECT current_user AS role`))).toEqual([{ role: 'app_user' }]);
  });
  await expect(w.page(w.id, {}, w.guard.hold)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  expect(await w.read(w.id)).toMatchObject({
    status: 'pending',
    revision: 1,
    consecutive_conflicts: 0,
    effects: 0,
    processed: 0,
  });
});

it('DEC-1569 P2-2 正常复核后恢复角色本身出错，原样抛出', async () => {
  const w = await platformPage();
  await expect(
    w.inTenant(async (tx) => {
      injectPlatformError(tx, 'restore', []);
      await w.guard.hold!(tx);
    }),
  ).rejects.toSatisfy((error: unknown) => pgErrorCode(error) === '22012');
});
