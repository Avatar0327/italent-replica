/**
 * BE-16 16a-7 修补 r2（review_r1 P2-1 / P2-2）：共享定时器上的各个作业遇到被 HR 事务持有的员工锁时，
 * 只跳过该对象、留到下一轮，不排队等锁拖住同一时间槽里后面的作业。真 PG 交错，判据见 scheduler-lock-probe.ts。
 */
import {
  eq,
  onboardingCollectionJobs,
  onboardingEntryCases,
  onboardingWelcomeJobs,
  onboardingWelcomeLetters,
  sql,
  withTenant,
  type Db,
} from '@italent/db';
import { describe, expect, it, vi } from 'vitest';
import { startEmploymentActivationScheduler } from '../../apps/api/src/modules/employment/activation-scheduler.js';
import { addPending, entryAction, entryWorld, type EntryWorld } from './AC-EN-BE2a-support.js';
import { type ExecWorld } from './AC-OA-exec-support.js';
import { transferWorld } from './AC-OA-11cb-support.js';
import { rename } from './AC-OA-items-support.js';
import { realPostgres, roundWhileEmployeeHeld, withDedicatedDb } from './support/scheduler-lock-probe.js';
import { uniqueSuffix } from './support/unique.js';
import { randomUUID } from 'node:crypto';

// 外层上限只防挂死；判定由 scheduler-lock-probe 的“观察到等锁 / stop() 完成”驱动
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const roundAt = '2026-10-03T12:00:00Z';

async function runRound(db: Db, at: string) {
  const errors: unknown[] = [];
  await startEmploymentActivationScheduler(db, { clock: () => new Date(at), onError: (e) => errors.push(e) }).stop();
  expect(errors).toEqual([]);
}

async function enableLetter(w: EntryWorld) {
  const userId = w.session.user.id;
  await withTenant(w.db, w.session.tenant.id, (tx) =>
    tx.insert(onboardingWelcomeLetters).values({
      tenantId: w.session.tenant.id,
      name: `ZZ_BE16_BUSY_${uniqueSuffix()}`,
      title: '欢迎',
      body: '{{employeeName}}',
      variables: ['employeeName'],
      enabled: true,
      createdBy: userId,
      updatedBy: userId,
    }),
  );
}

describe.skipIf(!realPostgres)('AC-EN-BE16-12 定时器遇忙锁不等待（真 PG）', () => {
  it('P2-1 采集创建：持有待入职员工行锁时跳过该作业，同轮其他员工的欢迎信照常推进，释放后下一轮正常处理', async () => {
    await withDedicatedDb(async (db) => {
      const w = await entryWorld(db, 'ZZ_BE16_BUSY_COLL');
      const tenantId = w.session.tenant.id;
      await enableLetter(w);
      // 两个待入职（采集作业到期，入职日在未来所以不落地）+ 一个已办理入职（欢迎信作业，排在采集创建之后）
      const heldPending = await addPending(w, '2026-10-20', 'ZZ_BE16_BUSY_HELD');
      const freePending = await addPending(w, '2026-10-20', 'ZZ_BE16_BUSY_FREE');
      const hired = await addPending(w, '2026-09-29', 'ZZ_BE16_BUSY_HIRED');
      expect((await entryAction(w, hired.recordId, 'complete', { probation: false })).status).toBe(200);

      const caseOf = async (employeeId: string) => {
        const [row] = await withTenant(db, tenantId, (tx) =>
          tx.select().from(onboardingEntryCases).where(eq(onboardingEntryCases.employeeId, employeeId)),
        );
        return row!.id;
      };
      const collectionJob = async (employeeId: string) => {
        const caseId = await caseOf(employeeId);
        const rows = await withTenant(db, tenantId, (tx) =>
          tx.select().from(onboardingCollectionJobs).where(eq(onboardingCollectionJobs.caseId, caseId)),
        );
        return rows[0]!;
      };
      const welcomeJob = async (employeeId: string) => {
        const caseId = await caseOf(employeeId);
        const rows = await withTenant(db, tenantId, (tx) =>
          tx.select().from(onboardingWelcomeJobs).where(eq(onboardingWelcomeJobs.caseId, caseId)),
        );
        return rows[0]!;
      };
      expect(await collectionJob(heldPending.employee.id)).toMatchObject({ status: 'pending', attempts: 0 });
      expect(await welcomeJob(hired.employee.id)).toMatchObject({ status: 'pending', attempts: 0 });

      await roundWhileEmployeeHeld(
        { db, tenantId, employeeId: heldPending.employee.id, clock: () => new Date(roundAt) },
        async ({ blocked, finished, errors }) => {
          expect(blocked).toEqual([]);
          // 走到这里说明 stop() 在持锁事务释放之前已经完成
          expect(finished).toBe(true);
          expect(errors).toEqual([]);
          // 被锁的作业原样留给下一轮：状态与尝试次数都不动
          expect(await collectionJob(heldPending.employee.id)).toMatchObject({ status: 'pending', attempts: 0 });
          // 同轮其他员工照常推进：另一个待入职的采集作业已消费，排在后面的欢迎信也已推进
          expect(await collectionJob(freePending.employee.id)).toMatchObject({ attempts: 1 });
          expect(await welcomeJob(hired.employee.id)).toMatchObject({ status: 'awaiting_delivery', attempts: 1 });
        },
      );
      // 释放后的下一轮：被跳过的作业正常处理一次（不是重复处理其他员工）
      await runRound(db, '2026-10-03T13:00:00Z');
      expect(await collectionJob(heldPending.employee.id)).toMatchObject({ attempts: 1 });
      expect((await collectionJob(heldPending.employee.id)).status).not.toBe('pending');
      expect(await collectionJob(freePending.employee.id)).toMatchObject({ attempts: 1 });
    });
  });
});

/** 可信夹具：给申请人建管理单元（含下级）并挂到其 TenantBase 应用范围；定时入口走产品默认的真实范围链。 */
async function grantManagement(w: ExecWorld, orgIds: readonly string[]) {
  const mou = randomUUID();
  await withTenant(w.db, w.tenant.id, async (tx) => {
    await tx.execute(sql`INSERT INTO permission_mous(id,tenant_id,code,name)
      VALUES (${mou}::uuid,${w.tenant.id},${`BUSY_${mou.slice(0, 8)}`},'合成管理单元')`);
    for (const orgId of orgIds)
      await tx.execute(sql`INSERT INTO permission_mou_org_refs(tenant_id,mou_id,org_id,include_descendants)
        VALUES (${w.tenant.id},${mou}::uuid,${orgId}::uuid,true)`);
    await tx.execute(sql`INSERT INTO permission_user_app_scopes(tenant_id,user_id,app_code,kind,mou_id)
      VALUES (${w.tenant.id},${w.hr.id}::uuid,'TenantBase','mou',${mou}::uuid)`);
  });
}

/** 与组织调整同库的另一租户里，排在组织调整之后的欢迎信作业：同轮能否推进，就是“定时槽没被拖住”的哨兵。 */
async function welcomeSentinel(db: Db) {
  const w = await entryWorld(db, 'ZZ_BE16_BUSY_SENTINEL');
  await enableLetter(w);
  const hired = await addPending(w, '2026-09-29', 'ZZ_BE16_BUSY_SENTINEL_HIRED');
  expect((await entryAction(w, hired.recordId, 'complete', { probation: false })).status).toBe(200);
  const status = async () => {
    const rows = await withTenant(db, w.session.tenant.id, (tx) => tx.select().from(onboardingWelcomeJobs));
    return rows.map(({ status: value, attempts }) => ({ status: value, attempts }));
  };
  expect(await status()).toEqual([{ status: 'pending', attempts: 0 }]);
  return { status };
}

describe.skipIf(!realPostgres)('AC-EN-BE16-12 定时器遇忙锁不等待：到期组织调整（真 PG）', () => {
  it('P2-2a 调动明细：调动员工行锁被持有时本次尝试结束，不计失败；同轮后续作业推进，释放后下一轮续跑', async () => {
    await withDedicatedDb(async (db) => {
      const w = await transferWorld(db, 'busy-transfer');
      const sentinel = await welcomeSentinel(db);
      const mover = await w.staff(w.a);
      const adjustment = await w.approvedWithTransfers([w.a, w.b], [[mover]]);
      await grantManagement(w, [w.subject, w.a, w.b]);
      const before = await w.transferRows(adjustment.id);

      await roundWhileEmployeeHeld(
        { db, tenantId: w.tenant.id, employeeId: mover, clock: w.clock },
        async ({ blocked, finished, errors }) => {
          expect(blocked).toEqual([]);
          expect(finished).toBe(true);
          expect(errors).toEqual([]);
          // 遇忙不是业务失败：明细行与单头都没有结果，也没有失败计数
          expect(await w.transferRows(adjustment.id)).toEqual(before);
          expect(await w.failures(adjustment.id)).toEqual([]);
          expect((await w.headRow(adjustment.id)).failure_count ?? 0).toBe(0);
          // 同轮排在组织调整之后的作业照常推进
          expect(await sentinel.status()).toEqual([{ status: 'awaiting_delivery', attempts: 1 }]);
        },
      );
      await runRound(db, w.clock().toISOString());
      const [row] = await w.transferRows(adjustment.id);
      expect(row).toMatchObject({ execution_result: 1, execution_reason: null });
      expect((await w.currentRecord(mover))?.department_id).toBe(w.b);
    });
  });

  it('P2-2b 组织变更新增任职联动页：页内员工行锁被持有时本次尝试结束，不计失败；同轮后续作业推进，释放后下一轮续跑', async () => {
    await withDedicatedDb(async (db) => {
      const w = await transferWorld(db, 'busy-linkage');
      const sentinel = await welcomeSentinel(db);
      const department = await w.org('ZZ_BUSY_联动部门', w.a);
      const staff = await w.staff(department);
      const adjustment = await w.approved(
        [w.a],
        [rename(department, { name: 'ZZ_BUSY_联动新名', addEmployment: true })],
      );
      await grantManagement(w, [w.subject, w.a]);

      await roundWhileEmployeeHeld(
        { db, tenantId: w.tenant.id, employeeId: staff, clock: w.clock },
        async ({ blocked, finished, errors }) => {
          expect(blocked).toEqual([]);
          expect(finished).toBe(true);
          expect(errors).toEqual([]);
          // 遇忙不是业务失败：没有该员工的联动失败记录，任职履历里也没有新增的联动记录
          expect(await w.failures(adjustment.id)).toEqual([]);
          expect((await w.records(staff)).map((row) => row.kind)).toEqual(['hire']);
          expect(await sentinel.status()).toEqual([{ status: 'awaiting_delivery', attempts: 1 }]);
        },
      );
      await runRound(db, w.clock().toISOString());
      expect((await w.records(staff)).map((row) => row.kind)).toEqual(['hire', 'org_adjustment']);
      expect(await w.failures(adjustment.id)).toEqual([]);
    });
  });
});
