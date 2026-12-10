/**
 * AC-TRF-71（F-036 S6′，DEC-1016 / DEC-1147）：多笔迟到的披露口径。
 * ① LATE_AFTER_TERMINATION：原因码与文案只给对该离职有权的读者，受限读者见通用结果；同一受限身份有 / 无隐藏离职，
 *    审批回执、详情、待办除 L 的状态外逐字一致（DEC-1164：状态差异是已接受的披露例外），重试回执的状态码与原文逐字一致
 *    （review r3 P2-1，DEC-1194）；有权者重试仍见具体原因（DEC-1143②）；
 * ②（第 1 轮的“三种视角回执逐字相同”已被 ① 取代）
 * ③ 第二次重建（同一周期的第二笔迟到）与第一次一样经 requireRebuildTarget：范围外或没有字段写权时整单拒绝、零写入。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { 乙, 丙, multiLateScene, type MultiLateScene } from './AC-TRF-70-support.js';
import { ruleFailure } from './AC-TRF-73-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

type Control = 'hidden-termination' | 'no-termination';

async function responseText(response: Response) {
  return { status: response.status, text: await response.text() };
}

/**
 * 同一受限身份（调入部门范围 + 本人创建的 L，无工作地写权）批准并重试 L，两组只差一条看不到的离职：
 * `hidden-termination`：10-07 有看不到的离职，L 位置在离职之后，内部失败 LATE_AFTER_TERMINATION；
 * `no-termination`：没有离职，L 正常生效（DEC-1164 接受的状态差异对照）。
 */
async function receiptsOf(label: string, control: Control) {
  const s = await multiLateScene(database().db, label);
  const l = await s.late('2026-10-05', 乙);
  if (control === 'hidden-termination') {
    // 离职由调出负责人办理：受限读者（HR 身份）不是创建人，按数据范围看不到这条离职记录。
    const current = await s.w.json<{ revision: number }>(
      await s.w.request(s.head.userId, 'GET', `/api/tenant/employment/employees/${s.employee.id}`),
    );
    await s.w.json(
      await s.w.request(s.head.userId, 'POST', `/api/tenant/employment/employees/${s.employee.id}/businesses`, {
        ifMatch: current.revision,
        body: { kind: 'leave', mode: 'direct', lastWorkDate: '2026-10-07', fields: {} },
      }),
      201,
    );
  }
  // 受限读者：看不到离职所在部门，也没有工作地写权；重试权限与对本人创建的 L 的范围保留。
  s.restrict([s.to], { writePlace: false, own: true });
  const approve = await s.approveRaw(l, '2026-10-12T02:00:00Z');
  /** 状态码 + 响应原文（只把随机标识、租户标签、时间戳归一，其余字节原样保留）。 */
  const raw = async (response: { status: number; text: string | (() => Promise<string>) }) => ({
    status: response.status,
    text: (typeof response.text === 'string' ? response.text : await response.text())
      .replaceAll(label, 'LABEL')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'ID')
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, 'TIME')
      .replace(/APV_[0-9a-f]{32}/g, 'JOB'),
  });
  const restricted = {
    approval: await raw(approve),
    detail: await raw(await s.readAs(`/businesses/${l.id}`)),
    retry: await responseText(await s.retry(l, '2026-10-12T03:00:00Z')),
    todos: await raw(await s.readAs('/activation-todos')),
  };
  s.unrestrict();
  const command = { key: uniqueSuffix(), revision: (await s.w.business(l.id)).revision };
  const entitled = {
    detail: await s.readAs(`/businesses/${l.id}`),
    todos: await s.readAs('/activation-todos'),
    // 有权者自己重试：重试确实进入重试逻辑并再次失败，原因码照常给出。
    retry: await responseText(await s.retry(l, '2026-10-12T04:00:00Z', command)),
    failures: await s.failures(l.id),
    business: await s.w.business(l.id),
  };
  return { restricted, entitled, l, s, command };
}

describe('AC-TRF-71 DEC-1016 / DEC-1147 / DEC-1164 披露：LATE_AFTER_TERMINATION', () => {
  // 同一文件里每个场景单独成 it（同一 it 内连建两个场景会让第二个场景的离职建单撞时钟），结果留在 Map 里比对。
  const results = new Map<Control, Awaited<ReturnType<typeof receiptsOf>>>();
  const controls: Control[] = ['hidden-termination', 'no-termination'];

  it.each(controls)('受限读者，对照 %s：建场景并读取四个出口', async (control) => {
    results.set(control, await receiptsOf(`f036-s6p-71-dis-${control}-${uniqueSuffix()}`, control));
  });

  it('内部仍失败：零任职写入，有权读者见具体原因（失败记录、详情、待办）', async () => {
    const { entitled } = results.get('hidden-termination')!;
    expect(entitled.business).toMatchObject({
      status: 'approved',
      record: null,
      activation: { status: 'failed', failureReason: 'LATE_AFTER_TERMINATION' },
    });
    // 失败记录：到期失败、有权者重试失败，原因都是同一个。
    expect(new Set(entitled.failures.map(({ reason }) => reason))).toEqual(new Set(['LATE_AFTER_TERMINATION']));
    expect(entitled.detail.text).toContain('LATE_AFTER_TERMINATION');
    expect(entitled.todos.text).toContain('LATE_AFTER_TERMINATION');
    expect(entitled.retry.status).toBe(200);
    expect(entitled.retry.text).toContain('LATE_AFTER_TERMINATION');
  });

  it('受限读者在审批回执、详情、重试、待办里见不到原因码、离职引用与日期', () => {
    const { restricted } = results.get('hidden-termination')!;
    const text = JSON.stringify(restricted);
    for (const leaked of ['LATE_AFTER_TERMINATION', 'terminationId', 'terminationDepartmentId', '离职', '2026-10-07'])
      expect(text, leaked).not.toContain(leaked);
    expect(restricted.detail.text).toContain('RULE_REJECTED');
  });

  /**
   * review r3 P2-1：同一受限身份重试 L，有隐藏离职（L 停在 approved、重试再失败）与无离职（L 已生效）的重试回执
   * 状态码与未归一化的原文一字不差。
   */
  it('有 / 无隐藏离职：受限重试回执的状态码与响应原文逐字一致', () => {
    const hidden = results.get('hidden-termination')!;
    const without = results.get('no-termination')!;
    expect(hidden.entitled.business.status).toBe('approved');
    expect(without.entitled.business.status).toBe('effective');
    for (const {
      restricted: { retry },
    } of [hidden, without]) {
      expect(retry.status).toBe(409);
      expect(JSON.parse(retry.text)).toMatchObject({ error: { code: 'CONFLICT', details: { reason: 'NOT_PENDING' } } });
    }
    expect(hidden.restricted.retry.text).toBe(without.restricted.retry.text);
  });

  it('重试回执和本人命令结果在离职可见范围收窄后均返回统一拒绝', async () => {
    const { s, l, command, entitled } = results.get('hidden-termination')!;
    expect(entitled.retry.status).toBe(200);
    expect(await s.w.json(await s.retryCommandResult(command.key))).toMatchObject({
      status: 'succeeded',
      businessId: l.id,
    });

    s.restrict([s.to], { writePlace: false, own: true });
    try {
      const fresh = await responseText(await s.retry(l, '2026-10-12T05:00:00Z'));
      const replay = await responseText(await s.retry(l, '2026-10-12T05:00:00Z', command));
      const query = await responseText(await s.retryCommandResult(command.key));
      expect(fresh.status).toBe(409);
      expect(JSON.parse(fresh.text)).toMatchObject({ error: { details: { reason: 'NOT_PENDING' } } });
      expect(replay).toEqual(fresh);
      expect(query).toEqual(fresh);
      expect(await s.failures(l.id)).toEqual(entitled.failures);
    } finally {
      s.unrestrict();
    }
  });

  /**
   * DEC-1164：L 在有隐藏离职时停 approved、无离职时 effective，这一状态差异是已接受的披露例外（同 DEC-1157）——
   * 受限者只能推出“L 被某条自己看不到的记录挡住”。审批回执、详情、待办只允许 L 的状态相关键不同。
   */
  it('有 / 无隐藏离职：除 L 的状态相关键外，审批回执、详情、待办逐字一致', () => {
    const [hidden, without] = (['hidden-termination', 'no-termination'] as const).map(
      (c) => results.get(c)!.restricted,
    );
    const STATUS_DERIVED = [
      'status',
      'activation',
      'record',
      'revision',
      'employeeRevision',
      'effectiveDate',
      'fields',
      'items',
    ];
    const strip = (text: string) =>
      Object.fromEntries(
        Object.entries(JSON.parse(text) as Record<string, unknown>).filter(([key]) => !STATUS_DERIVED.includes(key)),
      );
    for (const exit of ['approval', 'detail', 'todos'] as const) {
      expect(hidden![exit].status, `${exit} 状态码`).toBe(without![exit].status);
      expect(strip(hidden![exit].text), `${exit} 响应原文（除 L 状态外）`).toEqual(strip(without![exit].text));
    }
  });
});

describe('AC-TRF-71 DEC-1016 披露：第二次重建仍经 requireRebuildTarget', () => {
  /** 第一笔迟到 L1 先落地（第一次重建），组织调整 O 在其后；第二笔 L2 再落地时收窄审批人权限。 */
  async function secondRebuild(label: string, restrict: (s: MultiLateScene) => void) {
    const s = await multiLateScene(database().db, `f036-s6p-71-second-${label}-${uniqueSuffix()}`);
    const l1 = await s.late('2026-10-05', 乙);
    const l2 = await s.late('2026-10-07', 丙);
    const o = await s.rename('2026-10-13');
    expect(await s.approveAt(l1, 0)).toMatchObject({ status: 'effective' });
    const before = await s.state();
    const counts = await s.counts();
    restrict(s);
    const response = await s.approveRaw(l2, '2026-10-12T02:05:00Z');
    expect(response.status, await response.clone().text()).toBe(200);
    return { s, l2, o, before, counts };
  }

  it.each([
    ['范围外', 'LINKED_RECORD_OUT_OF_SCOPE', (s: MultiLateScene) => s.restrict([s.to])],
    [
      '无字段写权',
      'REBUILD_FIELD_WRITE_DENIED',
      (s: MultiLateScene) => s.restrict([s.from, s.to], { writePlace: false }),
    ],
  ])('候选%s：第二笔迟到整单拒绝，申请记 RULE_REJECTED，重建零写入', async (name, code, restrict) => {
    const x = await secondRebuild(name, restrict);
    expect(await x.s.w.business(x.l2.id)).toMatchObject({
      status: 'approved',
      record: null,
      activation: { status: 'failed', failureReason: 'RULE_REJECTED' },
    });
    expect(await x.s.failures(x.l2.id)).toEqual([ruleFailure(code)]);
    expect(await x.s.state()).toEqual(x.before);
    expect(await x.s.counts()).toEqual(x.counts);
    expect((await x.s.placeOf(x.o.id)).value).toBe(乙);
  });
});
