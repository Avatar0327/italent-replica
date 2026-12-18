/**
 * AC-TRF-67 DEC-975（F-036 S5′ 第 2 轮 P2-3，设计 §6.5.2）：是否重继承只看“阶段② 是否真的要重建”，不是区间外有没有记录。
 *  - 纯顺延（L 的原计划位置到实际执行日之间没有记录、也没有在途候选）：S3 carry-only，保持已确认的值；
 *  - 只有在途候选：同样是阶段② 的向后更新，L 在新位置重继承最新前驱值；
 *  - 只有排在实际执行日之后的记录：与 L 的新位置无关，仍是纯顺延，不重继承。
 * 重继承后旧的 hr-record 确认行不再决定当前值，但保留在台账里。
 */
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { landingState } from './AC-ORG-38-support.js';
import { businessRevision, lateScene } from './AC-TRF-67-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

/** L 的工作地先被同值确认（hr-record 原地点），随后前驱的工作地被不传播的历史编辑改成新值。 */
async function scene(name: string) {
  const s = await lateScene(database().db, `f036-s5p-67-scope-${name}-${uniqueSuffix()}`);
  const late = await s.lateTransfer({ departmentId: s.market.id });
  const confirmed = await s.w.request('PATCH', `/records/${late.id}`, {
    ifMatch: await businessRevision(s.w, late.id),
    body: { fields: { place: '原地点' } },
  });
  expect(confirmed.status, await confirmed.clone().text()).toBe(200);
  // 批量编辑不向后传播（单条编辑会把新值传播给 L，确认行也随之被覆盖）。
  const hire = await s.w.record(s.person.recordId, '2026-10-15');
  const edited = await s.w.request('POST', '/records/batch-edit', {
    body: {
      items: [{ id: hire.id, revision: await businessRevision(s.w, hire.id) }],
      patch: { fields: { place: '前驱新地点' } },
    },
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  /** L 的工作地来源行（按序）：最后一行决定当前来源。 */
  const origins = async () =>
    (await landingState(database().db, s.w.tenant.id, s.person.id)).origins.filter(
      ({ id, field }) => id === late.id && field === 'preset:place',
    );
  /** 来源接口（GET /businesses/:id/field-origins）给出的工作地有效值与写入者：折叠结果，不是台账末行。 */
  const effective = async () => {
    const response = await s.w.request('GET', `/businesses/${late.id}/field-origins`);
    expect(response.status, await response.clone().text()).toBe(200);
    const rows = (
      (await response.json()) as { fields: { fieldCode: string; value: unknown; origin: { kind: string } | null }[] }
    ).fields;
    const row = rows.find(({ fieldCode }) => fieldCode === 'preset:place')!;
    return { value: row.value, kind: row.origin?.kind };
  };
  return { s, late, origins, effective };
}

describe('AC-TRF-67 DEC-975 重继承的判定口径（P2-3）', () => {
  it('纯顺延：区间内没有记录、没有在途候选，保持已确认的值（S3 carry-only）', async () => {
    const { s, late, origins, effective } = await scene('pure');
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });
    expect(await effective()).toEqual({ value: '原地点', kind: 'hr-record' });
    expect((await s.fieldsOf(late.id)).place).toBe('原地点');
    expect((await origins()).at(-1)).toMatchObject({ kind: 'hr-record', value: '原地点' });
  });

  it('只有在途候选：阶段② 照常向后更新，L 在新位置重继承最新前驱值，确认行保留', async () => {
    const { s, late, origins, effective } = await scene('inflight');
    // 排在 L 之后的在途申请（草稿，部门等于 L 的变动前值）：它是候选，区间内虽然没有已落地的记录。
    s.w.setNow('2026-10-02T01:00:00Z');
    const draft = await s.w.business(
      s.person.id,
      {
        kind: 'transfer',
        mode: 'application',
        effectiveDate: '2026-10-09',
        fields: { departmentId: s.sales.id },
        formId: 'TenantBase.TransferMultiFormView',
      },
      await s.revision(),
    );
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });
    const replaced = await s.w.request('GET', `/businesses/${draft.id}`);
    expect(((await replaced.json()) as { fields: { departmentId: string } }).fields.departmentId).toBe(s.market.id);
    expect((await s.fieldsOf(late.id)).place).toBe('前驱新地点');
    const rows = await origins();
    expect(rows.at(-1)).toMatchObject({ kind: 'inherit', value: '前驱新地点' });
    expect(rows).toContainEqual(expect.objectContaining({ kind: 'hr-record', value: '原地点' }));
    // 来源接口：新值的有效写入者是重继承，旧确认只留历史（review r3 P2-3）。
    expect(await effective()).toEqual({ value: '前驱新地点', kind: 'inherit' });
  });

  it('只有排在实际执行日之后的记录：与新位置无关，仍是纯顺延，不重继承', async () => {
    const { s, late, origins, effective } = await scene('future');
    await s.transfer('2026-10-20', { remarks: '远期业务' });
    expect(await s.land()).toMatchObject({ failed: [], errors: [] });
    expect(await effective()).toEqual({ value: '原地点', kind: 'hr-record' });
    expect((await s.fieldsOf(late.id)).place).toBe('原地点');
    expect((await origins()).at(-1)).toMatchObject({ kind: 'hr-record', value: '原地点' });
  });
});
