/**
 * AC-ORG-39（F-036 S4′）：职位相关的重放目标级规则（设计 §6.5.2 第 2 步）。
 * 夹具同 AC-ORG-41：L 计划日 10-05、O 生效日 10-07（排在 L 之前）、O2 生效日 10-11（排在 L 之后）、执行日 10-10；
 * 区别是 HR 的编辑向后传播登记命令，重建后 O2 起点复制 L，只有重放命令才可能再得到命令的“变动后”。
 */
import { sql, withTenant } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { describe, expect, it } from 'vitest';
import { resultRows } from './AC-ORG-people-support.js';
import { sequenceScene, skippedOf, type SequenceScene } from './AC-ORG-41-support.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();

async function land(s: SequenceScene) {
  const ran = await s.run('2026-10-10');
  expect(ran).toMatchObject({ failed: [], errors: [] });
  const landed = (await (await s.w.request('GET', `/businesses/${s.late.id}`)).json()) as { status: string };
  expect(landed, 'L 在执行日落地').toMatchObject({ status: 'effective' });
}

const commandsOf = (s: SequenceScene, sourceId: string) =>
  withTenant(database().db, s.w.tenant.id, async (tx) =>
    resultRows<{ count: number; changes: { field: string; before: unknown; after: unknown }[] }>(
      await tx.execute(sql`SELECT target_count AS count, changes FROM employment_propagation_commands
        WHERE tenant_id=${s.w.tenant.id} AND source_record_id=${sourceId}::uuid AND trigger<>'late-execution'
        ORDER BY seq`),
    ),
  );

describe('AC-ORG-39 职位相关的重放目标级规则', () => {
  it('部门与职位同时变动：目标起点的（部门，职位）不是命令的变动前对，整条记录跳过，同命令的工作地也不写', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-whole-${uniqueSuffix()}`, 'position', {
      hirePlace: '原地点',
      // L 显式写入另一个职位，其余与 H 一致：O2 复制 L 后，部门与工作地逐字段都匹配命令，只有职位不匹配。
      lateFields: ({ orgId, positionP2 }) => ({ departmentId: orgId, positionId: positionP2, place: '原地点' }),
    });
    const org2 = await s.w.org('第二部门');
    const p3 = await s.w.job('positions', '职位 P3', {
      orgId: org2.id,
      postId: s.postX.id,
      sequenceId: s.sequences.a.id,
    });
    // HR 同时换部门、职位并改工作地：H 是当前记录，但 O（10-07）、O2（10-11）此刻都复制 L，（部门，职位）对不等于
    // 变动前的（派生部门，P1），传播整条跳过，命令登记命中 0 个目标。
    await s.editHireAt('2026-10-04', { departmentId: org2.id, positionId: p3.id, place: '乙地点' });
    for (const id of [s.o.id, s.o2.id]) {
      expect((await s.read(id)).fields, '夹具：传播整条跳过').toMatchObject({
        departmentId: s.org.id,
        positionId: s.positionP2.id,
        place: '原地点',
      });
    }
    const edited = (await commandsOf(s, s.hire)).at(-1);
    expect(edited, '命令登记时命中 0 个目标，仍写进台账').toMatchObject({ count: 0 });
    expect(edited!.changes.map(({ field }) => field)).toEqual(
      expect.arrayContaining(['preset:departmentId', 'preset:positionId', 'preset:place']),
    );
    await land(s);
    // O 排在 L 之前：起点复制 H 的新值，不是重放结果。
    expect((await s.read(s.o.id)).fields).toMatchObject({ departmentId: org2.id, positionId: p3.id, place: '乙地点' });
    // O2 排在 L 之后：起点复制 L 的（派生部门，P2），整条跳过；若误按逐字段匹配，部门、工作地会被改成命令的变动后。
    expect((await s.read(s.o2.id)).fields).toMatchObject({
      departmentId: s.org.id,
      positionId: s.positionP2.id,
      place: '原地点',
    });
  });

  it('引用的职位在目标生效日已停用：职位保持库中值，不追加覆盖行，同命令的工作地照常写入', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-disabled-${uniqueSuffix()}`, 'position', {
      hirePlace: '原地点',
      lateFields: ({ positionP1 }) => ({ positionId: positionP1, place: '原地点' }),
    });
    // P2 自 10-11 起停用（此时没有人在岗）：HR 在 10-04 改 H，O（10-07）可用，O2（10-11）不可用，传播当时就被拒。
    await s.patchJob('positions', s.positionP2.id, { enabled: false, effectiveDate: '2026-10-11' });
    await s.editHireAt('2026-10-04', { positionId: s.positionP2.id, place: '乙地点' });
    expect((await s.read(s.o.id)).fields, '夹具：10-07 可用').toMatchObject({
      positionId: s.positionP2.id,
      place: '乙地点',
    });
    expect((await s.read(s.o2.id)).fields, '夹具：10-11 停用，职位被跳过，工作地照写').toMatchObject({
      positionId: s.positionP1.id,
      place: '乙地点',
    });
    await land(s);
    expect((await s.read(s.o2.id)).fields).toMatchObject({ positionId: s.positionP1.id, place: '乙地点' });
    expect(await skippedOf(database().db, s.w.tenant.id, s.o2.id)).toEqual([
      { field: 'positionId', reason: 'REFERENCE_UNAVAILABLE' },
    ]);
  });
  it('AC-ORG-39 镜像已撤销部门与职位变更：来源 O 重建后的起点已是新部门与新职位，整条不跳过，工作地照常匹配', async () => {
    const s = await sequenceScene(database().db, `f036-s4p-mirrorskip-${uniqueSuffix()}`, 'position', {
      hirePlace: '原地点',
      lateFields: ({ orgId, positionP2 }) => ({ departmentId: orgId, positionId: positionP2, place: '原地点' }),
    });
    const org2 = await s.w.org('第二部门');
    const p3 = await s.w.job('positions', '职位 P3', {
      orgId: org2.id,
      postId: s.postX.id,
      sequenceId: s.sequences.a.id,
    });
    // O（10-07）已生效，HR 在 10-08 改 O：部门、职位、工作地同时变，向后传播给 O2（此刻复制 H，值与变动前一致）。
    s.w.setNow('2026-10-08T01:00:00Z');
    const { revision: ifMatch } = (await (await s.w.request('GET', `/businesses/${s.o.id}`)).json()) as {
      revision: number;
    };
    const edited = await s.w.request('PATCH', `/records/${s.o.id}`, {
      ifMatch,
      body: { fields: { departmentId: org2.id, positionId: p3.id, place: '乙地点' } },
    });
    expect(edited.status, await edited.clone().text()).toBe(200);
    expect((await s.read(s.o2.id)).fields, '夹具：传播已写入 O2').toMatchObject({
      departmentId: org2.id,
      positionId: p3.id,
      place: '乙地点',
    });
    // H 此后是历史记录，改成同样的新部门与新职位（不向后传播）：L 落地后 O 的起点复制 H，部门与职位的前后值相同。
    s.w.setNow('2026-10-09T01:00:00Z');
    await s.editHire({ departmentId: org2.id, positionId: p3.id });
    await land(s);
    // O2 起点复制 L（原部门、P2、原地点）：部门与职位不匹配命令，但镜像后它们没有净变化，整条不跳过，工作地匹配并改成乙地点。
    expect((await s.read(s.o2.id)).fields).toMatchObject({
      departmentId: s.org.id,
      positionId: s.positionP2.id,
      place: '乙地点',
    });
  });
});
