/**
 * AC-TRF-76（F-640 ④，DEC-1146，设计 §6.6「部门 / 职位成对」、§6.9）：
 * 本人调动 L 的职位覆盖在落地时因部门适用性回落后，L 的部门变更（A → B）按值匹配传播给同周期的后序业务，
 * 后序业务显式写着“部门 A / 职位 P”时，替换成“部门 B / 职位 P”在它的生效日不成对（P 属于 A）。
 * 此时 L 整单记 REBUILD_REQUIRED 交 HR 手工重建：零写入、不写出非法组合、回执带提示；
 * 在途申请（late-forward）与已生效独立业务（late-rebuild-plan）两条路径同口径。
 *
 * 场景：员工原任职在部门 A、职位 P。L：本人调动到部门 B、职位 Q（Q 属于 B），计划日 10-05；L 审批前 Q 改属部门 C
 * （10-07 生效），10-10 迟到落地时 Q 不再适用于 B，职位覆盖回落。后序业务 D（10-08，同周期）显式 A / P。
 * DEC-1158 / DEC-1165：对 D 不可见的操作人把 D 当作不存在（不是目标、不参与成对检查），L 照常生效，D 不改写；
 * 与“没有 D”同一回执，不因 D 的组合是否成对而不同。
 */
import { and, employmentActivationAttempts as attempts, eq, withTenant, type Db } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { BASE, ok, selfWorld, snapshotOf } from './AC-TRF-F036S4-support.js';
import { landingState } from './AC-ORG-38-support.js';
import { orgScope, revocable } from './support/revocable-rights.js';
import { tenantApi } from './support/tenant-api.js';

const database = useTestDb();
const OWN = '/api/tenant/self-service/transfer';
const PLANNED = '2026-10-05';
const MOVED = '2026-10-07';
const DRAFT_DAY = '2026-10-08';
const DISABLED_FROM = '2026-10-06';
const LAND_AT = '2026-10-10T02:00:00Z';

type Later = 'inflight' | 'landed' | 'none';

async function scene(
  db: Db,
  label: string,
  later: Later,
  scopeOf: 'full' | 'target-only' = 'full',
  /** true：D 保存之后，职位 P 自 D 之前（10-06）起停用，D 的生效日读不到 P，F-640 第 2 轮 P2-5）。 */
  disableP = false,
) {
  const s = await selfWorld(db, label);
  const { w } = s;
  const target = await w.org('合成调入部门 B');
  const elsewhere = await w.org('合成改属部门 C');
  const post = await s.jobs.post();
  const position = await s.jobs.position(post); // P：属于 A（s.source）
  const incoming = await s.jobs.position(post, target); // Q：属于 B
  // disableP：原任职不占 P，P 才允许自 D 之前的日期起停用（有在岗人员的职位禁止停用，DEC-016）；D 是唯一显式写 P 的记录。
  const person = await s.employee('合成员工', disableP ? {} : { positionId: position, postId: post });
  await person.positionEdit(true);
  await person.orgScope(s.source, target); // 员工选得到调入部门 B 与其中的职位 Q

  // 已生效的独立业务 D：先于 L 建好（时钟拨到 10-08 直接生效），显式 A / P。
  let landedId: string | undefined;
  if (later === 'landed') {
    w.setNow(`${DRAFT_DAY}T01:00:00Z`);
    const current = await w.json<{ revision: number }>(
      await w.request(w.hr.id, 'GET', `${BASE}/employees/${person.employeeId}`),
    );
    landedId = (
      await w.json<{ id: string }>(
        await w.request(w.hr.id, 'POST', `${BASE}/employees/${person.employeeId}/businesses`, {
          ifMatch: current.revision,
          body: {
            kind: 'transfer',
            mode: 'direct',
            effectiveDate: DRAFT_DAY,
            fields: { departmentId: s.source, positionId: position, remarks: '后序业务' },
          },
        }),
        201,
      )
    ).id;
    w.setNow('2026-10-01T01:00:00Z');
  }

  const profile = await w.json<{ employee: { revision: number } }>(
    await s.api.request('GET', '/api/tenant/self-service/profile', w.as(person.userId)),
  );
  const own = await w.json<{ id: string }>(
    await s.api.request('POST', OWN, {
      ...w.as(person.userId),
      ifMatch: profile.employee.revision,
      idempotencyKey: `f640-4-own-${label}`,
      body: { effectiveDate: PLANNED, fields: { departmentId: target, positionId: incoming } },
    }),
    201,
  );
  const instance = await w.instanceOf(own.id, person.userId);

  // Q 改属部门 C：L 在计划日（10-05）适用，实际执行日（10-10）不再适用于 B。
  const jobPath = `/api/tenant/job/positions/${incoming}`;
  const job = await w.json<{ revision: number }>(await w.request(w.hr.id, 'GET', jobPath));
  await ok(
    await w.request(w.hr.id, 'PATCH', jobPath, {
      ifMatch: job.revision,
      body: { orgId: elsewhere, effectiveDate: MOVED },
    }),
  );

  // 同周期的在途草稿 D：部门 A（等于 L 的变动前值），职位显式 P。
  const draft =
    later === 'inflight'
      ? await w.application(
          person.employeeId,
          { departmentId: s.source, positionId: position },
          { effectiveDate: DRAFT_DAY },
        )
      : undefined;
  if (disableP) {
    const positionPath = `/api/tenant/job/positions/${position}`;
    const current = await w.json<{ revision: number }>(await w.request(w.hr.id, 'GET', positionPath));
    await ok(
      await w.request(w.hr.id, 'PATCH', positionPath, {
        ifMatch: current.revision,
        body: { enabled: false, effectiveDate: DISABLED_FROM },
      }),
    );
  }
  const snapshot = async () => ({
    landing: await landingState(db, w.tenant.id, person.employeeId),
    draft: draft ? await snapshotOf(s, draft.id) : undefined,
    landed: landedId ? (await w.business(landedId)).fields : undefined,
  });
  const before = await snapshot();

  // 操作人：入口放行，命令内按收窄后的任职范围复核。full = 覆盖 A 与 B；target-only = 只覆盖 B（看不到 D 所在的 A）。
  const { rights, authorize } = revocable();
  const api = tenantApi(db, { authorize, clock: w.clock });
  const restrict = (orgIds: readonly string[]) => {
    rights.objectScopes = {
      [MODULE_OBJECTS.employmentRecord.code]: {
        ...orgScope(w.tenant.id, '2026-10-10', ...orgIds),
        terms: [{ dimension: 'organization', orgIds, personIds: [] }],
      },
    };
    // 读取入口（事务外）也按同一范围解析，详情与待办的公开投影才按收窄后的范围裁剪。
    rights.entryScope = rights.objectScopes[MODULE_OBJECTS.employmentRecord.code];
  };
  restrict(scopeOf === 'full' ? [s.source, target] : [target]);
  w.setNow(LAND_AT);
  const approve = () =>
    api.request('POST', `/api/tenant/approval/tasks/${w.pending(instance)[0]!.id}/approve`, {
      ...w.as(s.reviewer.userId),
      ifMatch: instance.revision,
      body: {},
    });
  /** replay：同键同 If-Match 的原样重放（第 3 轮 P2-4）；缺省每次新键、取当前 revision。 */
  const retry = async (replay?: { readonly key: string; readonly revision: number }) =>
    api.request('POST', `${BASE}/businesses/${own.id}/activation/retry`, {
      ...w.as(w.hr.id),
      ifMatch: replay?.revision ?? (await w.business(own.id)).revision,
      ...(replay ? { idempotencyKey: replay.key } : {}),
      body: {},
    });
  /** L 的状态与激活失败记录（触发、原因、明细，按尝试顺序）。 */
  const failures = async () => {
    const business = await w.business(own.id);
    const rows = await withTenant(db, w.tenant.id, (tx) =>
      tx
        .select({ trigger: attempts.trigger, reason: attempts.reason, detail: attempts.detail })
        .from(attempts)
        .where(and(eq(attempts.tenantId, w.tenant.id), eq(attempts.businessId, own.id), eq(attempts.outcome, 'failed')))
        .orderBy(attempts.attemptNo),
    );
    return { status: business.status, activation: (business as { activation?: unknown }).activation, attempts: rows };
  };
  /** 以 HR 身份、按当前 restrict 的范围发起的真实 GET（详情、生效待办）。 */
  const read = async (path: string) => {
    const response = await api.request('GET', `${BASE}${path}`, { ...w.as(w.hr.id) });
    expect(response.status, await response.clone().text()).toBe(200);
    return response.json() as Promise<Record<string, Record<string, unknown> | undefined>>;
  };
  return { s, own, draft, landedId, target, before, snapshot, approve, retry, failures, restrict, read };
}

async function approveAndRetry(x: Awaited<ReturnType<typeof scene>>) {
  const approved = await x.approve();
  expect(approved.status, await approved.clone().text()).toBe(200);
  if ((await x.s.w.business(x.own.id)).status !== 'effective') await ok(await x.retry());
}

describe('AC-TRF-76 部门传播后后序业务部门 / 职位不成对：L 整单 REBUILD_REQUIRED（DEC-1146）', () => {
  it.each(['inflight', 'landed'] as const)(
    '后序业务是%s：有权 HR 审批并重试，L 记 REBUILD_REQUIRED（带提示），零写入，不写出非法组合',
    async (later) => {
      const x = await scene(database().db, `f640-4-${later}`, later);
      await approveAndRetry(x);
      const failure = await x.failures();
      expect(failure).toMatchObject({
        status: 'approved',
        activation: { status: 'failed', failureReason: 'REBUILD_REQUIRED' },
      });
      expect(failure.attempts.at(-1)).toMatchObject({
        reason: 'REBUILD_REQUIRED',
        detail: { pairBroken: true, hint: expect.any(String) },
      });
      expect(await x.snapshot(), '载荷、时间轴、来源、命令台账、D 的字段都不动').toEqual(x.before);
    },
  );

  it.each(['inflight', 'landed'] as const)(
    '成对检查与落地校验同口径：后序业务（%s）的保留职位 P 在 D 生效日已停用，L 整单 REBUILD_REQUIRED，零写入',
    async (later) => {
      const x = await scene(database().db, `f640-r2-5-${later}`, later, 'full', true);
      await approveAndRetry(x);
      const failure = await x.failures();
      expect(failure).toMatchObject({
        status: 'approved',
        activation: { status: 'failed', failureReason: 'REBUILD_REQUIRED' },
      });
      expect(failure.attempts.at(-1)).toMatchObject({ reason: 'REBUILD_REQUIRED', detail: { pairBroken: true } });
      expect(await x.snapshot(), '目标零写入').toEqual(x.before);
    },
  );

  it.each(['inflight', 'landed'] as const)(
    'P2-6：有权 HR 经公开入口（重试回执、详情、待办）收到成对原因与提示；失去目标权限后只剩通用 REBUILD_REQUIRED（%s）',
    async (later) => {
      const x = await scene(database().db, `f640-r2-6-${later}`, later);
      const approved = await x.approve();
      expect(approved.status, await approved.clone().text()).toBe(200);
      const retried = await x.retry();
      expect(retried.status, await retried.clone().text()).toBe(200);
      const hinted = {
        status: 'failed',
        failureReason: 'REBUILD_REQUIRED',
        details: { pairBroken: true, hint: expect.any(String) },
      };
      expect((await retried.json()).activation, '重试回执').toMatchObject(hinted);
      expect((await x.read(`/businesses/${x.own.id}`)).activation, '详情').toMatchObject(hinted);
      const todo = async () =>
        ((await x.read('/activation-todos')).items as unknown as { id: string; activation: object }[]).find(
          ({ id }) => id === x.own.id,
        );
      expect((await todo())?.activation, '待办').toMatchObject(hinted);

      // 同一份失败记录，目标范围收窄到看不到 D 之后：公开入口只剩通用原因，不带成对提示（DEC-1147）。
      x.restrict([x.target]);
      const generic = { status: 'failed', failureReason: 'REBUILD_REQUIRED' };
      const detail = (await x.read(`/businesses/${x.own.id}`)).activation;
      const listed = (await todo())?.activation;
      for (const activation of [detail, listed]) {
        expect(activation).toMatchObject(generic);
        expect(activation).not.toHaveProperty('details');
      }
    },
  );

  it.each(['inflight', 'landed'] as const)(
    '第 3 轮 P2-4：重试回执的成对提示经同一投影出口；撤销 D 的范围后同键重放，与同一读者的详情、待办一致，不再带提示（%s）',
    async (later) => {
      const x = await scene(database().db, `f640-r3-4-${later}`, later);
      const approved = await x.approve();
      expect(approved.status, await approved.clone().text()).toBe(200);
      const replay = { key: `f640-r3-4-key-${later}`, revision: (await x.s.w.business(x.own.id)).revision };
      const first = await x.retry(replay);
      expect(first.status, await first.clone().text()).toBe(200);
      const hinted = { status: 'failed', failureReason: 'REBUILD_REQUIRED' };
      const firstActivation = (await first.json()).activation as Record<string, unknown>;
      expect(firstActivation).toMatchObject({ ...hinted, details: { pairBroken: true, hint: expect.any(String) } });
      expect(JSON.stringify(firstActivation), '回执不外露目标标识').not.toContain('pairTarget');

      // 只收回 D 的范围，L 自身的读写权限不动：同键同请求重放。
      x.restrict([x.target]);
      const replayed = await x.retry(replay);
      expect(replayed.status, await replayed.clone().text()).toBe(200);
      const replayActivation = (await replayed.json()).activation as Record<string, unknown>;
      const detail = (await x.read(`/businesses/${x.own.id}`)).activation;
      const listed = (
        (await x.read('/activation-todos')).items as unknown as { id: string; activation: object }[]
      ).find(({ id }) => id === x.own.id)?.activation;
      for (const [name, activation] of [
        ['重放回执', replayActivation],
        ['详情', detail],
        ['待办', listed],
      ] as const) {
        expect(activation, name).toMatchObject(hinted);
        expect(activation, name).not.toHaveProperty('details');
      }
    },
  );

  it('对照：没有后序业务时 L 正常生效（回落的职位不引入组合问题）', async () => {
    const x = await scene(database().db, 'f640-4-none', 'none');
    await approveAndRetry(x);
    expect(await x.s.w.business(x.own.id)).toMatchObject({
      status: 'effective',
      record: { fields: { departmentId: x.target } },
    });
  });

  it.each(['inflight', 'landed'] as const)(
    'DEC-1158 / DEC-1165：只覆盖 B 的操作人看不到 D（%s）：D 不是目标，不参与成对检查，L 照常生效，D 不动',
    async (later) => {
      const x = await scene(database().db, `f640-4-hidden-${later}`, later, 'target-only');
      await approveAndRetry(x);
      const failure = await x.failures();
      expect(failure).toMatchObject({ status: 'effective', activation: null, attempts: [] });
      const after = await x.snapshot();
      expect(after.draft, 'D（在途）载荷、来源、审计行数不动').toEqual(x.before.draft);
      expect(after.landed, 'D（已落地）字段不动').toEqual(x.before.landed);
    },
  );
});
