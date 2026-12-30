/** DEC-1592：锁单后预读、判权后直接写，提交按当前权限检查基线。 */
import { randomUUID } from 'node:crypto';
import { sql, type Tx } from '@italent/db';
import { addDays } from '@italent/domain';
import { testDbMode, useTestDb } from '@italent/testkit';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createEmploymentBusiness } from '../../apps/api/src/modules/employment/write-service.js';
import { updateOrganization } from '../../apps/api/src/modules/org/write-service.js';
import * as baseline from '../../apps/api/src/modules/org-adjustment/baseline.js';
import * as hidden from '../../apps/api/src/modules/org-adjustment/hidden-rows.js';
import { loadAdjustment } from '../../apps/api/src/modules/org-adjustment/service.js';
import * as access from '../../apps/api/src/modules/org-adjustment/transfer-access.js';
import { loadTransfers } from '../../apps/api/src/modules/org-adjustment/transfer-items-store.js';
import { rebaseTransferRows } from '../../apps/api/src/modules/org-adjustment/transfer-rebase.js';
import { APV_TODAY } from './AC-APV-support.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { BASE, bodyOf, expectError, only } from './AC-OA-head-support.js';
import { rename } from './AC-OA-items-support.js';
import { resultRows } from './AC-ORG-people-support.js';
import { withHeldLock } from './support/pg-interleave.js';

const testDb = useTestDb();
const pg = testDbMode() === 'pg';
const reason = 'ORG_ADJUSTMENT_BASELINE_CHANGED';
const start = addDays(APV_TODAY, -14);
type Section = 'org' | 'transfer';
type Version = { base: string; revision: number };

afterEach(() => {
  vi.restoreAllMocks();
});

async function fixture(section: Section, whole: boolean) {
  const w = await transferWorld(testDb().db, 'oa26-f799');
  const unit = await w.orgOn('合成来源', w.a, start);
  const { id } = await w.created(w.headBody({ adjustmentRange: [w.a, w.b] }));
  const org = section === 'org';
  const employee = org ? undefined : await w.employee('合成调动员工');
  if (employee) await w.hire(employee.id, { departmentId: w.a }, { effectiveDate: start });
  const added = employee
    ? await w.transfer(id, w.transferBody(employee.id, { orgId: w.b }))
    : await w.item(id, rename(unit));
  const itemId = added.items[0]!.id;
  const key = randomUUID();
  const path = BASE + '/' + id + (whole ? '/rebase' : '/items/' + section + '/' + itemId + '/rebase');
  const refresh = () => w.call('POST', path, { ifMatch: added.revision, body: {}, idempotencyKey: key });
  const stored = async (): Promise<Version> => {
    if (org) {
      const [row] = await w.rows(id);
      return { base: row!.base_version_id!, revision: row!.base_org_revision! };
    }
    const [row] = await w.transferRows(id);
    return { base: row!.base_record_id, revision: row!.base_employee_revision };
  };
  const initial = await stored();
  w.access.org = only(w.a, w.b, unit);
  if (employee) {
    const orgIds = [w.a, w.b, unit];
    w.access.employment = {
      ...only(...orgIds),
      terms: [{ dimension: 'management', orgIds, personIds: [employee.id] }],
    };
  }
  // 经真实写服务追加两版。任职的两次调动都不晚于夹具时钟，当前部门与调整生效日部门一致。
  const advance = async (tx: Tx, prior: Version, outside: boolean): Promise<Version> => {
    const first = prior.revision === initial.revision;
    const effectiveDate = addDays(APV_TODAY, first ? -1 : 0);
    const ctx = {
      tenantId: w.tenant.id,
      userId: w.hr.id,
      timezone: w.tenant.timezone,
      now: w.clock(),
      commandId: randomUUID(),
      expectedRevision: prior.revision,
    };
    if (employee) {
      const inside = first ? unit : w.a;
      const saved = await createEmploymentBusiness(tx, ctx, employee.id, {
        kind: 'transfer',
        mode: 'direct',
        effectiveDate,
        fields: { departmentId: outside ? w.subject : inside },
      });
      return { base: saved.id, revision: saved.employeeRevision };
    }
    const saved = await updateOrganization(tx, { ...ctx, rootName: '合成租户' }, unit, {
      effectiveDate,
      name: '合成外部变更' + prior.revision,
      addEmployment: false,
      ...(outside ? { parents: { admin: { parentId: w.subject } } } : {}),
    });
    // headWorld 的范围提供器接受已展开的组织集合，按新行政上级同步调整。
    if (saved.parents.admin?.parentId === w.subject) w.access.org = only(w.a, w.b);
    return { base: saved.versionId, revision: saved.revision };
  };
  const audits = () =>
    w.inTenant(async (tx) =>
      resultRows<{ action: string }>(
        await tx.execute(sql`SELECT action FROM audit_events
      WHERE command_id=${key} ORDER BY id`),
      ),
    );
  return { w, id, itemId, key, refresh, stored, initial, advance, audits, added, whole, section };
}

type Scene = Awaited<ReturnType<typeof fixture>>;

// 只在测试中设置事务级咨询锁。保留真实授权及写服务，单行组织等第二次隐藏检查通过，调动等执行阶段的 rejudge。
function pauseAfterCheck({ section, whole }: Scene, atHidden: boolean) {
  const pause = (tx: Tx) => tx.execute(sql`SELECT pg_advisory_xact_lock(799,26)`);
  if (atHidden) {
    const check = hidden.hiddenAmong;
    vi.spyOn(hidden, 'hiddenAmong').mockImplementation(async (...args) => {
      const result = await check(...args);
      const [mode] = resultRows<{ ro: string }>(
        await args[0].execute(sql`SELECT current_setting('transaction_read_only') AS ro`),
      );
      if (mode!.ro === 'off') await pause(args[0]);
      return result;
    });
  } else if (section === 'transfer') {
    const original = access.transferGate;
    vi.spyOn(access, 'transferGate').mockImplementation((...args) => {
      const gate = original(...args);
      let calls = 0;
      return {
        ...gate,
        async rejudge(...input) {
          await gate.rejudge(...input);
          // 单行同一个 gate 先在守卫里判一次；整单的守卫另用 authorizeTransferRows。
          if (++calls === (whole ? 1 : 2)) await pause(input[0]);
        },
      };
    });
  } else if (whole) {
    const execute = baseline.rebaseAll;
    vi.spyOn(baseline, 'rebaseAll').mockImplementation(async (...args) => {
      await pause(args[0]);
      return execute(...args);
    });
  } else {
    const execute = baseline.rebaseItem;
    vi.spyOn(baseline, 'rebaseItem').mockImplementation(async (...args) => {
      await pause(args[0]);
      return execute(...args);
    });
  }
}

async function interleave(scene: Scene, outside: boolean, atHidden = false) {
  const { w, id, initial, advance } = scene;
  pauseAfterCheck(scene, atHidden);
  let headPid: number;
  let gatePid: number;
  let requestPid: number | undefined;
  let request!: Promise<Response>;
  let middle!: Version;
  let latest!: Version;
  const blockedBy = async (holder: number, lock: 'transactionid' | 'advisory') => {
    let settled = false;
    void request.then(
      () => (settled = true),
      () => (settled = true),
    );
    const deadline = Date.now() + 10_000;
    while (!settled && Date.now() < deadline) {
      const [waiter] = resultRows<{ pid: number }>(
        await w.db.execute(sql`SELECT pid FROM pg_stat_activity
          WHERE datname=current_database() AND usename=current_user AND wait_event_type='Lock'
          AND wait_event=${lock} AND ${holder}::int=ANY(pg_blocking_pids(pid))`),
      );
      if (waiter) {
        requestPid ??= waiter.pid;
        expect(waiter.pid).toBe(requestPid);
        return;
      }
    }
    if (settled) throw new Error(`等待 ${lock} 前请求已结束：${await (await request).text()}`);
    throw new Error(`未等到请求阻塞于 ${holder} 的 ${lock}`);
  };
  const response = await withHeldLock(
    {
      run: w.inTenant,
      take: async (tx) => {
        const locked = await tx.execute(sql`SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(799,26)`);
        gatePid = resultRows<{ pid: number }>(locked)[0]!.pid;
      },
      afterRelease: async (tx) => {
        if (middle) latest = await advance(tx, middle, outside);
      },
    },
    async (gate) => {
      await withHeldLock(
        {
          run: w.inTenant,
          take: async (tx) => {
            const locked = await tx.execute(
              sql`SELECT pg_backend_pid() AS pid FROM org_adjustments WHERE id=${id} FOR UPDATE`,
            );
            headPid = resultRows<{ pid: number }>(locked)[0]!.pid;
          },
          afterRelease: async (tx) => {
            middle = await advance(tx, initial, false);
          },
        },
        async () => {
          request = gate.track(scene.refresh());
          await blockedBy(headPid, 'transactionid');
        },
      );
      await blockedBy(gatePid, 'advisory');
      await gate.release();
      return request;
    },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  expect(new Set([initial.base, middle.base, latest.base]).size).toBe(3);
  expect([middle.revision, latest.revision]).toEqual([initial.revision + 1, initial.revision + 2]);
  expect(await scene.stored(), '草稿应保留锁单后、判权前读到的中间版').toEqual(middle);
}

for (const section of ['org', 'transfer'] as const) {
  for (const whole of [true, false]) {
    describe(`AC-OA-26 F-799 ${section} ${whole ? '整单' : '单行'}`, () => {
      it.skipIf(!pg).each([false, true])('判权后并发改版，移出范围=%s', async (outside) => {
        const scene = await fixture(section, whole);
        await interleave(scene, outside);
        const submit = await scene.w.submit(scene.id);
        if (outside) {
          await expectError(submit, 404, 'NOT_FOUND');
          expect(await submit.text()).not.toContain(scene.itemId);
        } else {
          await expectError(submit, 409, 'CONFLICT', reason);
          expect((await bodyOf(submit)).error?.details?.items).toEqual([{ section, itemId: scene.itemId, reason }]);
        }
      });

      if (section === 'org') {
        it.skipIf(!pg)('正式事务判完隐藏行、尚未判行组织范围时改版，仍保留预读版本', async () => {
          await interleave(await fixture(section, whole), false, true);
        });
      }

      it('刷新当前版，同键重放只记一次，回查没有额外版本，提交成功', async () => {
        const { w, id, added, key, refresh, stored, advance, initial, audits } = await fixture(section, whole);
        const current = await w.inTenant((tx) => advance(tx, initial, false));
        const response = await refresh();
        expect(response.status, await response.clone().text()).toBe(200);
        const reply = await response.json();
        const base =
          section === 'org'
            ? { baseVersionId: current.base, baseOrgRevision: current.revision }
            : { baseRecordId: current.base, baseEmployeeRevision: current.revision };
        const items = whole && section === 'transfer' ? [] : [{ ...added.items[0], ...base }];
        expect(reply).toEqual({ adjustmentId: id, revision: added.revision + 1, items });
        expect(await stored()).toEqual(current);
        const saved = await audits();
        expect(saved).toHaveLength(whole ? 2 : 1);
        const replay = await refresh();
        expect(replay.status).toBe(200);
        expect(await replay.json()).toEqual(reply);
        expect(await stored()).toEqual(current);
        expect(await audits()).toEqual(saved);
        expect(await w.revisionOf(id)).toBe(added.revision + 1);
        const result = await w.call('GET', '/api/tenant/commands/' + key + '/result');
        expect(result.status).toBe(200);
        const summary = await result.text();
        expect(JSON.parse(summary)).toMatchObject({ commandId: key, status: 'succeeded' });
        expect(summary).not.toContain(current.base);
        expect(summary).not.toMatch(/version|recordId|base\w*Revision/i);
        expect((await w.submitted(id)).approvalStatus).toBe(1);
      });

      it('请求前已移出范围，拒绝刷新且基线不变', async () => {
        const { w, id, added, refresh, stored, advance, initial, itemId, key } = await fixture(section, whole);
        const moved = await w.inTenant((tx) => advance(tx, initial, true));
        const res = await refresh();
        await expectError(res, 404, 'NOT_FOUND');
        const text = await res.text();
        expect(text).not.toContain(itemId);
        expect(text).not.toContain(moved.base);
        const failures = await w.inTenant(async (tx) =>
          resultRows(await tx.execute(sql`SELECT * FROM audit_command_failures WHERE command_id=${key}`)),
        );
        expect(failures).toMatchObject([{ http_status: 404, error_code: 'NOT_FOUND' }]);
        expect(JSON.stringify(failures)).not.toContain(moved.base);
        const summary = await w.call('GET', '/api/tenant/commands/' + key + '/result');
        expect(summary.status).toBe(200);
        expect(await summary.text()).not.toContain(moved.base);
        expect(await stored()).toEqual(initial);
        expect(await w.revisionOf(id)).toBe(added.revision);
      });

      it('生效日早于设立或入职，仍先拒绝无权请求', async () => {
        const { w, id, refresh, stored, initial } = await fixture(section, whole);
        await w.inTenant((tx) =>
          tx.execute(sql`UPDATE org_adjustments
          SET effective_date=${addDays(start, -1)}::date WHERE id=${id}`),
        );
        const allowed = w.access.org;
        if (section === 'org') w.access.org = only(w.a, w.b);
        else w.access.deniedFields.add('transferItems.departmentId');
        const res = await refresh();
        if (section === 'org') await expectError(res, 404, 'NOT_FOUND');
        else await expectError(res, 403, 'FORBIDDEN');
        if (section === 'org') {
          w.access.org = allowed;
          const authorized = whole ? await w.rebaseAll(id) : await w.rebaseItem(id, (await w.rows(id))[0]!.id);
          await expectError(authorized, 400, 'VALIDATION_FAILED', 'ORG_ADJUSTMENT_ORG_INACTIVE');
        } else {
          // HTTP 守卫已可拒绝。再直达执行阶段，防止预读缺失抢在第二次 rejudge 之前抛 400。
          const ctx = {
            tenantId: w.tenant.id,
            timezone: w.tenant.timezone,
            userId: w.hr.id,
            expectedRevision: await w.revisionOf(id),
            now: w.clock(),
            commandId: randomUUID(),
          };
          const run = w.inTenant(async (tx) => {
            const view = await loadAdjustment(tx, ctx.tenantId, id, true);
            const rows = await loadTransfers(tx, ctx.tenantId, id);
            const gate = access.transferGate(w, ctx);
            return rebaseTransferRows(tx, ctx, view!, rows, gate, whole ? 'all' : 'single');
          });
          await expect(run).rejects.toMatchObject({ code: 'FORBIDDEN' });
        }
        expect(await stored()).toEqual(initial);
      });
    });
  }
}
