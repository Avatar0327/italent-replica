/** F-645 S1b-5b 人员导入接执行器：真实预检、真实执行接口、真实执行循环。收权停批与接管在 worker-stop。 */
import { createUser, sql, withPlatform } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import type { Authorizer } from '../../apps/api/src/authorization.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import {
  authorizeInTransaction,
  editableModuleFields,
  registerScopeProvider,
  resolveModuleScopeInTransaction,
} from '../../apps/api/src/modules/permission/module-access.js';
import { lockTenantInitGateShared } from '../../apps/api/src/tenant-init-gate.js';
import { row, trace, type Cells } from './AC-IMP-ONB-precheck-support.js';
import {
  crashAt,
  MANAGER_FAILED,
  MANAGER_INVALID,
  OK,
  SYSTEM,
  workerWorld,
  type WorkerWorld,
} from './AC-IMP-ONB-worker-support.js';
import { pauseOrgs, seedAdjustment } from './support/org-adjustment-execution.js';
import { cmd } from './support/tenant-api.js';

const database = useTestDb();
let w: WorkerWorld;
beforeAll(async () => {
  w = await workerWorld(database().db);
});
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  Object.assign(w.hooks, { claim: undefined, before: undefined, after: undefined });
  vi.restoreAllMocks();
});
const accounts = (email: string) =>
  withPlatform(database().db, async (tx) => rowsOf(await tx.execute(sql`SELECT id FROM users WHERE email=${email}`)));

it('AC-IMP-ONB 5b C1 P-08 下属行在上级行之前：两行都成功，直接上级就是文件里那个人', async () => {
  const batchId = await w.precheckRows([row(11, { AB: 'C13' }), row(12), row(13)]);
  const done = await w.execute(batchId);
  expect(await w.find('C13')).toMatchObject({ sources: ['src13'], managerId: null });
  expect(await w.manager('C11')).toBe(await w.idOf('C13'));
  expect(await w.manager('C12')).toBeNull();
  expect(done).toMatchObject({ status: 'completed', lastError: null, createdCount: 3, errorRowCount: 0 });
  expect(done.results).toEqual({ 11: OK, 12: OK, 13: OK });
});

it('AC-IMP-ONB 5b C1 P-08 三层：工号不分大小写，也可按原系统编码填上级', async () => {
  const done = await w.importRows([row(21, { AB: 'c22' }), row(22, { AB: 'src23' }), row(23)]);
  expect(await w.find('C23')).not.toBeNull();
  expect(await w.manager('C22')).toBe(await w.idOf('C23'));
  expect(await w.manager('C21')).toBe(await w.idOf('C22'));
  expect(done.results).toEqual({ 21: OK, 22: OK, 23: OK });
});

it('AC-IMP-ONB 5b C1 上级在库内、上级行已跳过：都按库内那个人写', async () => {
  const boss = await w.employee('Boss31', w.orgId);
  const old = await w.employee('Old32', w.orgId);
  const rows = [row(31, { AB: 'OLD32' }), row(32, { C: 'OLD32' }), row(33, { AB: 'BOSS31' })];
  const done = await w.importRows(rows, { 32: 'skip' });
  expect(await w.find('C31')).toMatchObject({ managerId: old });
  expect(await w.find('C33')).toMatchObject({ managerId: boss });
  expect(await w.find('OLD32')).toMatchObject({ id: old, sources: [] });
  expect(done.results).toEqual({ 31: OK, 32: 'skipped', 33: OK });
});

it('AC-IMP-ONB 5b C2 P-10 上级行执行时失败：下属和再下一级都报 AB，不建人，也不挂到占用工号的人', async () => {
  const batchId = await w.precheckRows([row(41, { AB: 'C42' }), row(42, { AB: 'C43' }), row(43), row(44)]);
  const taken = await w.employee('C43', w.orgId);
  const done = await w.execute(batchId);
  expect(done.results).toEqual({
    ...{ 41: MANAGER_FAILED, 42: MANAGER_FAILED },
    ...{ 43: 'failed C CONFLICT_APPEARED', 44: OK },
  });
  expect([await w.find('C41'), await w.find('C42')]).toEqual([null, null]);
  expect(await w.find('C43')).toMatchObject({ id: taken, sources: [] });
  expect(await w.find('C44')).toMatchObject({ managerId: null });
  expect(done).toMatchObject({ status: 'completed', createdCount: 1, errorRowCount: 3 });
});

/** 合成身份证号：按国标算校验位。 */
const idNumber = (seq: number) => {
  const body = '11010519900101' + String(seq).padStart(3, '0');
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  return body + '10X98765432'[weights.reduce((sum, weight, i) => sum + weight * Number(body[i]), 0) % 11];
};
it('AC-IMP-ONB 5b C5 S-24 中途只收回身份证号写权：有身份证号的行带列号失败，后面继续', async () => {
  const own = await workerWorld(database().db);
  const rows = [row(2, { N: idNumber(2) }), row(3, { N: idNumber(3) }), row(4), row(5, { N: idNumber(5) }), row(6)];
  const batchId = await own.precheckRows(rows);
  own.hooks.after = (rowNo, tx) => (rowNo === 2 ? own.take.edit(tx, 'profile', 'idNumber') : undefined);
  const done = await own.execute(batchId);
  const denied = 'failed N FIELD_WRITE_FORBIDDEN';
  expect(done.results).toEqual({ 2: OK, 3: denied, 4: OK, 5: denied, 6: OK });
  expect(done).toMatchObject({ status: 'completed', lastError: null, createdCount: 3, errorRowCount: 2 });
  expect([await own.find('C3'), await own.find('C5')]).toEqual([null, null]);
});

it.each([
  ['取消入职', 'cancelEntry', 51],
  ['入职日改晚', 'enterLater', 55],
] as const)('AC-IMP-ONB 5b C6 预检后库内上级%s：按下属入职日再判一次', async (_name, change, n) => {
  const boss = await w.employee('Boss' + n, w.orgId);
  const AB = 'Boss' + n;
  const batchId = await w.precheckRows([row(n, { AB, G: '2026-09-20' }), row(n + 1, { AB, G: '2026-09-03' })]);
  await w.later[change](boss);
  const done = await w.execute(batchId);
  // 入职日落在上级以前正常在职那一段的，仍算在职
  expect(done.results).toEqual({ [n]: MANAGER_INVALID, [n + 1]: OK });
  expect(await w.find('C' + n)).toBeNull();
  expect(await w.find('C' + (n + 1))).toMatchObject({ managerId: boss });
});

it.each([
  ['取消入职', 'cancelEntry', 61],
  ['入职日改晚', 'enterLater', 65],
] as const)('AC-IMP-ONB 5b C6 文件内上级建好后、下属写入前又%s：下属报 AB', async (_name, change, n) => {
  const rows = [row(n, { AB: 'C' + (n + 1), G: '2026-09-20' }), row(n + 1), row(n + 2)];
  const batchId = await w.precheckRows(rows);
  w.hooks.before = crashAt(n);
  const broken = await w.execute(batchId);
  expect(broken.results).toEqual({ [n]: 'pending', [n + 1]: OK, [n + 2]: OK });
  expect(await w.find('C' + (n + 1))).not.toBeNull();
  await w.later[change](await w.idOf('C' + (n + 1)));
  w.hooks.before = undefined;
  const done = await w.takeOver(batchId);
  expect(done.results).toEqual({ [n]: MANAGER_INVALID, [n + 1]: OK, [n + 2]: OK });
  expect(await w.find('C' + n)).toBeNull();
});

it('AC-IMP-ONB 5b C7 预检后手工建了同工号的人、或原系统编码已有映射：CONFLICT_APPEARED 并指到那个人', async () => {
  const batchId = await w.precheckRows([row(71), row(72), row(73)]);
  const same = await w.employee('c71', w.orgId);
  const other = await w.employee('Other72', w.orgId);
  await w.map({ src72: other });
  const done = await w.execute(batchId);
  expect(done.results).toEqual({
    ...{ 71: 'failed C CONFLICT_APPEARED', 72: 'failed B CONFLICT_APPEARED', 73: OK },
  });
  expect(done.targets).toMatchObject({ 71: same, 72: other });
  expect(await w.find('C71')).toMatchObject({ id: same, sources: [] });
  expect(await w.find('C72')).toBeNull();
  // 有权看这两个人的提交人看到的是“后来出现冲突”，不是“结果范围已变”
  expect(await w.seen(batchId)).toMatchObject({
    71: [{ column: 'C', reason: 'CONFLICT_APPEARED' }],
    72: [{ column: 'B', reason: 'CONFLICT_APPEARED' }],
  });
});

/** 除员工对象看不到任何人外，其余判定都照真实授权器。 */
function blindAuthorizer(x: WorkerWorld): Authorizer {
  const { ctx } = x;
  const authorize: Authorizer = (request) => ctx.authorize(request);
  registerScopeProvider(authorize, {
    authorize: async (request, tx, options) => authorizeInTransaction(ctx.authorize, tx, options)(request),
    scope: async (query, tx) => {
      const scope = await resolveModuleScopeInTransaction(ctx, ctx, tx!, query.objectCode!);
      return query.objectCode === MODULE_OBJECTS.employee.code ? { ...scope, all: false, terms: [] } : scope;
    },
    fields: async () => new Set(),
    editableFields: async (_tenant, _user, objectCode, tx) =>
      (await editableModuleFields(ctx.authorize, tx, { ...ctx, now: ctx.clock() }, objectCode))!,
  });
  return authorize;
}
it('AC-IMP-ONB 5b C7 占用者在提交人范围外：不指向对方，也不带对方任何信息', async () => {
  const batchId = await w.precheckRows([row(81), row(82), row(83)]);
  const hidden = [await w.employee('C81', w.orgId), await w.employee('Hidden82', w.orgId)];
  await w.map({ src82: hidden[1]! });
  const done = await w.execute(batchId, w.engine(blindAuthorizer(w)));
  expect(done.results).toEqual({
    ...{ 81: 'failed C CONFLICT_APPEARED', 82: 'failed B CONFLICT_APPEARED', 83: OK },
  });
  expect(done.targets).toEqual({ 81: null, 82: null, 83: null });
  const told = JSON.stringify([done.raw.rows, await w.seen(batchId)]);
  for (const secret of [...hidden, 'Hidden82', '库内C81']) expect(told).not.toContain(secret);
  expect(await w.find('C82')).toBeNull();
});

it('AC-IMP-ONB 5b C8 部门正在执行组织调整：只失败该行、整行零残留、不自动重试，放开后原样重导成功', async () => {
  const closing = await w.department('合成调整部门', 'ORG91');
  const rows = [row(91, { F: 'ORG91', X: '合成学校' }), row(92), row(93)];
  const batchId = await w.precheckRows(rows);
  const [userId, tenantId] = [w.ctx.userId, w.ctx.tenantId];
  const input = { createdBy: userId, subjectOrgId: closing, effectiveDate: '2026-10-01' };
  const adjustment = await seedAdjustment(database().db, tenantId, input);
  await pauseOrgs(database().db, tenantId, adjustment.id, [closing]);
  const tries: number[] = [];
  w.hooks.before = (rowNo) => void tries.push(rowNo);
  const done = await w.execute(batchId);
  expect(done.results).toEqual({ 91: SYSTEM, 92: OK, 93: OK });
  expect(done).toMatchObject({ status: 'completed', lastError: null, attempts: 1, createdCount: 2, errorRowCount: 1 });
  expect(tries).toEqual([91, 92, 93]);
  expect(await w.find('C91')).toBeNull();
  expect(await accounts('u91@example.com')).toEqual([]);

  // 单独一行再来一次，业务表、账号表、审计表逐行比对
  const alone = await w.precheckRows([row(94, { F: 'ORG91', X: '合成学校' })]);
  await w.queue(alone);
  const before = await w.snapshot();
  expect((await w.takeOver(alone)).results).toEqual({ 94: SYSTEM });
  expect(await w.snapshot()).toEqual(before);

  await w.run((tx) => tx.execute(sql`DELETE FROM org_adjustment_pauses WHERE adjustment_id=${adjustment.id}`));
  expect((await w.importRows(rows, { 92: 'skip', 93: 'skip' })).results).toEqual({
    91: OK,
    92: 'skipped',
    93: 'skipped',
  });
  expect((await w.importRows([row(94, { F: 'ORG91', X: '合成学校' })])).results).toEqual({ 94: OK });
  expect(await w.find('C91')).toMatchObject({ sources: ['src91'] });
});

it('AC-IMP-ONB 5b C8 写成员关系时撞上刚加好的同一成员：只失败该行、整行零残留、不自动重试，原样重导成功', async () => {
  const { db } = database();
  const user = await createUser(db, { email: 'u98@example.com', displayName: '合成成员' }, cmd());
  // 真并发会先在账号行上排队（见 worker-race-pg），这里让同一成员抢在这条插入前写入，真实代码才会撞上唯一键
  await db.execute(sql`CREATE FUNCTION test_join_first() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW.user_id = TG_ARGV[0]::uuid THEN
      INSERT INTO tenant_memberships(tenant_id,user_id) VALUES (NEW.tenant_id,NEW.user_id);
    END IF;
    RETURN NEW; END $$`);
  await db.execute(sql`CREATE TRIGGER zz_test_join_first BEFORE INSERT ON tenant_memberships
    FOR EACH ROW WHEN (pg_trigger_depth() = 0) EXECUTE FUNCTION test_join_first(${sql.raw(`'${user.id}'`)})`);
  const alone = await w.precheckRows([row(98, { X: '合成学校' })]);
  await w.queue(alone);
  const before = await w.snapshot();
  expect((await w.takeOver(alone)).results).toEqual({ 98: SYSTEM });
  expect(await w.snapshot()).toEqual(before);

  const rows = [row(98, { X: '合成学校' }), row(99)];
  const batchId = await w.precheckRows(rows);
  const tries: number[] = [];
  w.hooks.before = (rowNo) => void tries.push(rowNo);
  const done = await w.execute(batchId);
  expect(done.results).toEqual({ 98: SYSTEM, 99: OK });
  expect(done).toMatchObject({ status: 'completed', lastError: null, attempts: 1, createdCount: 1, errorRowCount: 1 });
  expect(tries).toEqual([98, 99]);

  await db.execute(sql`DROP TRIGGER zz_test_join_first ON tenant_memberships`);
  expect((await w.importRows(rows, { 99: 'skip' })).results).toEqual({ 98: OK, 99: 'skipped' });
  expect((await w.person(await w.idOf('C98'))).accounts).toMatchObject([{ userId: user.id }]);
});

it('AC-IMP-ONB 5b C9 员工类型填了“内部员工”而提交人缺写权：失败；留空的成功', async () => {
  const batchId = await w.precheckRows([row(101, { Z: '内部员工' }), row(102), row(103, { Z: '  ' })]);
  const done = await w.without({ hire: ['employType'] }, () => w.execute(batchId));
  expect(done.results).toEqual({ 101: 'failed Z FIELD_WRITE_FORBIDDEN', 102: OK, 103: OK });
  expect([await w.find('C101'), (await w.find('C102')) !== null]).toEqual([null, true]);
});

it('AC-IMP-ONB 5b C10 预检后引用的职务、用工关系被停用：各报所在列', async () => {
  const sequenceId = await w.job('sequences', 'SEQ111');
  const postId = await w.job('posts', 'POST111', { sequenceId });
  await w.run((tx) =>
    tx.execute(sql`INSERT INTO employment_types(tenant_id,id,name,effective_date,enabled)
      VALUES (${w.ctx.tenantId},gen_random_uuid(),'合成关系111','2025-01-01',true)`),
  );
  const cells: Cells[] = [{ I: 'POST111' }, { AA: '合成关系111' }, {}];
  const batchId = await w.precheckRows(cells.map((c, i) => row(111 + i, c)));
  await w.changeJob('posts', postId, 1, { enabled: false });
  await w.run((tx) => tx.execute(sql`UPDATE employment_types SET enabled=false WHERE name='合成关系111'`));
  const done = await w.execute(batchId);
  expect(done.results).toEqual({ 111: 'failed I REF_DISABLED', 112: 'failed AA REF_DISABLED', 113: OK });
  expect([await w.find('C111'), await w.find('C112')]).toEqual([null, null]);
});

it('AC-IMP-ONB 5b C10 决定为“覆盖”的行按内部错误停下：零写入，不建第二个人，不记成功', async () => {
  const old = await w.employee('C122', w.orgId);
  const batchId = await w.precheckRows([row(121), row(122), row(123)], { 122: 'overwrite' });
  const first = await w.execute(batchId);
  expect(first.results).toEqual({ 121: OK, 122: 'pending', 123: 'pending' });
  expect(first).toMatchObject({ status: 'running', attempts: 1 });
  const before = await w.snapshot();
  for (let attempt = 2; attempt < 5; attempt += 1) await expect(w.takeOver(batchId)).rejects.toThrow();
  const last = await w.takeOver(batchId);
  expect(last.results).toEqual({ 121: OK, 122: SYSTEM, 123: SYSTEM });
  expect(last).toMatchObject({ status: 'failed', attempts: 5, createdCount: 1 });
  expect(await w.snapshot()).toEqual(before);
  expect(await w.find('C122')).toMatchObject({ id: old, sources: [] });
});

const chunkReads = (statements: string[]) => statements.filter((s) => s.includes('from import_sheet_chunks'));
/** 没限定到某一块的读取，就是读整份原始行。 */
const wholeReads = (statements: string[]) => chunkReads(statements).filter((s) => !/chunk_no\s*=/.test(s));

it('AC-IMP-ONB 5b C11 整份原始行每批只读一次，不随行数增加；批次结束后不留在内存里', async () => {
  const read = async (from: number, n: number) => {
    const rows = Array.from({ length: n }, (_, i) => row(from + i, i ? { AB: 'C' + (from + i - 1) } : {}));
    const batchId = await w.precheckRows(rows);
    await w.queue(batchId);
    // 执行期间有人查这一批，走的是同一个判权方法，不得因此重新整理
    const context = { tenantId: w.ctx.tenantId, batchId, submittedBy: w.ctx.userId };
    w.hooks.after = (_rowNo, tx) => w.main.handler.authorize({ tx, ...context });
    const statements = await trace(database().db, () => w.drain(batchId));
    expect((await w.results(batchId)).createdCount).toBe(n);
    return { batchId, whole: wholeReads(statements).length };
  };
  const few = await read(131, 2);
  const more = await read(141, 7);
  expect([few.whole, more.whole]).toEqual([1, 1]);

  // 批次已经结束，再直接叫处理器写其中一行：对应关系要重新整理，说明上次的没有留着
  const context = { tenantId: w.ctx.tenantId, batchId: few.batchId, submittedBy: w.ctx.userId };
  const again = await trace(database().db, () =>
    w.run((tx) => w.main.handler.writeUnit({ tx, ...context }, { sheet: '人员', key: null, rowNos: [131] })),
  );
  expect(wholeReads(again)).toHaveLength(1);
});

it('AC-IMP-ONB 5b C11 执行者中途没了：同一次领取内不重复读，留下的五分钟后清掉；接管后重新读一次', async () => {
  const batchId = await w.precheckRows([row(181), row(182), row(183)]);
  const whole = async (stopAt?: number) => {
    w.hooks.before = stopAt ? crashAt(stopAt) : undefined;
    const running = () => w.drain(batchId).catch((error: unknown) => expect(String(error)).toContain('模拟中断'));
    return wholeReads(await trace(database().db, running)).length;
  };
  // 不换领取次数再写一行，写完整个撤掉：只看这次领取留下的对应关系还在不在
  const context = { tenantId: w.ctx.tenantId, batchId, submittedBy: w.ctx.userId };
  const sameClaim = async () => {
    const writing = () =>
      w.run(async (tx) => {
        await lockTenantInitGateShared(tx, w.ctx.tenantId);
        await w.main.handler.writeUnit({ tx, ...context }, { sheet: '人员', key: null, rowNos: [182] });
        throw new Error('撤掉这一行');
      });
    const statements = await trace(database().db, () => expect(writing()).rejects.toThrow('撤掉这一行'));
    return wholeReads(statements).length;
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await w.queue(batchId);
    expect(await whole(182)).toBe(1);
    expect(await sameClaim()).toBe(0);
    vi.advanceTimersByTime(299_000);
    expect(await sameClaim()).toBe(0);
    vi.advanceTimersByTime(300_000);
    expect(await sameClaim()).toBe(1);
    expect(await whole(183), '接管后不用旧执行者整理的').toBe(1);
    vi.advanceTimersByTime(300_000);
    expect(await whole()).toBe(1);
  } finally {
    vi.useRealTimers();
  }
  expect((await w.results(batchId)).results).toEqual({ 181: OK, 182: OK, 183: OK });
});

it('AC-IMP-ONB 5b C11 上下级分在两个暂存块里，也按行号找得到', async () => {
  const broken = Array.from({ length: 500 }, (_, i) => row(200 + i, { F: '' }));
  const done = await w.importRows([row(151), ...broken, row(152, { AB: 'C151' }), row(153, { AB: 'C152' })]);
  expect(done.raw.batch.total).toBe(503);
  expect(await w.manager('C152')).toBe(await w.idOf('C151'));
  expect(await w.manager('C153')).toBe(await w.idOf('C152'));
  expect(done).toMatchObject({ status: 'completed', createdCount: 3, errorRowCount: 500 });
});

it('AC-IMP-ONB 5b 到期清理只清指定批次的原始行，结果行留着', async () => {
  const [gone, kept] = [await w.precheckRows([row(161)]), await w.precheckRows([row(162)])];
  await w.run((tx) => w.main.handler.purge(tx, w.ctx.tenantId, [gone]));
  const [a, b] = [await w.facts(gone), await w.facts(kept)];
  expect(a.chunks.map((c) => c.rows)).toEqual([null]);
  expect(b.chunks.map((c) => c.rows)).toMatchObject([[{ rowNo: 162 }]]);
  expect(a.rows).toHaveLength(1);
});

it('AC-IMP-ONB 5b 已有账号但没绑定人员的邮箱：导入后绑到新人，不另建账号', async () => {
  const user = await createUser(database().db, { email: 'u171@example.com', displayName: '合成成员' }, cmd());
  expect((await w.importRows([row(171)])).results).toEqual({ 171: OK });
  expect((await w.person(await w.idOf('C171'))).accounts).toMatchObject([{ userId: user.id }]);
  expect(await accounts('u171@example.com')).toHaveLength(1);
});
