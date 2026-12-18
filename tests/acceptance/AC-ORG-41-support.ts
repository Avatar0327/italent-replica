/** AC-ORG-41（F-036 S3′）夹具：序列由职务 / 职位同步带出，迟到调动落地时重建组织调整上的派生序列。 */
import { runEmploymentActivations } from '@italent/api';
import { sql, withTenant, type Db } from '@italent/db';
import { expect } from 'vitest';
import { callAt, worker } from './AC-JOB-sequence-support.js';
import { orgPeopleWorld, resultRows } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';

export type SyncSource = 'post' | 'position' | 'post-then-position';

/** L 的计划日 p=10-05、O 的生效日 d=10-07（p<d<a）、实际执行日 a=10-10；F-007 记录 O2 排在 a 之后。 */
export async function sequenceScene(
  db: Db,
  label: string,
  source: SyncSource,
  options: {
    lateKeepsPosition?: boolean;
    lateKeepsPost?: boolean;
    /** 入职时的工作地。 */
    hirePlace?: string;
    /** L 显式写入的其它字段（覆盖默认值）。 */
    lateFields?: (ids: {
      orgId: string;
      positionP1: string;
      positionP2: string;
      postY: string;
    }) => Record<string, unknown>;
  } = {},
) {
  const w = await orgPeopleWorld(db, label);
  const org = await w.org('派生部门');
  const [a, b, c, d] = [
    await w.job('sequences', '序列 A'),
    await w.job('sequences', '序列 B'),
    await w.job('sequences', '序列 C'),
    await w.job('sequences', '序列 D'),
  ];
  const postX = await w.job('posts', '职务 X', { sequenceId: a.id });
  const postY = await w.job('posts', '职务 Y', { sequenceId: b.id });
  const positionP1 = await w.job('positions', '职位 P1', { orgId: org.id, postId: postX.id, sequenceId: a.id });
  const positionP2 = await w.job('positions', '职位 P2', { orgId: org.id, postId: postX.id, sequenceId: d.id });
  const byPosition = source !== 'post';
  const person = await w.hire('派生员工', {
    departmentId: org.id,
    postId: postX.id,
    ...(byPosition ? { positionId: positionP1.id } : {}),
    sequenceId: a.id,
    ...(options.hirePlace ? { place: options.hirePlace } : {}),
  });
  const revision = async () => (await w.getEmployee(person.id)).revision;
  // L：计划日 10-05 的直接调动，不改职务和职位，由定时任务在 10-10 迟到落地。
  const late = await w.business(
    person.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-05',
      // lateKeepsPosition：L 显式写入原职位，落地时不继承 HR 换上的新职位（新职位只经 O 的重建被引用）。
      fields: {
        place: '调动地点',
        ...(options.lateKeepsPosition ? { positionId: positionP1.id } : {}),
        // lateKeepsPost：L 显式写入原职务，落地时不继承 HR 换上的新职务，O2 只能靠重放传播命令才换成新职务。
        ...(options.lateKeepsPost ? { postId: postX.id } : {}),
        ...options.lateFields?.({
          orgId: org.id,
          positionP1: positionP1.id,
          positionP2: positionP2.id,
          postY: postY.id,
        }),
      },
    },
    await revision(),
  );
  // O（10-07）与其后的 F-007 记录 O2（10-11）都由组织改名联动生成，策略是复制前驱。
  let orgVersion = org;
  const rename = async (effectiveDate: string) => {
    const before = new Set((await w.employmentRecords(person.id, '2026-10-12')).map(({ id }) => id));
    const response = await w.patchOrg(orgVersion, {
      name: `派生部门${effectiveDate}`,
      effectiveDate,
      addEmployment: true,
    });
    expect(response.status, await response.clone().text()).toBe(200);
    orgVersion = (await response.json()) as typeof org;
    const added = (await w.employmentRecords(person.id, '2026-10-12')).filter(({ id }) => !before.has(id));
    expect(added).toHaveLength(1);
    return added[0]!;
  };
  const o = await rename('2026-10-07');
  const o2 = await rename('2026-10-11');

  const call = callAt(db, w);
  // 职务 / 职位每次 PATCH 都会 +1 版本，按对象记下最新版本号。
  const revisions = new Map<string, number>(
    [postX, postY, positionP1, positionP2].map((item) => [item.id, item.revision]),
  );
  const patchJob = async (kind: 'posts' | 'positions', id: string, body: Record<string, unknown>) => {
    const response = await call('PATCH', `${kind}/${id}`, body, revisions.get(id));
    expect(response.status, await response.clone().text()).toBe(200);
    revisions.set(id, ((await response.json()) as { revision: number }).revision);
  };
  // 初始锚点走设计 §7.1 的显式同步入口 POST …/sync-sequence：先改序列，再提交同步，最后执行已入队任务。
  const sync = async (kind: 'posts' | 'positions', id: string, sequenceId: string) => {
    await patchJob(kind, id, { sequenceId, effectiveDate: '2026-10-05' });
    const queued = await call('POST', `${kind}/sync-sequence`, { items: [{ id, revision: revisions.get(id) }] });
    expect(queued.status, await queued.clone().text()).toBe(202);
    // 非空序列的 PATCH 已自动入队一条同步任务，加上显式提交的这条，共执行 2 条且都成功。
    const ran = await worker(db, w.tenant.id);
    expect(ran.failed).toBe(0);
    expect(ran.completed).toBe(2);
  };
  if (source !== 'position') await sync('posts', postX.id, b.id);
  if (byPosition) await sync('positions', positionP1.id, source === 'position' ? b.id : c.id);

  const read = (id: string, date = '2026-10-12') => w.record(id, date);
  const originsOf = (id: string, field: string) =>
    withTenant(db, w.tenant.id, async (tx) =>
      resultRows<{ kind: string; rule: string | null; ref: string | null; value: unknown }>(
        await tx.execute(sql`SELECT origin_kind AS kind, derivation_rule AS rule, reference_id AS ref, value
          FROM employment_field_origins WHERE tenant_id=${w.tenant.id} AND business_id=${id} AND field_code=${field}
          ORDER BY seq`),
      ),
    );
  /** HR 更正历史记录（入职 H）；此时 O 已生效，H 不再是当前记录，不向后传播。 */
  const editHire = async (fields: Record<string, unknown>) => {
    w.setNow('2026-10-09T01:00:00Z');
    const loaded = await w.request('GET', `/businesses/${person.recordId}`);
    expect(loaded.status, await loaded.clone().text()).toBe(200);
    const { revision: ifMatch } = (await loaded.json()) as { revision: number };
    const edited = await w.request('PATCH', `/records/${person.recordId}`, { ifMatch, body: { fields } });
    expect(edited.status, await edited.clone().text()).toBe(200);
  };
  /** HR 在 at 时刻改 H：H 是当前记录，O、O2 是未来记录，所以向后传播并登记命令。 */
  const editHireAt = async (at: string, fields: Record<string, unknown>) => {
    w.setNow(`${at}T01:00:00Z`);
    const loaded = await w.request('GET', `/businesses/${person.recordId}`);
    const { revision: ifMatch } = (await loaded.json()) as { revision: number };
    const edited = await w.request('PATCH', `/records/${person.recordId}`, { ifMatch, body: { fields } });
    expect(edited.status, await edited.clone().text()).toBe(200);
  };
  const run = async (date: string, runDb: Db = db) => {
    const { runs } = await runEmploymentActivations(
      runDb,
      cmd(),
      { tenantId: w.tenant.id },
      {
        clock: () => new Date(`${date}T01:00:00Z`),
      },
    );
    return runs[0]!;
  };
  /** 职务 / 职位的序列在 effectiveDate 起换成 sequenceId。非空序列的保存仍会自动入队同步任务，夹具暂不执行已入队任务。 */
  const changeSequence = (kind: 'posts' | 'positions', id: string, sequenceId: string | null, effectiveDate: string) =>
    patchJob(kind, id, { sequenceId, effectiveDate });
  return {
    w,
    org,
    sequences: { a, b, c, d },
    postX,
    postY,
    positionP1,
    positionP2,
    person,
    hire: person.recordId,
    late,
    o,
    o2,
    read,
    originsOf,
    editHire,
    editHireAt,
    run,
    changeSequence,
    patchJob,
  };
}
export type SequenceScene = Awaited<ReturnType<typeof sequenceScene>>;

/** 重建审计里记下的 skipped（字段与原因）。 */
export async function skippedOf(db: Db, tenantId: string, businessId: string) {
  return withTenant(db, tenantId, async (tx) =>
    resultRows<{ after: { skipped?: { field: string; reason: string }[] } | null }>(
      await tx.execute(sql`SELECT after FROM audit_events WHERE tenant_id=${tenantId} AND object_id=${businessId}
        AND action='employment.org-adjustment.rebased' ORDER BY occurred_at, id`),
    ).flatMap(({ after }) => after?.skipped ?? []),
  );
}
