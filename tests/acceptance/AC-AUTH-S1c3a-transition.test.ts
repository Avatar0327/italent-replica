import './support/exit-gate-enforced.js';
import { type Db, type Tx, exitAccountTasks, getUser, pgErrorCode, setUserStatus, sql, withTenant } from '@italent/db';
import { testDbMode, useTestDb } from '@italent/testkit';
import { describe, it, expect } from 'vitest';
import { runCommand } from '../../apps/api/src/commands.js';
import { approveTask } from '../../apps/api/src/modules/approval/actions.js';
import { registerAvatar } from '../../apps/api/src/modules/avatar/service.js';
import {
  saveAccountSettings,
  saveTask,
  defaultAccountSettings,
} from '../../apps/api/src/modules/employment/exit-account-store.js';
import { facts } from '../../apps/api/src/modules/employment/exit-account-worker.js';
import { createOrganization } from '../../apps/api/src/modules/org/write-service.js';
import { assignUserAppScope } from '../../apps/api/src/modules/permission/data-scope-admin.js';
import { approvalWorld, transferScene, TRANSFER_NODES } from './AC-APV-support.js';
import { downstreamWorld } from './AC-EXIT-downstream-support.js';
import { insertSession, rowsOf } from './support/auth-s1a.js';
import { waitUntilBlocked } from './support/auth-session.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb({ confirmationRelations: true });
const today = '2026-10-06';
const now = new Date(today + 'T01:00:00Z');
function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

// 在底层事务退出时记原始错误，避免台账回查掩盖互等。错误锁序先到 55P03，不能被当作预期业务冲突。
function traced(db: Db, codes: string[], beforeCommit?: () => Promise<void>) {
  const wrapper: Db = Object.create(db);
  wrapper.transaction = (fn, config) =>
    db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout='800ms'`);
      try {
        const result = await fn(tx);
        await beforeCommit?.();
        return result;
      } catch (error) {
        const code = pgErrorCode(error);
        if (code) codes.push(code);
        throw error;
      }
    }, config);
  return wrapper;
}

describe.skipIf(testDbMode() !== 'pg')('A10 与停用交错（真 PG，PGlite 跳过）', () => {
  it('A6 组织写入已执行、复核未开始时停用可先提交，命令在复核返回 401', async () => {
    const { db } = database();
    const w = await downstreamWorld(db, uniqueSuffix(), today);
    const { id: tenantId, timezone, name: rootName } = w.session.tenant;
    const userId = await w.applicantAccount(w.employee.id);
    const revision = (await getUser(db, userId))!.revision;
    const id = cmd().commandId;
    const ctx = {
      tenantId,
      userId,
      timezone,
      rootName,
      commandId: id,
      now,
      expectedRevision: 0,
      session: { userId, sessionId: await insertSession(db, userId), epoch: '0', lockNow: () => null },
    };
    const triggers = rowsOf<{ name: string }>(
      await db.execute(sql`SELECT tgname AS name FROM pg_trigger
      WHERE tgenabled='O' AND ((tgrelid='org_versions'::regclass AND tgname='f648_source_org')
        OR (tgdeferrable AND tginitdeferred AND tgname IN ('personnel_org_ranks_flush','flush_transaction')))
      ORDER BY 1`),
    );
    expect(triggers.map((t) => t.name)).toEqual(['f648_source_org', 'flush_transaction', 'personnel_org_ranks_flush']);
    let objectId: string | undefined;
    let returned = false;
    const raw: string[] = [];
    await expect(
      runCommand(traced(db, raw), ctx, {
        id,
        fingerprint: 'org',
        execute: async (tx) => {
          const created = await createOrganization(tx, ctx, {
            name: '并发回滚部门',
            parents: { admin: { parentId: tenantId } },
          });
          objectId = created.id;
          // 本人无在途审批，停用预取的员工与组织创建的设置行没有冲突，能在本回调返回前提交。
          await setUserStatus(traced(db, raw), { userId, status: 'disabled', expectedRevision: revision }, cmd());
          returned = true;
          return { status: 201, body: created };
        },
      }),
    ).rejects.toMatchObject({ status: 401, code: 'UNAUTHENTICATED' });
    expect(returned).toBe(true);
    expect(raw).toEqual([]);
    expect((await getUser(db, userId))?.status).toBe('disabled');
    const result = await withTenant(db, tenantId, (tx) =>
      tx.execute(sql`SELECT
      (SELECT count(*)::int FROM org_objects WHERE id=${objectId}) AS business,
      (SELECT count(*)::int FROM command_ledger WHERE command_id=${id}) AS ledger,
      (SELECT count(*)::int FROM audit_events WHERE command_id=${id}) AS audit`),
    );
    expect(rowsOf(result)).toEqual([{ business: 0, ledger: 0, audit: 0 }]);
  });
  for (const action of ['设置', '重试', '头像', '范围', '审批', 'A6 组织'] as const) {
    it.each(['本人', '停用'])('%s先行 × ' + action, async (first) => {
      const { db } = database();
      const approval = action === '审批';
      const w = approval ? undefined : await downstreamWorld(db, uniqueSuffix(), today);
      const apv = approval ? await approvalWorld(db, uniqueSuffix()) : undefined;
      const { id: tenantId, timezone, name: rootName } = apv?.tenant ?? w!.session.tenant;
      const instance = apv
        ? await (async () => {
            const scene = await transferScene(apv);
            await apv.publishedProcess({ nodes: TRANSFER_NODES });
            return apv.submit(await apv.application(scene.subject.employeeId, { departmentId: scene.to }));
          })()
        : undefined;
      const task = instance ? apv!.pending(instance)[0] : undefined;
      const userId = task?.assigneeUserId ?? (await w!.applicantAccount(w!.employee.id));
      const revision = (await getUser(db, userId))!.revision;
      const id = cmd().commandId;
      const ctx = {
        tenantId,
        userId,
        timezone,
        now,
        rootName,
        commandId: id,
        expectedRevision: action === '头像' ? 1 : (instance?.revision ?? 0),
        session: { userId, sessionId: await insertSession(db, userId), epoch: '0', lockNow: () => null },
      };
      if (action === '设置')
        await withTenant(db, tenantId, (tx) =>
          tx.execute(sql`INSERT INTO exit_account_settings(tenant_id)
     VALUES(${tenantId}) ON CONFLICT DO NOTHING`),
        );
      if (action === '重试') {
        const leave = await w!.directLeave('2026-10-11');
        await withTenant(db, tenantId, (tx) =>
          tx
            .insert(exitAccountTasks)
            .values({
              tenantId,
              userId,
              employeeId: w!.employee.id,
              businessId: leave.id,
              commandId: cmd().commandId,
              status: 'failed',
            })
            .onConflictDoUpdate({
              target: [exitAccountTasks.tenantId, exitAccountTasks.businessId],
              set: { status: 'failed' },
            }),
        );
      }
      const change = async (tx: Tx) => {
        switch (action) {
          case '设置':
            return saveAccountSettings(tx, ctx, defaultAccountSettings);
          case '重试': {
            const [before] = await tx.select().from(exitAccountTasks);
            expect(before?.status).toBe('failed');
            const after = await saveTask(tx, ctx, before!, { status: 'pending', reason: null, commandId: id });
            expect(after?.revision).toBe(before!.revision + 1);
            return after;
          }
          case '头像':
            return registerAvatar(tx, ctx, {
              filename: 'a.png',
              contentType: 'image/png',
              byteSize: 1,
              sha256: '0'.repeat(64),
            });
          case '范围':
            return assignUserAppScope(tx, ctx, userId, 'TenantBase', 0, { kind: 'default' });
          case '审批': {
            const result = await approveTask(tx, ctx, { taskId: task!.id, comment: null }, undefined);
            expect(result.status).toBe(200);
            return result.body;
          }
          case 'A6 组织':
            return createOrganization(tx, ctx, { name: '并发部门', parents: { admin: { parentId: tenantId } } });
        }
      };
      const raw: string[] = [];
      const held = barrier(),
        release = barrier();
      const pause = async () => {
        held.resolve();
        await release.promise;
      };
      const afterTakeover = approval && first === '停用';
      const admitted = barrier(),
        continueApproval = barrier();
      // 组织提交的两个延迟触发器在回调返回后运行，此时真实复核锁已持有。
      const commitFirst = first === '本人' && action === 'A6 组织';
      const own = () =>
        runCommand(traced(db, raw, commitFirst ? pause : undefined), ctx, {
          id,
          fingerprint: action,
          execute: async (tx) => {
            if (afterTakeover) {
              admitted.resolve();
              await continueApproval.promise;
            }
            const body = await change(tx);
            if (first === '本人' && !commitFirst) await pause();
            return { status: 200, body };
          },
        });
      const disable = () =>
        setUserStatus(traced(db, raw), { userId, expectedRevision: revision, status: 'disabled' }, cmd(), {
          sourceTenants: [],
          before: async (platform, tenants) => {
            if (first === '停用') await pause();
            await facts(platform.inTenant, tenants, userId, now);
          },
          after: async (platform) => {
            if (action === '重试')
              await platform.inTenant(tenantId, (tx) => tx.update(exitAccountTasks).set({ status: 'disabled' }));
          },
        });
      const observe = async (fn: () => Promise<unknown>) => {
        try {
          await fn();
          return 'ok';
        } catch (e) {
          return pgErrorCode(e) ?? (e as { code?: string }).code ?? String(e);
        }
      };
      const lead = observe(first === '本人' ? own : disable);
      expect(await Promise.race([held.promise, lead])).toBeUndefined();
      // 审批共享闸使用 try-lock。停用先行时，审批已过首次复核，等接管提交后再办理。
      const follow = observe(first === '本人' ? disable : own);
      const blocked = afterTakeover
        ? await Promise.race([admitted.promise.then(() => true), follow.then(() => false)])
        : await waitUntilBlocked(db, 1, 500);
      release.resolve();
      if (afterTakeover) {
        await lead;
        continueApproval.resolve();
      }
      const outcomes = await Promise.all([lead, follow]);
      expect(raw).not.toContain('40P01');
      expect(blocked, outcomes.join('/')).toBe(true);
      expect(outcomes).toEqual(['ok', first === '本人' ? 'ok' : 'UNAUTHENTICATED']);

      expect((await getUser(db, userId))?.status).toBe('disabled');
      const rows = await withTenant(db, tenantId, (tx) =>
        tx.execute(sql`SELECT command_id FROM command_ledger WHERE command_id=${id}`),
      );
      expect(rowsOf(rows)).toHaveLength(first === '本人' ? 1 : 0);
      if (first === '停用')
        expect(
          rowsOf(
            await withTenant(db, tenantId, (tx) =>
              tx.execute(sql`SELECT id FROM audit_events
     WHERE command_id=${id}`),
            ),
          ),
        ).toHaveLength(0);
    });
  }
});
