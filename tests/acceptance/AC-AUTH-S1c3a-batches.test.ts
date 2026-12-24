import { type Db, sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it, vi } from 'vitest';
import * as commands from '../../apps/api/src/commands.js';
import { submitHandoverBatch } from '../../apps/api/src/modules/employment/exit-handover-batch.js';
import { submitPreparationBatch } from '../../apps/api/src/modules/onboarding/preparation-batch.js';
import { startIntegrationBatch } from '../../apps/api/src/modules/onboarding/integration-commands-batch.js';
import type { TenantRouteDeps } from '../../apps/api/src/routes.js';
import { insertSession, newTenant, newUser, member, rowsOf } from './support/auth-s1a.js';
import { cmd, allowAll } from './support/tenant-api.js';

const database = useTestDb();
it.each(['移交', '准备', '融入'])('A3 %s清单刚提交、独立回查前会话失效，不披露总回执', async (kind) => {
  const { db } = database();
  const { id: tenantId, timezone } = await newTenant(db);
  const { id: userId } = await newUser(db);
  await member(db, tenantId, userId);
  const sessionId = await insertSession(db, userId);
  const id = cmd().commandId;
  const ctx = {
    tenantId,
    userId,
    timezone,
    commandId: id,
    expectedRevision: 0,
    now: new Date(),
    session: { sessionId, userId, epoch: '0', lockNow: () => null },
  };
  const deps = { db, clock: () => ctx.now, authorize: allowAll } as TenantRouteDeps;
  const fingerprint = kind === '融入' ? { commandType: kind, targets: [], revision: 0 } : kind;
  const saved = { status: 200 as const, body: { items: [] } };
  await commands.runCommand(db, ctx, { id, fingerprint, execute: async () => saved });
  // 隔离清单的业务鉴权。保留真实清单事务和之后的 replayAfterFailure、guard、查询。
  const run = commands.runCommand;
  const manifest = vi.spyOn(commands, 'runCommand').mockImplementationOnce(async (db: Db, actor, command) => {
    const { guard: _guard, ...rest } = command;
    const receipt = await run(db, actor, rest);
    await db.execute(
      sql`UPDATE auth_sessions SET revoked_at=clock_timestamp(),revoke_reason='logout' WHERE id=${sessionId}`,
    );
    return receipt;
  });
  try {
    const request =
      kind === '融入'
        ? startIntegrationBatch(deps, ctx, id, [], kind)
        : kind === '准备'
          ? submitPreparationBatch(
              deps,
              ctx,
              id,
              fingerprint,
              { targets: [], values: {} },
              { requireHandler: async () => {}, complete: vi.fn() },
            )
          : submitHandoverBatch(deps, ctx, id, fingerprint, []);
    await expect(request).rejects.toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
    expect(manifest).toHaveBeenCalledTimes(1);
    const count = await withTenant(db, tenantId, (tx) =>
      tx.execute(sql`SELECT count(*)::int AS n FROM command_ledger`),
    );
    expect(rowsOf(count)).toEqual([{ n: 2 }]);
  } finally {
    manifest.mockRestore();
  }
});
