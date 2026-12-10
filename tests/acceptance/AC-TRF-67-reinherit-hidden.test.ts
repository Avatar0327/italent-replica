/**
 * AC-TRF-67 DEC-975 / DEC-1016（F-640 ②，设计 §6.5.2）：重继承只看“实际进入处理的目标”。
 * 一张不命中的在途草稿（部门不是 L 的变动前值，值匹配替换不会碰它）不是处理目标，不能让 L 已确认的工作地
 * 来源从 hr-record 变成 inherit——否则受限读者通过来源接口就能推出一个自己看不到的草稿存在。
 *
 * 对拍：同一段历史（L 的工作地先被同值确认，前驱的工作地再被批量编辑改成新值），有 / 无一张部门不在读者范围内的草稿，
 * 落地之后读者经来源接口看到的 L 工作地值与来源（含 origin.kind）必须逐字相同；草稿对该读者直读 404。
 */
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { callAt, worker } from './AC-JOB-sequence-support.js';
import { landingState } from './AC-ORG-38-support.js';
import { businessRevision, lateScene, MULTI_FORM } from './AC-TRF-67-support.js';
import { orgScope, revocable } from './support/revocable-rights.js';
import { tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const EMP = '/api/tenant/employment';

/**
 * anchor：职务 X 的序列经真实同步入口落到 L 上（L 保存着旧序列 C）；随后批编前驱改成职务 Y（序列 B）。
 * 实际规划里 L 先继承 Y、序列按 Y 重算成 B，与前驱一致，没有迟到命令；读取阶段拿 L 保存的旧序列 C 去试算会误判有变化。
 */
async function scene(name: string, hiddenDraft: boolean, anchor = false) {
  const db = database().db;
  const s = await lateScene(db, `f640-2-${name}-${uniqueSuffix()}`, anchor ? { jobs: 'post-only' } : {});
  const jobs = s.jobs!;
  const late = await s.lateTransfer({ departmentId: s.market.id });
  const confirmed = await s.w.request('PATCH', `/records/${late.id}`, {
    ifMatch: await businessRevision(s.w, late.id),
    body: { fields: { place: '原地点' } },
  });
  expect(confirmed.status, await confirmed.clone().text()).toBe(200);
  if (anchor) {
    const call = callAt(db, s.w);
    const post = (await (await call('GET', `posts/${jobs.post}`)).json()) as { revision: number };
    const moved = await call(
      'PATCH',
      `posts/${jobs.post}`,
      { sequenceId: jobs.seqC, effectiveDate: '2026-10-05' },
      post.revision,
    );
    expect(moved.status, await moved.clone().text()).toBe(200);
    const next = ((await moved.json()) as { revision: number }).revision;
    const queued = await call('POST', 'posts/sync-sequence', { items: [{ id: jobs.post, revision: next }] });
    expect(queued.status, await queued.clone().text()).toBe(202);
    expect(await worker(db, s.w.tenant.id)).toMatchObject({ failed: 0 });
  }
  const hire = await s.w.record(s.person.recordId, '2026-10-15');
  const edited = await s.w.request('POST', '/records/batch-edit', {
    body: {
      items: [{ id: hire.id, revision: await businessRevision(s.w, hire.id) }],
      patch: {
        fields: { place: '前驱新地点', ...(anchor ? { postId: jobs.postY, sequenceId: jobs.seqB } : {}) },
      },
    },
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  let draftId: string | undefined;
  if (hiddenDraft) {
    // 排在 L 之后的在途草稿，部门是研发部：不等于 L 的变动前值（销售部），值匹配替换不会命中它。
    s.w.setNow('2026-10-02T01:00:00Z');
    draftId = (
      await s.w.business(
        s.person.id,
        {
          kind: 'transfer',
          mode: 'application',
          effectiveDate: '2026-10-09',
          fields: { departmentId: s.rd.id, ...(anchor ? { sequenceId: jobs.seqB } : {}) },
          formId: MULTI_FORM,
        },
        await s.revision(),
      )
    ).id;
  }
  expect(await s.land()).toMatchObject({ failed: [], errors: [] });
  // 读者：只看得到销售部与市场部（研发部的草稿不可见）。
  const { rights, authorize } = revocable();
  const api = tenantApi(db, { authorize, clock: () => new Date('2026-10-15T01:00:00Z') });
  const scope = { ...orgScope(s.w.tenant.id, '2026-10-15', s.sales.id, s.market.id) };
  const terms = [{ dimension: 'organization' as const, orgIds: [s.sales.id, s.market.id], personIds: [] }];
  rights.objectScopes = { [MODULE_OBJECTS.employmentRecord.code]: { ...scope, terms } };
  rights.entryScope = rights.objectScopes[MODULE_OBJECTS.employmentRecord.code];
  const read = (path: string) => api.request('GET', `${EMP}${path}`, { user: s.w.user.id, tenant: s.w.tenant.id });
  return { s, late, draftId, read };
}

/** 两个世界里不同的编号：UUID 与随机生成的员工编号。 */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|EMP_[0-9a-f]{32}/g;

/**
 * 读者看到的 L 的全部来源：来源接口的每一行（有效值、写入者、origin 全部字段，只把两个世界里不同的编号归一）
 * 加上台账里 L 的每一条来源行（字段、种类）。第 3 轮起不再只比工作地一个字段的值与种类（review r2）。
 */
async function originsOf({ s, late, read }: Awaited<ReturnType<typeof scene>>) {
  const response = await read(`/businesses/${late.id}/field-origins`);
  expect(response.status, await response.clone().text()).toBe(200);
  const body = (await response.json()) as { fields: { fieldCode: string; value: unknown }[] };
  const ledger = (await landingState(database().db, s.w.tenant.id, s.person.id)).origins
    .filter(({ id }) => id === late.id)
    .map(({ field, kind }) => ({ field, kind }));
  const normalized = JSON.parse(JSON.stringify({ body, ledger }).replaceAll(UUID, '<id>')) as {
    body: typeof body;
    ledger: typeof ledger;
  };
  const place = normalized.body.fields.find(({ fieldCode }) => fieldCode === 'preset:place')!;
  return { all: normalized, place };
}

describe('AC-TRF-67 DEC-975 不命中的隐藏草稿不改变 L 的来源（F-640 ②）', () => {
  it('有 / 无隐藏草稿：L 的工作地值与来源（含 origin.kind）逐字相同，草稿直读 404', async () => {
    const without = await scene('without', false);
    const withDraft = await scene('with', true);
    const bare = await originsOf(without);
    // 第 6 轮 P2-1：同值确认的来源对受限读者统一投影成“继承”（见 AC-TRF-68-r6-origins）；台账里的真实种类不变
    expect(bare.place).toMatchObject({ value: '原地点', origin: { kind: 'inherit', reason: null } });
    expect(bare.all.ledger).toContainEqual({ field: 'preset:place', kind: 'hr-record' });
    expect((await withDraft.read(`/businesses/${withDraft.draftId}`)).status, '草稿对读者不可见').toBe(404);
    expect(await originsOf(withDraft)).toEqual(bare);
    expect((await withDraft.s.fieldsOf(withDraft.late.id)).place).toBe('原地点');
  });

  it('序列锚点：L 保存的旧序列与前驱不同，但实际规划里序列重算后一致，不命中的隐藏草稿仍不改 L 的来源（P2-3）', async () => {
    const without = await scene('anchor-without', false, true);
    const withDraft = await scene('anchor-with', true, true);
    const bare = await originsOf(without);
    // 第 6 轮 P2-1：同值确认的来源对受限读者统一投影成“继承”（见 AC-TRF-68-r6-origins）；台账里的真实种类不变
    expect(bare.place).toMatchObject({ value: '原地点', origin: { kind: 'inherit', reason: null } });
    expect(bare.all.ledger).toContainEqual({ field: 'preset:place', kind: 'hr-record' });
    expect((await withDraft.read(`/businesses/${withDraft.draftId}`)).status, '草稿对读者不可见').toBe(404);
    expect(await originsOf(withDraft)).toEqual(bare);
  });
});
