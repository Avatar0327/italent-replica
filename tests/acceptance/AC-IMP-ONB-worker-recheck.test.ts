/**
 * F-645 S1b-5b 第 1 轮返工（DEC-1636）：写入前的复验只判本行涉及的对象、被跳过的文件内上级也过当前范围、
 * 写入成功时引用摘要取实际采用的引用。每例各用一个租户，收权后不还原。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { onboardRefsHash } from '../../apps/api/src/modules/employment/onboard-precheck.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import {
  authorizeInTransaction,
  editableModuleFields,
  registerScopeProvider,
  resolveModuleScopeInTransaction,
} from '../../apps/api/src/modules/permission/module-access.js';
import { codes, hired, issue, row, type Cells } from './AC-IMP-ONB-precheck-support.js';
import { crashAt, OK, STOPPED, workerWorld, type WorkerWorld } from './AC-IMP-ONB-worker-support.js';

const database = useTestDb();
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** 第 2 行成功后收回教育对象权限；第 3 行引用的职务在预检后停用，第 4 行没有问题。 */
async function withoutEducation(third: Cells) {
  const w = await workerWorld(database().db);
  const sequenceId = await w.job('sequences', 'SEQ');
  const postId = await w.job('posts', 'CLOSED', { sequenceId });
  const batchId = await w.precheckRows([row(2, { X: '合成学校' }), row(3, { I: 'CLOSED', ...third }), row(4)]);
  await w.changeJob('posts', postId, 1, { enabled: false });
  w.hooks.after = (rowNo, tx) => (rowNo === 2 ? w.take.object(tx, 'education') : undefined);
  const done = await w.execute(batchId);
  expect((await w.person(await w.idOf('C2'))).education).toMatchObject([{ school: '合成学校' }]);
  return { w, done };
}

it('AC-IMP-ONB 5b P2-2 只失去教育权限，没填教育的行引用出错：记该行错误，后面没填教育的行继续', async () => {
  const { w, done } = await withoutEducation({});
  expect(done.results).toEqual({ 2: OK, 3: 'failed I REF_DISABLED', 4: OK });
  expect(done).toMatchObject({ status: 'completed', lastError: null, createdCount: 2, errorRowCount: 1 });
  expect(await w.find('C3')).toBeNull();
  expect(await w.find('C4')).toMatchObject({ sources: ['src4'] });
});

it.each([
  ['学校', { X: '合成学校' }],
  ['专业', { Y: '合成专业' }],
] as const)('AC-IMP-ONB 5b P2-2 对照：引用出错的行填了%s，失去教育权限就停批', async (_name, cells) => {
  const { w, done } = await withoutEducation(cells);
  expect(done.results).toEqual({ 2: OK, 3: STOPPED, 4: STOPPED });
  expect(done).toMatchObject({ status: 'failed', lastError: 'SUBMITTER_FORBIDDEN', createdCount: 1 });
  expect([await w.find('C3'), await w.find('C4')]).toEqual([null, null]);
});

/** 员工对象只看得见名单里的人，其余判定都照真实授权器。 */
function seesOnly(w: WorkerWorld, personIds: readonly string[]): Authorizer {
  const { ctx } = w;
  const authorize: Authorizer = (request) => ctx.authorize(request);
  registerScopeProvider(authorize, {
    authorize: async (request, tx, options) => authorizeInTransaction(ctx.authorize, tx, options)(request),
    scope: async (query, tx) => {
      const scope = await resolveModuleScopeInTransaction(ctx, ctx, tx!, query.objectCode!);
      const terms = [{ dimension: 'reporting' as const, orgIds: [], personIds }];
      return query.objectCode === codes.employee ? { ...scope, all: false, terms } : scope;
    },
    fields: async () => new Set(),
    editableFields: async (_tenant, _user, objectCode, tx) =>
      (await editableModuleFields(ctx.authorize, tx, { ...ctx, now: ctx.clock() }, objectCode))!,
  });
  return authorize;
}

it('AC-IMP-ONB 5b P2-3 被跳过的文件内上级：看不见的与文件外引用同一人结果一致，不露出在职状态', async () => {
  const w = await workerWorld(database().db);
  const people = {
    Shown: await w.employee('Shown', w.orgId),
    Hidden: await w.employee('Hidden', w.orgId),
    ShownLeft: await w.employee('ShownLeft', w.orgId),
    HiddenLeft: await w.employee('HiddenLeft', w.orgId),
  };
  const names = Object.keys(people) as (keyof typeof people)[];
  // 同一批人各走两条路：一份文件里带上级自己那一行并选“跳过”，另一份只填上级工号
  const G = '2026-09-20';
  const inFile = await w.precheckRows(
    names.flatMap((name, i) => [row(10 + i, { AB: name, G }), row(20 + i, { C: name })]),
    Object.fromEntries(names.map((_, i) => [20 + i, 'skip' as const])),
  );
  const outside = await w.precheckRows(names.map((name, i) => row(30 + i, { AB: name, G })));
  for (const name of ['ShownLeft', 'HiddenLeft'] as const) await w.later.cancelEntry(people[name]);

  const on = w.engine(seesOnly(w, [people.Shown, people.ShownLeft]));
  const route = async (batchId: string, from: number) => {
    const { raw } = await w.execute(batchId, on);
    const told = await w.seen(batchId, on);
    const rows = names.map(async (name, i) => {
      const { status, errors, targetId } = raw.rows.find((r) => r.rowNo === from + i)!;
      const person = await w.find('C' + (from + i));
      const shown = told[from + i];
      return [name, { status, errors, targetId, shown, managerId: person && person.managerId }] as const;
    });
    return Object.fromEntries(await Promise.all(rows));
  };
  const skipped = await route(inFile, 10);
  const referenced = await route(outside, 30);
  const failed = (reason: string) => ({ status: 'failed', errors: [issue('AB', reason)], targetId: null });
  const expected = {
    Shown: { status: OK, errors: [], targetId: null, managerId: people.Shown },
    Hidden: failed('REF_NOT_FOUND'),
    ShownLeft: failed('VALIDATION_FAILED'),
    HiddenLeft: failed('REF_NOT_FOUND'),
  };
  expect(referenced).toMatchObject(expected);
  expect(skipped).toMatchObject(expected);
  expect(skipped).toEqual(referenced);
});

it('AC-IMP-ONB 5b P2-5 写入成功时引用摘要取实际采用的引用：职位换了所属职务才变', async () => {
  const w = await workerWorld(database().db);
  const sequenceId = await w.job('sequences', 'SEQ');
  const [first, second] = [await w.job('posts', 'FIRST', { sequenceId }), await w.job('posts', 'SECOND')];
  const moved = await w.job('positions', 'MOVED', { orgId: w.orgId, postId: first });
  await w.job('positions', 'STILL', { orgId: w.orgId, postId: first });
  await w.employee('Boss', w.orgId);
  const old = await w.employee('Old', w.orgId);
  const same: Cells[] = [{}, { H: 'STILL' }, { I: 'FIRST' }, { AB: 'C3' }, { AB: 'Boss' }, { AB: 'Old' }, { C: 'Old' }];
  const rows = [row(2, { H: 'MOVED' }), ...same.map((cells, i) => row(3 + i, cells))];
  const batchId = await w.precheckRows(rows, { 9: 'skip' });
  const hashes = async () =>
    Object.fromEntries((await w.facts(batchId)).rows.map((r) => [r.rowNo, r.resolvedRefsHash]));
  const before = await hashes();
  const adopted = (postId: string) => onboardRefsHash({ departmentId: w.orgId, positionId: moved }, null, { postId });
  expect(before[2]).toBe(adopted(first));

  await w.changeJob('positions', moved, 1, { postId: second });
  // 写完还没提交就中断：摘要和成功状态一起退回
  w.hooks.after = crashAt(2);
  expect((await w.execute(batchId)).results[2]).toBe('pending');
  expect(await hashes()).toEqual(before);

  w.hooks.after = undefined;
  const done = await w.takeOver(batchId);
  expect(done.results).toEqual({ 2: OK, 3: OK, 4: OK, 5: OK, 6: OK, 7: OK, 8: OK, 9: 'skipped' });
  // 只填职位时任职不另存职务，按入职日从职位带出
  const taken = await w.run((tx) =>
    tx.execute(sql`SELECT v.post_id FROM employment_records r
      JOIN job_position_versions v ON v.tenant_id=r.tenant_id AND v.object_id=r.position_id
        AND ${hired}::date BETWEEN v.start_date AND v.stop_date
      WHERE r.employee_id=(SELECT id FROM employment_employees WHERE code='C2')
      ORDER BY v.start_date DESC, v.version_no DESC LIMIT 1`),
  );
  expect(rowsOf(taken)).toEqual([{ post_id: second }]);
  expect(await w.manager('C6')).toBe(await w.idOf('C3'));
  expect(await w.manager('C8')).toBe(old);
  expect(adopted(second)).not.toBe(before[2]);
  expect(await hashes()).toEqual({ ...before, 2: adopted(second) });
});
