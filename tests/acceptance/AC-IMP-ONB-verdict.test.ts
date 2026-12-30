import { randomUUID } from 'node:crypto';
import type { Authorizer } from '@italent/api';
import { createUser, grantMembership, sql, withTenant, type Db, type Tx } from '@italent/db';
import { MODULE_OBJECTS } from '@italent/domain';
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it, vi } from 'vitest';
import { ImportKindRegistry, type ImportReader } from '../../apps/api/src/modules/employment/import-kind.js';
import { resolveOnboardRows } from '../../apps/api/src/modules/employment/onboard-resolve.js';
import {
  classifyOnboardRows,
  KEY_ABSENT,
  onboardTargets,
  targetFingerprint,
} from '../../apps/api/src/modules/employment/onboard-verdict.js';
import { rowsOf } from '../../apps/api/src/modules/employment/record-store.js';
import { registerScopeProvider, type ModuleScope } from '../../apps/api/src/modules/permission/module-access.js';
import { employmentSession, loginEmailOf, type EmploymentSession } from './AC-EMP-support.js';
import { cmd, tenantApi } from './support/tenant-api.js';
import { uniqueSuffix } from './support/unique.js';

const database = useTestDb();
// 预检时钟固定在租户当日 2026-09-25（上海），此时 UTC 仍是 09-24。人员造数用会话自带的 2026-10-01。
const clock = () => new Date('2026-09-24T16:30:00Z');
const today = '2026-09-25';
const before = '2026-09-22';
const day = '2026-09-23';
const after = '2026-09-24';
type Cells = Record<string, string>;
const row = (rowNo: number, extra: Cells = {}) => ({
  rowNo,
  values: { B: 'src' + rowNo, C: 'C' + rowNo, D: '合成人员', E: `u${rowNo}@example.com`, F: 'ORG', G: day, ...extra },
});
const issue = (column: string, reason: string) => ({ column, reason });
const mismatch = issue('B', 'KEY_MISMATCH');
const left = issue('C', 'TARGET_LEFT');
const bound = issue('E', 'LOGIN_BOUND_OTHER');
const invalid = issue('AB', 'VALIDATION_FAILED');
const failed = issue('AB', 'MANAGER_ROW_FAILED');
const cycle = issue('AB', 'MANAGER_CYCLE');
const sha256 = /^[0-9a-f]{64}$/;
const create = {
  outcome: 'create',
  errors: [],
  targetId: null,
  targetRevision: null,
  fingerprint: KEY_ABSENT,
  overwriteFields: [],
};
const rejected = (...errors: { column: string; reason: string }[]) => ({
  outcome: 'failed',
  errors,
  targetId: null,
  targetRevision: null,
  fingerprint: null,
  overwriteFields: [],
});
const overwrite = (targetId: string) => ({
  outcome: 'overwrite',
  errors: [],
  targetId,
  targetRevision: expect.any(Number) as number,
  fingerprint: expect.stringMatching(sha256) as string,
});

async function mapSources(db: Db, s: EmploymentSession, sources: Record<string, string>) {
  await withTenant(db, s.tenant.id, async (tx) => {
    const batch = randomUUID();
    await tx.execute(sql`INSERT INTO exit_import_batches (tenant_id,id,kind,command_id,submitted_by,file_name,total)
      VALUES (${s.tenant.id},${batch},'onboard',${batch},${s.user.id},'test.xlsx',1)`);
    for (const [source, id] of Object.entries(sources)) {
      await tx.execute(sql`INSERT INTO employee_import_mappings(tenant_id,source_code,employee_id,batch_id)
        VALUES (${s.tenant.id},${source},${id},${batch})`);
    }
  });
}

async function fixture(db: Db) {
  const s = await employmentSession(db, 'onboard-verdict');
  const tenantId = s.tenant.id;
  const departmentId = (await s.org('合成部门', { code: 'ORG', establishedOn: '2025-01-01' })).id;
  const step = async (id: string, body: Record<string, unknown>) =>
    s.business(id, { mode: 'direct', ...body }, (await s.getEmployee(id)).revision);
  const join = (id: string, effectiveDate: string, kind = 'hire') =>
    step(id, { kind, effectiveDate, fields: { departmentId } });
  const leave = (id: string, lastWorkDate: string) => step(id, { kind: 'leave', lastWorkDate });
  const person = async (code: string, hired?: string) => {
    const { id } = await s.employee('合成' + code, code);
    if (hired) await join(id, hired);
    return id;
  };
  const early = '2026-09-01';
  const people = {
    plain: await person('PLAIN', early),
    mapped: await person('MAPPED', early),
    other: await person('OTHER', early),
    dotted: await person('İ', early),
    circled: await person('Ⓐ', early),
    left: await person('LEFT', early),
    leftMapped: await person('LEFTMAPPED', early),
    retired: await person('RETIRED', early),
    edge: await person('EDGE', early),
    leaving: await person('LEAVING', early),
    back: await person('BACK', early),
    file: await person('FILE'),
    late: await person('LATE', after),
  };
  await leave(people.left, before);
  await leave(people.leftMapped, before);
  await step(people.retired, { kind: 'retirement', lastWorkDate: before, fields: {} });
  // 最后工作日 09-24，租户当日 09-25 起不在职。
  await leave(people.edge, after);
  await leave(people.leaving, '2026-09-28');
  await leave(people.back, '2026-09-10');
  await join(people.back, '2026-09-20', 'rehire');
  await mapSources(db, s, { srcMapped: people.mapped, srcLeft: people.leftMapped });
  const ctx: ImportReader = {
    tenantId,
    userId: s.user.id,
    timezone: 'Asia/Shanghai',
    clock,
    authorize: () => true,
    kinds: new ImportKindRegistry(),
  };
  const read = <T>(fn: (tx: Tx) => Promise<T>) => withTenant(db, tenantId, fn, { accessMode: 'read only' });
  type Rows = ReturnType<typeof row>[];
  const run = (rows: Rows, overrides: Partial<ImportReader> = {}) =>
    read((tx) => classifyOnboardRows(tx, { ...ctx, ...overrides }, rows));
  /** 4a 只看文件时的结论，用来证明重判确实改了方向。 */
  const fileOnly = async (rows: Rows) =>
    (await read((tx) => resolveOnboardRows(tx, ctx, rows))).map(({ errors }) => errors);
  const errors = async (rows: Rows) => (await run(rows)).map((r) => r.errors);
  const api = tenantApi(db, { clock });
  /** 档案只追加版本，走人员档案接口改值。 */
  async function patch(id: string, revision: number, body: Record<string, unknown>) {
    const path = '/api/tenant/personnel/employees/' + id;
    const response = await api.request('PATCH', path, { tenant: tenantId, user: s.user.id, ifMatch: revision, body });
    expect(response.status, await response.clone().text()).toBe(200);
  }
  /** 待入职：添加、取消、办理都走业务入口。 */
  async function pend(id: string, effectiveDate: string, action?: 'cancel' | 'complete', kind = 'hire') {
    const fields = { employType: 'internal', departmentId };
    const added = await step(id, { kind, pendingEntry: true, effectiveDate, fields });
    if (!action) return;
    const response = await s.request('POST', `/pending-entries/${added.id}/${action}`, {
      ifMatch: added.revision,
      body: action === 'complete' ? { probation: false } : {},
    });
    expect(response.status, await response.clone().text()).toBe(200);
  }
  return { s, people, ctx, read, run, fileOnly, errors, patch, person, leave, pend };
}

let x: Awaited<ReturnType<typeof fixture>>;
beforeAll(async () => {
  x = await fixture(database().db);
});

it('AC-IMP-ONB C1 分类表逐行判定，工号不分大小写，源编码区分大小写', async () => {
  const { plain, mapped } = x.people;
  expect(
    await x.run([
      row(2),
      row(3, { C: 'PLAIN' }),
      row(4, { C: 'MAPPED', B: 'srcMapped' }),
      row(5, { C: 'OTHER', B: 'SRCMAPPED' }),
    ]),
  ).toMatchObject([create, overwrite(plain), overwrite(mapped), overwrite(x.people.other)]);
  expect(await x.run([row(2, { C: 'MAPPED' })])).toMatchObject([rejected(mismatch)]);
  expect(await x.run([row(2, { B: 'srcMapped' })])).toMatchObject([rejected(mismatch)]);
  expect(await x.run([row(2, { C: 'PLAIN', B: 'srcMapped' })])).toMatchObject([rejected(mismatch)]);
  expect(await x.run([row(2, { C: 'LEFT' })])).toMatchObject([rejected(left)]);
  expect(await x.run([row(2, { C: 'plain' }), row(3, { B: 'SRCMAPPED' })])).toMatchObject([overwrite(plain), create]);
  // 源编码只差大小写就不是同一映射，已有映射的人因此对不上。
  expect(await x.run([row(2, { C: 'mapped', B: 'SRCMAPPED' })])).toMatchObject([rejected(mismatch)]);
  for (const [upper, lower, id] of [
    ['İ', 'i', x.people.dotted],
    ['Ⓐ', 'ⓐ', x.people.circled],
  ] as const) {
    const [fact] = await x.read(async (tx) =>
      rowsOf<{ equal: boolean }>(await tx.execute(sql`SELECT lower(${upper})=lower(${lower}) AS equal`)),
    );
    expect(await x.run([row(2, { C: upper })])).toMatchObject([overwrite(id)]);
    expect(await x.run([row(2, { C: lower })])).toMatchObject([fact!.equal ? overwrite(id) : create]);
  }
});

/** 本租户可见的每张表的内容摘要，任何一行变化都会改变结果。 */
async function tenantDigest(tx: Tx) {
  const tables = rowsOf<{ name: string }>(
    await tx.execute(sql`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p') AND has_table_privilege(c.oid,'SELECT') ORDER BY 1`),
  );
  expect(tables.length).toBeGreaterThan(100);
  const digests: Record<string, string | null> = {};
  for (const { name } of tables) {
    const [fact] = rowsOf<{ digest: string | null }>(
      await tx.execute(
        sql`SELECT md5(string_agg(md5(t::text),'' ORDER BY md5(t::text))) AS digest FROM ${sql.identifier(name)} t`,
      ),
    );
    digests[name] = fact!.digest;
  }
  return digests;
}

it('AC-IMP-ONB C2 P-02、P-03 为硬错误，不可勾选，全库没有任何写入', async () => {
  // 用可写事务跑，只读事务会掩盖误写。
  await withTenant(database().db, x.ctx.tenantId, async (tx) => {
    const start = await tenantDigest(tx);
    expect(start.employee_import_mappings).toEqual(expect.any(String));
    const result = await classifyOnboardRows(tx, x.ctx, [row(2, { C: 'MAPPED', B: 'B' }), row(3, { B: 'srcMapped' })]);
    expect(result).toMatchObject([rejected(mismatch), rejected(mismatch)]);
    expect(await tenantDigest(tx)).toEqual(start);
  });
});

it('AC-IMP-ONB C3 已离职按租户当日的在册状态判', async () => {
  const codes = ['LEFT', 'RETIRED', 'EDGE', 'LEAVING', 'FILE', 'BACK'];
  const rows = codes.map((C, i) => row(i + 2, { C }));
  const { leaving, file, back, edge } = x.people;
  const kept = [overwrite(leaving), overwrite(file), overwrite(back)];
  expect(await x.run(rows)).toMatchObject([rejected(left), rejected(left), rejected(left), ...kept]);
  // 同一时刻 UTC 还在最后工作日。
  expect(await x.run(rows, { timezone: 'UTC' })).toMatchObject([
    rejected(left),
    rejected(left),
    overwrite(edge),
    ...kept,
  ]);
});

async function outsideAccounts(db: Db) {
  const account = async (label: string) =>
    createUser(db, { email: `${label}-${uniqueSuffix()}@example.com`, displayName: '合成账号' }, cmd());
  const join = (tenantId: string, userId: string) =>
    grantMembership(db, { tenantId, userId, expectedRevision: 0 }, cmd());
  const member = await account('member');
  await join(x.ctx.tenantId, member.id);
  const nobody = await account('nobody');
  const foreign = await employmentSession(db, 'onboard-verdict-foreign');
  const { id } = await foreign.employee('外租户人员', 'FOREIGN');
  const org = await foreign.org('外租户部门', { code: 'ORG', establishedOn: '2025-01-01' });
  const hire = { kind: 'hire', mode: 'direct', effectiveDate: '2026-09-01', fields: { departmentId: org.id } };
  await foreign.business(id, hire, 1);
  await mapSources(db, foreign, { foreignSource: id });
  return { member: member.email!, nobody: nobody.email!, foreign: loginEmailOf(id) };
}
let accounts: Awaited<ReturnType<typeof outsideAccounts>>;
beforeAll(async () => {
  accounts = await outsideAccounts(database().db);
});

it('AC-IMP-ONB C4 登录邮箱已绑本租户另一人才算硬错误', async () => {
  const { plain, other } = x.people;
  expect(await x.run([row(2, { E: loginEmailOf(plain) })])).toMatchObject([rejected(bound)]);
  expect(await x.run([row(2, { C: 'OTHER', E: loginEmailOf(plain) })])).toMatchObject([rejected(bound)]);
  expect(await x.run([row(2, { C: 'PLAIN', E: loginEmailOf(plain) })])).toMatchObject([overwrite(plain)]);
  const shouted = `  ${loginEmailOf(plain).toUpperCase()}  `;
  expect(
    await x.run([row(2, { C: 'PLAIN', E: shouted }), row(3, { C: 'OTHER', E: loginEmailOf(other) })]),
  ).toMatchObject([overwrite(plain), overwrite(other)]);
  expect(await x.run([row(2, { E: shouted })])).toMatchObject([rejected(bound)]);
  // 未绑定、不属本租户、在别的租户已绑定，都与账号不存在时逐字段相同（只差填入的邮箱本身）。
  const outcome = async (E: string) => {
    const [result] = await x.run([row(2, { E })]);
    expect(result?.data?.email).toBe(E);
    return { ...result, data: { ...result!.data, email: '' } };
  };
  const absent = await outcome('absent@example.com');
  expect(absent).toMatchObject(create);
  for (const email of Object.values(accounts)) expect(await outcome(email)).toEqual(absent);
});

it('AC-IMP-ONB C4b 本人已有账号而文件邮箱不同，只覆盖档案邮箱，不动登录名和绑定', async () => {
  const { plain, other } = x.people;
  const [result] = await x.run([row(2, { C: 'PLAIN', E: 'changed@example.com' })]);
  expect(result).toMatchObject({ ...overwrite(plain), overwriteFields: ['email', 'name'] });
  expect(Object.keys(result!).sort()).toEqual(
    [
      ...['data', 'education', 'errors', 'fingerprint', 'ids', 'level', 'managerRowNo'],
      ...['outcome', 'overwriteFields', 'rowNo', 'targetId', 'targetRevision'],
    ].sort(),
  );
  expect(await x.run([row(2, { C: 'PLAIN', E: loginEmailOf(other) })])).toMatchObject([rejected(bound)]);
});

it('AC-IMP-ONB C5 多种硬错误并存时自上而下只取一条', async () => {
  const E = loginEmailOf(x.people.plain);
  expect(await x.run([row(2, { C: 'LEFTMAPPED' })])).toMatchObject([rejected(mismatch)]);
  expect(await x.run([row(2, { C: 'LEFTMAPPED', B: 'srcLeft' })])).toMatchObject([rejected(left)]);
  expect(await x.run([row(2, { C: 'LEFT', E })])).toMatchObject([rejected(left)]);
  expect(await x.run([row(2, { C: 'MAPPED', E })])).toMatchObject([rejected(mismatch)]);
  expect(await x.run([row(2, { C: 'LEFTMAPPED', B: 'srcMapped', E })])).toMatchObject([rejected(mismatch)]);
});

it('AC-IMP-ONB C6 上级行已在库内时，按库内任职在下属入职日是否在职重判', async () => {
  const pair = (C: string, managerDay: string, G: string) => [
    row(2, { AB: C, G }),
    row(3, { C, G: managerDay, E: 'boss@example.com' }),
  ];
  const cases = [
    // 文件判错、库内在职；文件判对、库内入职更晚。
    ['PLAIN', after, day, [invalid], []],
    ['LATE', before, day, [], [invalid]],
    // 库内入职日就是下属入职日。
    ['LATE', today, after, [invalid], []],
    // 离职后重聘：在职、已离职、重聘当天。
    ['BACK', after, '2026-09-10', [invalid], []],
    ['BACK', '2026-09-01', '2026-09-15', [], [invalid]],
    ['BACK', after, '2026-09-20', [invalid], []],
    // 有档案、没有任职记录。
    ['FILE', before, day, [], [invalid]],
  ] as const;
  for (const [code, managerDay, entry, old, now] of cases) {
    const rows = pair(code, managerDay, entry);
    const label = [code, managerDay, entry].join(' ');
    expect(await x.fileOnly(rows), label).toEqual([old, []]);
    expect(await x.errors(rows), label).toEqual([now, []]);
  }
  // 上级是文件内新增的人，仍比文件里的入职日期。
  const created = [row(2, { AB: 'src3' }), row(3, { G: after }), row(4, { AB: 'src3', G: after })];
  expect(await x.errors(created)).toEqual([[invalid], [], []]);
});

it('AC-IMP-ONB C7 重判后沿链从上到下重新传递，不留旧结论，不误删本行其他错误', async () => {
  // 5 是库内已有的上级，4、3、2 依次是下属；文件里下属排在前面。
  const chain = (C: string, managerDay: string, middle: Cells = {}, fill = 0) => [
    row(2, { AB: 'C3' }),
    row(3, { AB: 'src4', ...middle }),
    ...Array.from({ length: fill }, (_, i) => row(i + 10)),
    row(4, { AB: C }),
    row(5, { C, G: managerDay }),
  ];
  const ends = (rows: { rowNo: number }[]) => rows.map((r, i) => (r.rowNo < 10 ? i : -1)).filter((i) => i >= 0);
  for (const fill of [0, 200]) {
    const right = chain('PLAIN', after, {}, fill);
    const wrong = chain('LATE', before, {}, fill);
    const pick = <T>(all: T[]) => ends(right).map((i) => all[i]);
    expect(pick(await x.fileOnly(right))).toEqual([[failed], [failed], [invalid], []]);
    expect(pick(await x.errors(right))).toEqual([[], [], [], []]);
    expect(pick(await x.fileOnly(wrong))).toEqual([[], [], [], []]);
    expect(pick(await x.errors(wrong))).toEqual([[failed], [failed], [invalid], []]);
  }
  const missing = issue('F', 'REF_NOT_FOUND');
  expect(await x.errors(chain('PLAIN', after, { F: 'missing' }))).toEqual([[failed], [missing], [], []]);
  expect(await x.errors(chain('LATE', before, { F: 'missing' }))).toEqual([[failed], [missing, failed], [invalid], []]);
  expect(await x.errors(chain('PLAIN', after, { D: '' }))).toEqual([[failed], [issue('D', 'REQUIRED')], [], []]);

  // 环内和环下游都有库内已有的人，结论与只看文件时一样。
  const loop = [
    row(2, { C: 'PLAIN', AB: 'src3' }),
    row(3, { C: 'OTHER', AB: 'PLAIN' }),
    row(4, { AB: 'PLAIN' }),
    row(5, { C: 'BACK', AB: 'src4' }),
  ];
  expect(await x.errors(loop)).toEqual([[cycle], [cycle], [failed], [failed]]);
  expect(await x.fileOnly(loop)).toEqual([[cycle], [cycle], [failed], [failed]]);
  expect((await x.run(loop)).map((r) => r.outcome)).toEqual(['failed', 'failed', 'failed', 'failed']);
});

it('AC-IMP-ONB C8 上级行有新判出的硬错误，下属一律失败，即使上级在库里有人', async () => {
  const managers: [Cells, { column: string; reason: string }][] = [
    [{ C: 'MAPPED' }, mismatch],
    [{ C: 'LEFT' }, left],
    [{ C: 'OTHER', E: loginEmailOf(x.people.plain) }, bound],
  ];
  for (const [cells, error] of managers) {
    const rows = [row(2, { AB: 'C3' }), row(3, { AB: cells.C! }), row(4, cells)];
    expect(await x.fileOnly(rows)).toEqual([[], [], []]);
    expect(await x.run(rows)).toMatchObject([rejected(failed), rejected(failed), rejected(error)]);
  }
  // 下属自己也在库内时同样失败，不给目标和指纹。
  expect(await x.run([row(2, { C: 'PLAIN', AB: 'LEFT' }), row(3, { C: 'LEFT' })])).toMatchObject([
    rejected(failed),
    rejected(left),
  ]);
});

it('AC-IMP-ONB C9 指纹只随目标、版本和将覆盖字段的当前值变化', () => {
  const id = randomUUID();
  const base = { id, revision: 3, current: { name: '甲', email: 'a@example.com', mobilePhone: null, gender: '男' } };
  const fields = ['email', 'mobilePhone', 'name'];
  const of = (patch: object = {}, current: object = {}) =>
    targetFingerprint({ ...base, ...patch, current: { ...base.current, ...current } }, fields);
  expect(of()).toMatch(sha256);
  expect(of()).toBe(of());
  expect(targetFingerprint(base, [...fields].reverse())).toBe(of());
  expect(of({}, { gender: '女', nation: '汉族' })).toBe(of());
  const changed = [
    of({ id: randomUUID() }),
    of({ revision: 4 }),
    of({}, { name: '乙' }),
    of({}, { email: 'b@example.com' }),
    of({}, { mobilePhone: '' }),
    of({}, { mobilePhone: 'null' }),
    targetFingerprint(base, ['email', 'name']),
    KEY_ABSENT,
  ];
  expect(new Set([of(), ...changed]).size).toBe(changed.length + 1);
  // 相邻两个值不能互相串位。
  expect(of({}, { email: 'ab', name: 'c' })).not.toBe(of({}, { email: 'a', name: 'bc' }));
});

it('AC-IMP-ONB C9 覆盖字段只含非空且会写入的档案列，指纹取库内当前值', async () => {
  const id = await x.person('PROFILE', '2026-09-01');
  const cells: Cells = { C: 'PROFILE', E: 'profile@example.com' };
  const profile: Cells = {
    ...{ K: '2020-01-02', N: '11010519491231002X', O: '13800000000', P: 'home@example.com', Q: '女' },
    ...{ R: '1990-03-04', S: '汉族', T: '群众', U: '合成户籍', V: '合成籍贯', W: '110000' },
  };
  const columns = [
    ...['backupMail', 'birthday', 'email', 'gender', 'householdAddress', 'idNumber', 'idType', 'mobilePhone'],
    ...['name', 'nation', 'nativeRegionCode', 'politicalStatus', 'registAddress', 'workDate'],
  ];
  const one = async (extra: Cells = {}) => {
    const [result] = await x.run([row(2, { ...cells, ...extra })]);
    expect(result).toMatchObject(overwrite(id));
    return result!;
  };
  const target = async () => (await x.read((tx) => onboardTargets(tx, x.ctx.tenantId, [id], today))).get(id)!;
  expect((await one({ ...profile, X: '合成学校', Y: '合成专业', L: '合成地点', AC: '备注' })).overwriteFields).toEqual(
    columns,
  );
  const first = await one({ O: '13800000000' });
  expect(first.overwriteFields).toEqual(['email', 'mobilePhone', 'name']);
  expect(await one({ O: '13800000000' })).toEqual(first);
  // 文件里的新值不影响指纹，只有库内当前值影响。
  expect((await one({ O: '13900000000', D: '合成新名' })).fingerprint).toBe(first.fingerprint);
  const start = await target();
  expect(start).toMatchObject({ id, revision: first.targetRevision, mapped: false, left: false });
  expect(start.current).toMatchObject({ name: '合成PROFILE' });
  expect(targetFingerprint(start, first.overwriteFields)).toBe(first.fingerprint);

  // 只改不覆盖的列：版本变了指纹就变，把版本换回去则覆盖字段部分不变。
  await x.patch(id, start.revision, { gender: '男' });
  const second = await one({ O: '13800000000' });
  expect(second.targetRevision).toBeGreaterThan(start.revision);
  expect(second.fingerprint).not.toBe(first.fingerprint);
  const unrelated = await target();
  // 每个覆盖字段都对得上档案版本的一列，否则当前值恒为空，指纹察觉不到变化。
  expect(Object.keys(unrelated.current)).toEqual(expect.arrayContaining(columns));
  expect(targetFingerprint({ ...unrelated, revision: start.revision }, first.overwriteFields)).toBe(first.fingerprint);

  await x.patch(id, unrelated.revision, { mobilePhone: '13700000000', birthday: '1990-03-04' });
  const covered = await target();
  expect(covered.current).toMatchObject({ mobilePhone: '13700000000', birthday: '1990-03-04', gender: '男' });
  expect((await one({ O: '13800000000' })).fingerprint).not.toBe(second.fingerprint);
  expect(targetFingerprint({ ...covered, revision: start.revision }, first.overwriteFields)).not.toBe(
    first.fingerprint,
  );
  // 覆盖写入按档案版本号判漂移，这里给出的就是写入端要核对的那个版本。
  const [latest] = await x.read(async (tx) =>
    rowsOf<{ revision: number }>(
      await tx.execute(sql`SELECT max(revision)::int AS revision FROM personnel_employee_versions
        WHERE tenant_id=${x.ctx.tenantId} AND employee_id=${id}`),
    ),
  );
  expect(covered.revision).toBe(latest!.revision);
});

it('AC-IMP-ONB C10 4a 已有错误的行不分类，没有目标和指纹', async () => {
  const E = loginEmailOf(x.people.other);
  const rows = [
    row(2, { C: 'PLAIN', D: '' }),
    row(3, { C: 'MAPPED', F: 'missing' }),
    row(4, { C: 'LEFT', H: 'missing' }),
    row(5, { E, AB: 'missing' }),
    row(6, { C: 'OTHER', B: 'src7' }),
    row(7, { C: 'other' }),
  ];
  const old = await x.fileOnly(rows);
  expect(old.map((e) => e.length > 0)).toEqual([true, true, true, true, true, true]);
  expect(await x.run(rows)).toMatchObject(old.map((errors) => rejected(...errors)));
});

it('AC-IMP-ONB C11 READ ONLY 全程可跑，200 行与 1 行等次，201 行至多再加一组', async () => {
  const count = (n: number) =>
    x.read(async (tx) => {
      const mode = rowsOf<{ transaction_read_only: string }>(await tx.execute(sql`SHOW transaction_read_only`));
      expect(mode[0]?.transaction_read_only).toBe('on');
      const execute = vi.spyOn(tx, 'execute');
      const select = vi.spyOn(tx, 'select');
      const people = ['PLAIN', 'OTHER', 'LEAVING', 'BACK', 'FILE'];
      const input = Array.from({ length: n }, (_, i) =>
        row(i + 2, { C: people[i] ?? 'C' + (i + 2), ...(i >= people.length ? { AB: people[i % 4]! } : {}) }),
      );
      const result = await classifyOnboardRows(tx, x.ctx, input);
      const known = Math.min(n, people.length);
      expect(result.map((r) => r.outcome)).toEqual([
        ...Array<string>(known).fill('overwrite'),
        ...Array<string>(n - known).fill('create'),
      ]);
      return execute.mock.calls.length + select.mock.calls.length;
    });
  const one = await count(1);
  expect(await count(200)).toBe(one);
  const next = await count(201);
  expect(next).toBeGreaterThan(one);
  expect(next).toBeLessThanOrEqual(2 * one);
});

it('AC-IMP-ONB C12 别的租户的工号和源编码不算占用，范围外人员与不存在相同', async () => {
  expect(await x.run([row(2, { C: 'FOREIGN' }), row(3, { B: 'foreignSource' })])).toMatchObject([create, create]);
  const authorize: Authorizer = () => true;
  const all: ModuleScope = { all: true, hasDataPermission: true, orgIds: [], personIds: [] };
  const none: ModuleScope = { ...all, all: false, terms: [] };
  registerScopeProvider(authorize, {
    authorize: async () => true,
    scope: async (q) => (q.objectCode === MODULE_OBJECTS.employee.code ? none : all),
    fields: async () => new Set(),
  });
  const rows = [row(2, { C: 'PLAIN' }), row(3, { C: 'MAPPED' }), row(4, { B: 'srcMapped' }), row(5, { C: 'LEFT' })];
  expect(await x.run(rows, { authorize })).toMatchObject([create, create, create, create]);
});

let entrants: Record<'WAIT' | 'CANCEL' | 'DONE' | 'AGAIN' | 'QUIT', string>;
beforeAll(async () => {
  const { person, leave, pend } = x;
  entrants = {
    WAIT: await person('WAIT'),
    CANCEL: await person('CANCEL'),
    DONE: await person('DONE'),
    AGAIN: await person('AGAIN', '2026-09-01'),
    QUIT: await person('QUIT', '2026-09-01'),
  };
  await pend(entrants.WAIT, before);
  await pend(entrants.CANCEL, before, 'cancel');
  await pend(entrants.DONE, day, 'complete');
  // 以前在职、后来离职，现在又待入职或又取消入职。
  await leave(entrants.AGAIN, '2026-09-10');
  await pend(entrants.AGAIN, '2026-09-20', undefined, 'rehire');
  await leave(entrants.QUIT, '2026-09-10');
  await pend(entrants.QUIT, '2026-09-20', 'cancel', 'rehire');
});

// DEC-1611：看覆盖下属入职日的那条记录自己的状态，不看此人现在的状态。
const entrantCases = [
  ['待入职', 'WAIT', day, [invalid]],
  ['已取消入职', 'CANCEL', day, [invalid]],
  ['已办妥入职，与下属同日', 'DONE', day, []],
  ['现在又待入职，下属入职日在以前的在职期内', 'AGAIN', '2026-09-05', []],
  ['现在又待入职，下属入职日在待入职期内', 'AGAIN', day, [invalid]],
  ['重聘后又取消，下属入职日在以前的在职期内', 'QUIT', '2026-09-05', []],
  ['重聘后又取消，下属入职日在取消的那段内', 'QUIT', day, [invalid]],
] as const;

it.each(entrantCases)('AC-IMP-ONB C13 上级在库内、不在文件里：%s', async (_, AB, G, expected) => {
  const [result] = await x.run([row(2, { AB, G })]);
  expect(result!.errors).toEqual(expected);
  expect(result!.ids.directManagerId).toBe(expected.length ? undefined : entrants[AB]);
});

it.each(entrantCases)('AC-IMP-ONB C14 上级在库内、也在文件里：%s', async (_, C, G, expected) => {
  // 文件里的入职日期故意给出相反结论，证明最终按库内任职重判。
  const wrong = expected.length ? [] : [invalid];
  const rows = [row(2, { AB: C, G }), row(3, { C, G: expected.length ? G : today })];
  expect(await x.fileOnly(rows)).toEqual([wrong, []]);
  expect(await x.errors(rows)).toEqual([expected, []]);
});

it('AC-IMP-ONB C15 待入职、已取消入职的人自己被文件命中，仍不算已离职', async () => {
  const codes = ['WAIT', 'CANCEL', 'DONE', 'AGAIN', 'QUIT'] as const;
  const rows = codes.map((C, i) => row(i + 2, { C }));
  expect(await x.run(rows)).toMatchObject(codes.map((code) => overwrite(entrants[code])));
});
