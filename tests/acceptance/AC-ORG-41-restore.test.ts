/**
 * AC-ORG-41（F-036 S3′）：引用没变不重新派生、引用被迟到调动换掉又恢复时按重建当刻重新取值。
 * 取自 F-007 本体 PR 删除的 AC-ORG-32-reference-unchanged-r7 与 AC-ORG-37-late-sequence，按本设计改写期望值；
 * 写入都发生在后续记录生成之前（不登记传播命令）。
 */
import { runEmploymentActivations } from '@italent/api';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { callAt, versions, worker } from './AC-JOB-sequence-support.js';
import { orgPeopleWorld, type OrgPeopleWorld } from './AC-ORG-people-support.js';
import { cmd } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
const run = (w: OrgPeopleWorld, at = '2026-10-10T01:00:00Z') =>
  runEmploymentActivations(database().db, cmd(), { tenantId: w.tenant.id }, { clock: () => new Date(at) });

async function lateTransfer(w: OrgPeopleWorld, employeeId: string) {
  return w.business(
    employeeId,
    { kind: 'transfer', mode: 'direct', effectiveDate: '2026-10-05', fields: { place: '迟到调动地点' } },
    (await w.getEmployee(employeeId)).revision,
  );
}

async function rename(w: OrgPeopleWorld, org: { id: string; revision: number }, employeeId: string) {
  const before = new Set((await w.records(employeeId, '2026-10-09')).map((r) => r.id));
  const response = await w.patchOrg(org, { name: '改名部门', effectiveDate: '2026-10-09', addEmployment: true });
  expect(response.status, await response.clone().text()).toBe(200);
  const added = (await w.records(employeeId, '2026-10-09')).filter((r) => !before.has(r.id));
  expect(added).toHaveLength(1);
  return added[0]!.id;
}

it.each((['create', 'edit'] as const).flatMap((derivedBy) => [false, true].map((chain) => ({ derivedBy, chain }))))(
  'AC-ORG-41 序列被清空后迟到重建保留原序列（DEC-208）：带出于=$derivedBy / 后接F-007=$chain，不追加锚点',
  async ({ derivedBy, chain }) => {
    const db = database().db;
    const w = await orgPeopleWorld(db, `f036-s3p-cleared-${uniqueSuffix()}`);
    const org = await w.org('序列部门');
    const sequenceA = await w.job('sequences', 'S_A');
    const sequenceB = await w.job('sequences', 'S_B');
    const postA = await w.job('posts', '职务 A', { sequenceId: sequenceA.id });
    const postB = await w.job('posts', '职务 B', { sequenceId: sequenceB.id });
    const person = await w.hire('员工', {
      departmentId: org.id,
      postId: postA.id,
      sequenceId: sequenceA.id,
      place: '原地点',
    });
    await lateTransfer(w, person.id);
    const adjustment = await w.business(
      person.id,
      {
        kind: 'org_adjustment',
        mode: 'direct',
        effectiveDate: '2026-10-09',
        fields: derivedBy === 'create' ? { postId: postB.id } : { remarks: '先建后改职务' },
      },
      (await w.getEmployee(person.id)).revision,
    );
    if (derivedBy === 'edit') {
      const edited = await w.request('PATCH', `/records/${adjustment.id}`, {
        ifMatch: adjustment.revision,
        body: { fields: { postId: postB.id } },
      });
      expect(edited.status, await edited.clone().text()).toBe(200);
    }
    const ids = [adjustment.id, ...(chain ? [await rename(w, org, person.id)] : [])];
    for (const id of ids)
      expect((await w.record(id, '2026-10-09')).fields).toMatchObject({ postId: postB.id, sequenceId: sequenceB.id });
    const cleared = await callAt(db, w)(
      'PATCH',
      `posts/${postB.id}`,
      { sequenceId: null, effectiveDate: '2026-10-09' },
      postB.revision,
    );
    expect(cleared.status, await cleared.clone().text()).toBe(200);
    expect(await worker(db, w.tenant.id)).toMatchObject({ failed: 0 });
    expect((await run(w)).runs[0]).toMatchObject({ failed: [], errors: [] });
    for (const id of ids)
      expect.soft((await w.record(id, '2026-10-09')).fields, `组织调整 ${id}`).toMatchObject({
        postId: postB.id,
        sequenceId: sequenceB.id,
        place: '原地点',
      });
  },
);

it('AC-ORG-41 F-006 明确不调整经理后，职位引用未变的迟到重建不重算经理', async () => {
  const db = database().db;
  const w = await orgPeopleWorld(db, `f036-s3p-manager-keep-${uniqueSuffix()}`);
  const org = await w.org('经理部门');
  const post = await w.job('posts', '职务');
  const parentB = await w.job('positions', '上级 B', { orgId: org.id, postId: post.id });
  const parentC = await w.job('positions', '上级 C', { orgId: org.id, postId: post.id });
  const position = await w.job('positions', '员工职位', { orgId: org.id, postId: post.id });
  const managerB = await w.hire('经理 B', { departmentId: org.id, positionId: parentB.id });
  await w.hire('经理 C', { departmentId: org.id, positionId: parentC.id });
  const person = await w.hire('员工', { departmentId: org.id, positionId: position.id, place: '原地点' });
  await lateTransfer(w, person.id);
  const change = (parentId: string, revision: number, adjust: boolean) =>
    w.call('PATCH', `job/positions/${position.id}`, {
      ifMatch: revision,
      body: { parents: { admin: { parentId } }, effectiveDate: '2026-10-09', adjustEmployeeDirectManager: adjust },
    });
  const first = await change(parentB.id, position.revision, true);
  expect(first.status, await first.clone().text()).toBe(200);
  const adjustment = (await w.records(person.id, '2026-10-09')).find((r) => r.kind === 'org_adjustment')!;
  expect(adjustment.fields.directManagerId).toBe(managerB.id);
  const second = await change(parentC.id, ((await first.json()) as { revision: number }).revision, false);
  expect(second.status, await second.clone().text()).toBe(200);
  expect((await w.records(person.id, '2026-10-09')).filter((r) => r.kind === 'org_adjustment')).toHaveLength(1);
  expect((await run(w)).runs[0]).toMatchObject({ failed: [], errors: [] });
  expect((await w.record(adjustment.id, '2026-10-09')).fields).toMatchObject({
    positionId: position.id,
    directManagerId: managerB.id,
    place: '原地点',
  });
});

it.each([
  ['posts', false, 'restore'],
  ['posts', true, 'restore'],
  ['positions', false, 'restore'],
  ['positions', true, 'restore'],
  ['posts', false, 'manual'],
  ['positions', false, 'manual'],
  ['posts', false, 'same-reference'],
  ['positions', false, 'same-reference'],
] as const)('AC-ORG-41 迟到重建按引用恢复序列（来源=%s，先同步=%s，对照=%s）', async (kind, syncFirst, control) => {
  const db = database().db;
  const w = await orgPeopleWorld(db, `f036-s3p-late-sequence-${uniqueSuffix()}`);
  const org = await w.org('组合部门');
  const a = await w.job('sequences', 'S_A');
  const b = await w.job('sequences', 'S_B');
  const c = await w.job('sequences', 'S_C');
  const post = kind === 'positions' ? await w.job('posts', '职位对应职务', { sequenceId: a.id }) : null;
  const extra = post ? { orgId: org.id, postId: post.id } : {};
  const sourceA = await w.job(kind, 'A', { ...extra, sequenceId: a.id });
  const sourceB = control === 'same-reference' ? sourceA : await w.job(kind, 'B', { ...extra, sequenceId: b.id });
  const reference = kind === 'posts' ? 'postId' : 'positionId';
  const person = await w.hire('序列迟到员工', {
    departmentId: org.id,
    ...(post ? { postId: post.id } : {}),
    [reference]: sourceA.id,
    sequenceId: a.id,
    place: '原地点',
  });
  const transfer = await w.business(
    person.id,
    {
      kind: 'transfer',
      mode: 'direct',
      effectiveDate: '2026-10-05',
      fields: control === 'same-reference' ? { place: '新地点' } : { [reference]: sourceB.id, sequenceId: b.id },
    },
    person.revision,
  );
  const sync = async () => {
    const response = await callAt(db, w)(
      'PATCH',
      `${kind}/${sourceB.id}`,
      { sequenceId: c.id, effectiveDate: '2026-10-05', syncSequenceToAssignments: true },
      sourceB.revision,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await worker(db, w.tenant.id)).toMatchObject({ completed: 1, failed: 0 });
  };
  if (syncFirst) await sync();
  expect((await w.patchOrg(org, { name: '改名', effectiveDate: '2026-10-09', addEmployment: true })).status).toBe(200);
  if (!syncFirst) await sync();
  const adjustment = (await w.records(person.id, '2026-10-09')).find((r) => r.isCurrent)!;
  expect(adjustment.fields).toMatchObject({ [reference]: sourceB.id, sequenceId: c.id });
  if (control === 'manual') {
    const business = await w.request('GET', `/businesses/${adjustment.id}`);
    const { revision } = (await business.json()) as { revision: number };
    const corrected = await w.request('PATCH', `/records/${adjustment.id}`, {
      ifMatch: revision,
      body: { fields: { sequenceId: b.id, place: '人工更正' } },
    });
    expect(corrected.status, await corrected.clone().text()).toBe(200);
  }
  // 引用被迟到调动换掉又恢复：派生出的序列按重建当刻取 A 的序列；人工更正的序列保持；引用没变沿用现值。
  const expectedSequence = control === 'manual' ? b.id : control === 'same-reference' ? c.id : a.id;
  expect((await run(w)).runs[0]).toMatchObject({ failed: [], errors: [] });
  expect.soft((await w.records(person.id, '2026-10-09')).find((r) => r.isCurrent)).toMatchObject({
    id: adjustment.id,
    fields: {
      [reference]: control === 'same-reference' ? sourceB.id : sourceA.id,
      sequenceId: expectedSequence,
      ...(control === 'manual' ? { place: '人工更正' } : {}),
    },
  });
  expect((await w.records(person.id, '2026-10-10')).find((r) => r.isCurrent)).toMatchObject({
    id: transfer.id,
    fields: { [reference]: sourceB.id, sequenceId: c.id },
  });
  const beforeRetry = await versions(db, w.tenant.id, person.id);
  await run(w, '2026-10-10T02:00:00Z');
  expect(await versions(db, w.tenant.id, person.id)).toEqual(beforeRetry);
});
