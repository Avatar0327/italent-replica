/**
 * AC-TRF-70（F-036 S6′ 第 4 轮，设计 §6.8，review r3 P2-2 / P2-3 / P2-4）：撤回后的目标快照。
 * 在途申请 Z 先被后批的迟到 L2 改过，再落地更早的 L1 时，先撤回 L2 的写入、得到撤回后的 Z，再用同一份快照
 * 判 DEC-120 整单跳过、匹配字段、恢复来源；之后的第三笔重建要能读懂撤回留下的来源行。全部经真实审批入口，
 * 每个反例都跑 L1 先 / L2 先两种批准顺序，两序的值与有效来源必须相同。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, multiLateScene, type Application } from './AC-TRF-70-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const orders = ['L1-L2', 'L2-L1'] as const;
type Order = (typeof orders)[number];
type Scene = Awaited<ReturnType<typeof multiLateScene>>;

/** 按顺序批准（每次取最新实例：先落地的一笔会推进在审的另一笔的实例版本，DEC-1183）。 */
async function approveInOrder(s: Scene, targets: readonly Application[], first = 0) {
  for (const [index, target] of targets.entries()) {
    const view = await s.w.instanceOf(target.id);
    expect(
      await s.approveAt({ ...target, view, taskId: s.w.pending(view)[0]!.id }, first + index),
      `第 ${first + index + 1} 笔批准后生效`,
    ).toMatchObject({ status: 'effective' });
  }
}
/** 每例三四次真实审批与落地；高负载下单例可逼近默认 30 秒，场景用例放宽（不改断言）。 */
const SCENE_TIMEOUT = 120_000;
const ordered = (order: Order, l1: Application, l2: Application) => (order === 'L1-L2' ? [l1, l2] : [l2, l1]);

/**
 * review r3 P2-2：Z 是 A 部门、无职位、甲；L1（10-05）改成 B／职位 B／乙，L2（10-07）改成 C／职位 C／丙。
 * 先批 L2 时 Z 先被改成 C／职位 C／丙；L1 落地时必须用撤回后的 A／无职位判整单跳过（不跳过），再重放 L2，
 * 最终与先批 L1 相同：C／职位 C／丙，来源 L2。
 */
async function pairScene(order: Order) {
  const s = await multiLateScene(database().db, `f036-s6p-70s2-${order}-${uniqueSuffix()}`);
  const c = await s.w.org('第三部门');
  const [positionB, positionC] = [await s.position(s.to), await s.position(c)];
  const l1 = await s.submit('2026-10-05', { departmentId: s.to, positionId: positionB, place: 乙 });
  const l2 = await s.submit('2026-10-07', { departmentId: c, positionId: positionC, place: 丙 });
  const z = await s.submit('2026-10-09', { remarks: '在途 Z' });
  await approveInOrder(s, ordered(order, l1, l2));
  const fields = async () => {
    const business = await s.w.business(z.id);
    const { departmentId, positionId, place } = business.fields as Record<string, unknown>;
    return { departmentId, positionId, place };
  };
  return {
    ids: { c, positionC, l2: l2.id },
    status: (await s.w.business(z.id)).status,
    fields: await fields(),
    origins: {
      departmentId: await s.originOf(z.id, 'departmentId'),
      positionId: await s.originOf(z.id, 'positionId'),
      place: await s.originOf(z.id, 'place'),
    },
  };
}

describe('AC-TRF-70 撤回后再判整单跳过（review r3 P2-2）', () => {
  const results = new Map<Order, Awaited<ReturnType<typeof pairScene>>>();

  it.each(orders)(
    '顺序 %s：Z 是 C／职位 C／丙，来源 L2，仍在审',
    async (order) => {
      const r = await pairScene(order);
      results.set(order, r);
      expect(r.status).toBe('in_review');
      expect(r.fields).toEqual({ departmentId: r.ids.c, positionId: r.ids.positionC, place: 丙 });
      for (const field of ['departmentId', 'positionId', 'place'] as const)
        expect(r.origins[field], field).toMatchObject({ kind: 'forward-update', source: r.ids.l2 });
    },
    SCENE_TIMEOUT,
  );

  it('两种批准顺序下 Z 的值与有效来源相同', () => {
    const [a, b] = orders.map((order) => results.get(order)!);
    const shape = (r: typeof a) => ({
      fields: { ...r!.fields, departmentId: 'C', positionId: '职位 C' },
      kinds: Object.values(r!.origins).map(({ kind, rule }) => ({ kind, rule })),
    });
    expect(shape(a)).toEqual(shape(b));
  });
});

/**
 * review r3 P2-3：员工入职序列 A；Z（10-09）换职位（部门不变）并选职务 X，序列 A 由职务 X 派生。
 * L1（10-05）同时换部门、职位并填序列 C，按 DEC-120 整单跳过 Z；L2（10-07）只把序列 A 改成 B。
 * 先批 L1 时 L2 的变动前值是 C，不命中 Z；先批 L2 时 Z 先被改成 B，L1 落地后撤回、重放不命中——
 * 两序都是 A，且 Z 的序列来源都恢复为 derive(post-sequence, X)，带派生规则与引用。
 */
async function derivedScene(order: Order) {
  const ids: Record<string, string> = {};
  const s = await multiLateScene(database().db, `f036-s6p-70s3-${order}-${uniqueSuffix()}`, {
    hire: async (job) => {
      for (const name of ['a', 'b', 'c']) ids[name] = (await job('sequences')).id;
      ids.postX = (await job('posts', { sequenceId: ids.a })).id;
      return { sequenceId: ids.a };
    },
  });
  ids.positionFrom = (await s.job('positions', { orgId: s.from, postId: ids.postX })).id;
  const positionTo = await s.position(s.to);
  const l1 = await s.submit('2026-10-05', {
    departmentId: s.to,
    positionId: positionTo,
    sequenceId: ids.c,
    place: 乙,
  });
  const l2 = await s.submit('2026-10-07', { sequenceId: ids.b });
  const z = await s.submit('2026-10-09', { departmentId: s.from, positionId: ids.positionFrom, postId: ids.postX });
  const before = await s.originOf(z.id, 'sequenceId');
  await approveInOrder(s, ordered(order, l1, l2));
  return { ids, before, after: await s.originOf(z.id, 'sequenceId'), l2: l2.id };
}

describe('AC-TRF-70 仅撤回的字段恢复原派生来源（review r3 P2-3）', () => {
  const results = new Map<Order, Awaited<ReturnType<typeof derivedScene>>>();

  it.each(orders)(
    '顺序 %s：Z 的序列是 A，来源 derive(post-sequence, X)',
    async (order) => {
      const r = await derivedScene(order);
      results.set(order, r);
      const derived = { value: r.ids.a, kind: 'derive', rule: 'post-sequence', ref: r.ids.postX };
      expect(r.before, '提交后的序列来源').toMatchObject(derived);
      expect(r.after).toMatchObject(derived);
      expect(r.after.source).not.toBe(r.l2);
    },
    SCENE_TIMEOUT,
  );

  it('两种批准顺序下 Z 的序列值与来源（含规则、引用）相同', () => {
    // 两序是两个独立租户，标识按角色换成名字再比。
    const [a, b] = orders.map((order) => {
      const { ids, after } = results.get(order)!;
      const name = (value: unknown) => Object.entries(ids).find(([, id]) => id === value)?.[0] ?? value;
      return { ...after, value: name(after.value), writerValue: name(after.writerValue), ref: name(after.ref) };
    });
    expect(a).toEqual(b);
  });
});

/**
 * review r3 P2-4：沿用仅撤回夹具（L1 整单跳过 Z、L2 只换工作地），另有更早的 L0（10-03，只填序列 S0，
 * 其后各笔都不填序列，所以 L0 的重建要改到已生效的 Z）。先批 L1、L2（两种顺序），再批 Z，
 * 使 Z 从在途转为已生效；最后在 10-13 批 L0。重建必须读懂撤回留下的来源行并照常折叠：两序 L0 都生效、
 * Z 的序列改成 S0，工作地与来源相同。
 */
async function thirdScene(order: Order) {
  const s = await multiLateScene(database().db, `f036-s6p-70s4-${order}-${uniqueSuffix()}`);
  const [positionFrom, positionTo] = [await s.position(s.from), await s.position(s.to)];
  const s0 = (await s.job('sequences')).id;
  const l0 = await s.submit('2026-10-03', { sequenceId: s0 });
  const l1 = await s.submit('2026-10-05', { departmentId: s.to, positionId: positionTo, place: 乙 });
  const l2 = await s.late('2026-10-07', 丙);
  const z = await s.submit('2026-10-09', { departmentId: s.from, positionId: positionFrom });
  await approveInOrder(s, ordered(order, l1, l2));
  await approveInOrder(s, [z], 2);
  const roles = new Map<string | null, string>([
    [l0.id, 'L0'],
    [l1.id, 'L1'],
    [l2.id, 'L2'],
    [z.id, 'Z'],
    [null, '无'],
  ]);
  const zState = async () => {
    const place = await s.originOf(z.id, 'place');
    const sequence = await s.originOf(z.id, 'sequenceId');
    return {
      place: { ...place, source: roles.get(place.source) },
      sequence: { value: sequence.value === s0 ? 'S0' : sequence.value, kind: sequence.kind },
    };
  };
  const zBefore = await zState();
  // L0 在 10-13 批准：L1、L2、Z 都在 10-12 落地，落在 L0 的 [计划日, 执行日) 区间内，L0 必须经重建才能落地。
  const view = await s.w.instanceOf(l0.id);
  const approved = await s.approveRaw({ ...l0, view, taskId: s.w.pending(view)[0]!.id }, '2026-10-13T02:00:00Z');
  expect(approved.status, await approved.clone().text()).toBe(200);
  return { zBefore, l0: await s.w.business(l0.id), failures: await s.failures(l0.id), z: await zState() };
}

describe('AC-TRF-70 撤回来源行不挡第三笔重建（review r3 P2-4）', () => {
  const results = new Map<Order, Awaited<ReturnType<typeof thirdScene>>>();

  it.each(orders)(
    '顺序 %s：Z 生效后再批 L0，L0 生效、没有失败记录，Z 的序列改成 S0',
    async (order) => {
      const r = await thirdScene(order);
      results.set(order, r);
      // Z 落地后工作地按前驱继承（L2 的 丙）；撤回只发生在 Z 在途期间。
      expect(r.zBefore.place, 'L0 批准前 Z 的工作地').toMatchObject({ value: 丙, kind: 'inherit', source: 'L2' });
      expect(r.failures).toEqual([]);
      expect(r.l0).toMatchObject({ status: 'effective' });
      expect(r.z.sequence.value).toBe('S0');
      expect(r.z.place).toEqual(r.zBefore.place);
    },
    SCENE_TIMEOUT,
  );

  it('两种批准顺序下 Z 的工作地、序列与有效来源相同', () => {
    const [a, b] = orders.map((order) => results.get(order)!);
    expect(a!.zBefore).toEqual(b!.zBefore);
    expect(a!.z).toEqual(b!.z);
  });
});

describe('AC-TRF-70 第 5 轮撤回边界', () => {
  it.each(['正序', '反序'] as const)(
    '三笔迟到%s：序列在载荷与来源账本均回到原派生值',
    async (order) => {
      const ids: Record<string, string> = {};
      const s = await multiLateScene(database().db, `f036-s6p-70-r5-chain-${uniqueSuffix()}`, {
        hire: async (job) => {
          for (const name of ['a', 'b', 'c']) ids[name] = (await job('sequences')).id;
          ids.postX = (await job('posts', { sequenceId: ids.a })).id;
          return { sequenceId: ids.a };
        },
      });
      const positionFrom = (await s.job('positions', { orgId: s.from, postId: ids.postX })).id;
      const l1 = await s.submit('2026-10-05', {
        departmentId: s.to,
        positionId: await s.position(s.to),
        sequenceId: ids.c,
      });
      const l2 = await s.submit('2026-10-06', { sequenceId: ids.c });
      const l3 = await s.submit('2026-10-07', { sequenceId: ids.b });
      const z = await s.submit('2026-10-09', { departmentId: s.from, positionId: positionFrom, postId: ids.postX });
      const derived = { value: ids.a, writerValue: ids.a, kind: 'derive', rule: 'post-sequence', ref: ids.postX };
      const before = await s.originOf(z.id, 'sequenceId');
      expect(before).toMatchObject(derived);
      const approvals = [l1, l2, l3];
      await approveInOrder(s, order === '正序' ? approvals : approvals.reverse());
      const saved = await s.w.business(z.id);
      expect(saved.status).toBe('in_review');
      expect(
        Object.keys(ids).find((name) => ids[name] === saved.fields.sequenceId),
        '载荷中的序列',
      ).toBe('a');
      expect(await s.originOf(z.id, 'sequenceId'), '折叠后的有效来源账本').toEqual(before);
    },
    SCENE_TIMEOUT,
  );

  it.each(orders)(
    '两笔迟到顺序 %s：永久撤回的职位保持继承，员工本人可以提交',
    async (order) => {
      let original = '';
      let postId = '';
      const s = await multiLateScene(database().db, `f036-s6p-70-r5-self-${uniqueSuffix()}`, {
        bindEmployee: true,
        hire: async (job, from) => {
          postId = (await job('posts')).id;
          original = (await job('positions', { orgId: from, postId })).id;
          return { positionId: original, postId };
        },
      });
      const { id: disabled } = await s.job('positions', { orgId: s.from, postId });
      const { id: enabled } = await s.job('positions', { orgId: s.from, postId });
      const l1 = await s.submit('2026-10-05', { positionId: disabled });
      const l2 = await s.submit('2026-10-07', { positionId: enabled });
      const formId = 'TenantBase.TransferMultiFormView';
      await s.w.json(
        await s.w.request(s.w.hr.id, 'PUT', `/api/tenant/employment/transfers/forms/${formId}`, {
          ifMatch: 0,
          body: { name: '合成调动表单', group: 'transfer', fieldModes: { 'preset:positionId': 'readonly' } },
        }),
      );
      const self = s.employeeUserId!;
      const profile = await s.w.json<{ employee: { revision: number } }>(
        await s.w.request(self, 'GET', '/api/tenant/self-service/profile'),
      );
      const draft = await s.w.json<{ id: string }>(
        await s.w.request(self, 'POST', `/api/tenant/employment/transfers/employees/${s.employee.id}`, {
          ifMatch: profile.employee.revision,
          body: {
            initiator: 'employee',
            transferTypeCode: 'in_department',
            formId,
            mode: 'application',
            effectiveDate: '2026-10-18',
            submit: false,
            fields: { departmentId: s.from },
          },
        }),
        201,
      );
      expect(await s.originOf(draft.id, 'positionId')).toMatchObject({ kind: 'inherit', writerValue: original });
      await s.w.json(
        await s.w.request(s.w.hr.id, 'PATCH', `/api/tenant/job/positions/${disabled}`, {
          ifMatch: 1,
          body: { enabled: false, effectiveDate: '2026-10-15' },
        }),
      );
      await approveInOrder(s, ordered(order, l1, l2));
      const saved = await s.w.business(draft.id);
      expect(saved).toMatchObject({ status: 'draft', fields: { positionId: original } });
      expect(await s.originOf(draft.id, 'positionId')).toMatchObject({ kind: 'inherit', writerValue: original });
      const submitted = await s.w.submitRaw(saved, self);
      expect(submitted.status, await submitted.clone().text()).toBe(200);
      expect(await submitted.json()).toMatchObject({ status: 'in_review', fields: { positionId: original } });
    },
    SCENE_TIMEOUT,
  );
});
