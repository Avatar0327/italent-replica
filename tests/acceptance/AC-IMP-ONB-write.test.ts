/**
 * F-645 S1b-5a 单行写入（C1、C2、C5～C8）。行一律由真实解析和引用解析得出，写入走真实端口和真实授权器。
 */
import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { AppError, type ErrorCode } from '../../apps/api/src/errors.js';
import type * as Employees from '../../apps/api/src/modules/employment/employees.js';
import type * as WriteService from '../../apps/api/src/modules/employment/write-service.js';
import type * as Provisioning from '../../apps/api/src/modules/permission/user-provisioning.js';
import type * as EmployeeWrite from '../../apps/api/src/modules/personnel/employee-write.js';
import type * as Subsets from '../../apps/api/src/modules/personnel/subsets.js';
import { onboardRefsHash } from '../../apps/api/src/modules/employment/onboard-precheck.js';
import { loadJobObject } from '../../apps/api/src/modules/job/read-model.js';
import { hired, issue, row, type Cells } from './AC-IMP-ONB-precheck-support.js';
import {
  FULL,
  internalError,
  objectError,
  rowErrors,
  wording,
  writeWorld,
  type WriteWorld,
} from './AC-IMP-ONB-write-support.js';

type Step = 'employee' | 'profile' | 'education' | 'account' | 'hire';
/** 指定步骤的真实端口执行完以后再抛错，用来核对这一步已写的内容也会回滚。 */
const inject = vi.hoisted(() => ({ step: '' as string, error: undefined as unknown, reached: 0 }));
const after = vi.hoisted(() => (step: string) => {
  if (inject.step !== step) return;
  inject.reached += 1;
  throw inject.error;
});
vi.mock('../../apps/api/src/modules/employment/employees.js', async (original) => {
  const actual = await original<typeof Employees>();
  const createEmployee: typeof actual.createEmployee = async (...args) => {
    const saved = await actual.createEmployee(...args);
    after('employee');
    return saved;
  };
  return { ...actual, createEmployee };
});
vi.mock('../../apps/api/src/modules/personnel/employee-write.js', async (original) => {
  const actual = await original<typeof EmployeeWrite>();
  const appendEmployee: typeof actual.appendEmployee = async (...args) => {
    const saved = await actual.appendEmployee(...args);
    after('profile');
    return saved;
  };
  return { ...actual, appendEmployee };
});
vi.mock('../../apps/api/src/modules/personnel/subsets.js', async (original) => {
  const actual = await original<typeof Subsets>();
  const saveSubset: typeof actual.saveSubset = async (...args) => {
    const saved = await actual.saveSubset(...args);
    after('education');
    return saved;
  };
  return { ...actual, saveSubset };
});
vi.mock('../../apps/api/src/modules/permission/user-provisioning.js', async (original) => {
  const actual = await original<typeof Provisioning>();
  const provisionEmployeeUser: typeof actual.provisionEmployeeUser = async (...args) => {
    const saved = await actual.provisionEmployeeUser(...args);
    after('account');
    return saved;
  };
  return { ...actual, provisionEmployeeUser };
});
vi.mock('../../apps/api/src/modules/employment/write-service.js', async (original) => {
  const actual = await original<typeof WriteService>();
  const createEmploymentBusiness: typeof actual.createEmploymentBusiness = async (...args) => {
    const saved = await actual.createEmploymentBusiness(...args);
    after('hire');
    return saved;
  };
  return { ...actual, createEmploymentBusiness };
});

const database = useTestDb();
let x: WriteWorld;
let refs: Awaited<ReturnType<WriteWorld['references']>>;
beforeAll(async () => {
  x = await writeWorld(database().db);
  refs = await x.references();
});
afterEach(() => {
  Object.assign(inject, { step: '', error: undefined, reached: 0 });
});
async function failing<T>(step: Step, error: unknown, action: () => Promise<T>): Promise<T> {
  Object.assign(inject, { step, error, reached: 0 });
  try {
    const result = await action();
    expect(inject.reached, step + ' 应执行到').toBe(1);
    return result;
  } finally {
    inject.step = '';
  }
}
const taken = 'CONFLICT_APPEARED';
const invalid = 'VALIDATION_FAILED';
/** 解析时还没有占用者，写入前才出现。解析时就已命中的行另有用例（DEC-1629④）。 */
async function occupied(cells: Cells, occupy: () => Promise<unknown>) {
  const [found, batchId] = [await x.resolve(cells), await x.batch()];
  await occupy();
  return x.refused(() => x.write(found, batchId));
}

it('AC-IMP-ONB 5a C1 M-01a 只填必填列的一行，五处都读得回，没有教育经历', async () => {
  const found = await x.resolve({}, 1001);
  const batchId = await x.batch();
  const saved = await x.person(await x.write(found, batchId));
  expect(saved.employee).toMatchObject({ code: 'C1001', name: '合成甲1001' });
  expect(saved.profile).toMatchObject({
    ...{ name: '合成甲1001', email: 'u1001@example.com' },
    ...{ idType: null, idNumber: null, backupMail: null, mobilePhone: null, lastSchool: null },
  });
  expect(saved.education).toEqual([]);
  expect(saved.accounts).toMatchObject([{ email: 'u1001@example.com', status: 'active', userType: 'internal' }]);
  expect(saved.records).toMatchObject([
    {
      ...{ kind: 'hire', startDate: hired, entryDate: hired, departmentId: x.orgId, employType: 'internal' },
      ...{ positionId: null, postId: null, levelId: null, sequenceId: null, directManagerId: null, remarks: null },
    },
  ]);
  // 写完当场就能读到时间线，不等定时任务
  expect(saved.timeline).toMatchObject([{ recordId: saved.records[0]!.id, startDate: hired }]);
  expect(saved.mappings).toMatchObject([{ sourceCode: 'src1001', batchId }]);
});

it('AC-IMP-ONB 5a C2 M-02a 29 列里除 A 外逐列写入并读回', async () => {
  const cells = { ...FULL, B: ' Src-MiXed ', E: 'Mixed.Case@Example.com' };
  const batchId = await x.batch();
  const saved = await x.person(await x.write(await x.resolve(cells, 1002), batchId));
  expect(saved.mappings).toMatchObject([{ sourceCode: 'Src-MiXed', batchId }]);
  expect(saved.employee).toMatchObject({ code: 'C1002', name: '合成甲1002' });
  expect(saved.accounts).toMatchObject([{ email: 'mixed.case@example.com', status: 'active' }]);
  expect(saved.profile).toMatchObject({
    ...{ name: '合成甲1002', email: 'mixed.case@example.com', workDate: '2020-01-01' },
    ...{ idType: 'id_card', idNumber: FULL.N, mobilePhone: FULL.O, backupMail: 'personal.mail@example.com' },
    ...{ gender: '男', birthday: '1949-12-31', nation: '汉族', politicalStatus: '群众' },
    ...{ householdAddress: '合成户籍', registAddress: '合成籍贯', nativeRegionCode: '310000' },
    ...{ lastSchool: '合成学校', major: '合成专业' },
  });
  expect(saved.education).toMatchObject([
    { school: '合成学校', major: '合成专业', isHighestEducation: true, isMainMajor: true },
  ]);
  expect(saved.records).toMatchObject([
    {
      ...{ startDate: hired, departmentId: x.orgId, positionId: refs.positionId, postId: refs.postId },
      ...{ levelId: refs.levelId, place: '合成地点', placeRegionCode: '110000', employType: 'intern' },
      ...{ employmentType: refs.employmentType, directManagerId: refs.bossId, remarks: '合成备注' },
    },
  ]);
});

it.each([
  ['X', { school: '合成学校', major: null }],
  ['Y', { school: null, major: '合成专业' }],
] as const)('AC-IMP-ONB 5a C2 教育只填 %s 列也建一条，另一列留空', async (column, expected) => {
  const saved = await x.person(await x.add({ [column]: FULL[column]! }));
  expect(saved.education).toMatchObject([{ ...expected, isHighestEducation: true, isMainMajor: true }]);
});

it('AC-IMP-ONB 5a C5 工号已被占用报 C 列，大小写不同也算', async () => {
  const error = await occupied({ C: 'tAKEN' }, () => x.employee('Taken'));
  expect(rowErrors(error)).toEqual([issue('C', taken)]);
  expect(wording(error)).not.toMatch(/taken|库内/i);
});

it('AC-IMP-ONB 5a C5 邮箱账号已绑别人报 E 列', async () => {
  const id = await x.employee('Bound', x.orgId, 'bound@example.com');
  const error = await x.refusedRow({ E: 'Bound@example.com' });
  expect(rowErrors(error)).toEqual([issue('E', 'LOGIN_BOUND_OTHER')]);
  expect(wording(error)).not.toMatch(new RegExp(`bound@|库内|${id}`, 'i'));
});

it('AC-IMP-ONB 5a C5 原系统编码已被占用报 B 列；只差大小写不算占用', async () => {
  const id = await x.employee('Mapped');
  const error = await occupied({ B: 'Used' }, () => x.map({ Used: id }));
  expect(rowErrors(error)).toEqual([issue('B', taken)]);
  expect(wording(error)).not.toMatch(new RegExp(`used|库内|${id}`, 'i'));
  expect((await x.person(await x.add({ B: 'used' }))).mappings).toMatchObject([{ sourceCode: 'used' }]);
});

it('AC-IMP-ONB 5a C5 看不见占用者的提交人：值有没有被占用，得到的错误逐字相同', async () => {
  const id = await x.employee('Hidden', x.orgId, 'hidden@example.com');
  await x.map({ HiddenSource: id });
  const hits: Cells[] = [{ C: 'HIDDEN' }, { E: 'hidden@example.com' }, { B: 'HiddenSource' }];
  const compare = async () => {
    const free = await x.refusedRow();
    for (const cells of hits) expect(wording(await x.refusedRow(cells))).toBe(wording(free));
    expect(wording(free)).not.toMatch(new RegExp(`hidden|库内|${id}`, 'i'));
    return free;
  };
  // 缺查看权就没有写权，缺整租户范围就停整批：都在查占用之前拒绝，试不出占用
  const unseen = { employee: ['code', 'name'], profile: ['name', 'email'] };
  const fields = await x.withFields(unseen, { can_view: false }, compare);
  expect(rowErrors(fields)).toEqual(['C', 'D', 'E'].map((column) => issue(column, 'FIELD_WRITE_FORBIDDEN')));
  for (const object of ['employee', 'profile'] as const) {
    const scope = await x.lacking(object, 'scope', compare);
    expect(objectError(scope)).toMatchObject({ status: 403, details: { reason: 'IMPORT_SCOPE_REQUIRED' } });
  }
});

it.each(['ABOVE', 'OTHERTYPE'])('AC-IMP-ONB 5a C5 DEC-1602③ 职级 %s 不在职务允许的类别或区间内，报 J 列', async (J) => {
  // I 列为空时，写入端口按职位自带的职务校验
  for (const cells of [{ I: 'POST' }, { H: 'POS' }] as Cells[]) {
    const error = await x.refusedRow({ ...cells, J });
    expect(rowErrors(error)).toEqual([issue('J', invalid)]);
    expect(wording(error)).not.toMatch(/ABOVE|OTHERTYPE|职级/);
  }
});

it('AC-IMP-ONB 5a C5 黑名单命中只报无列号的校验失败，不带对方姓名和拉黑原因', async () => {
  await x.run((tx) =>
    tx.execute(sql`INSERT INTO employment_blacklist(tenant_id,name,mobile_phone,reason,blacklist_date,source)
      VALUES (${x.ctx.tenantId},'合成黑名单人','13800000001','integrity','2026-01-01','manual')`),
  );
  const error = await x.refusedRow({ D: '合成黑名单人', O: '13800000001' });
  expect(rowErrors(error)).toEqual([{ column: null, reason: invalid }]);
  expect(wording(error)).not.toMatch(/合成黑名单人|诚信|integrity|黑名单/);
});

const refusal = (code: ErrorCode, details?: object) => new AppError(code, '含看不见的人的原文', details);
it.each([
  ['职位资源', {}, { field: 'positions' }, 'H'],
  ['职务资源，I 列有值', { I: 'POST' }, { field: 'posts' }, 'I'],
  ['职务资源，I 列为空时来自职位', { H: 'POS' }, { field: 'posts' }, 'H'],
  ['序列', { I: 'POST' }, { field: 'sequences' }, 'I'],
  ['职级资源', {}, { field: 'levels' }, 'J'],
  ['上级', {}, { field: 'managerId' }, 'AB'],
  ['工作地省份', {}, { field: 'placeRegionCode', reason: 'X' }, 'M'],
  ['部门', {}, { field: 'departmentId' }, 'F'],
  ['没有对应列的字段', {}, { field: 'grades' }, null],
  ['没有字段', {}, undefined, null],
] as const)('AC-IMP-ONB 5a C5 其他领域校验：%s', async (_name, cells, details, column) => {
  const error = await failing('hire', refusal(invalid, details), () => x.refusedRow(cells));
  expect(rowErrors(error)).toEqual([{ column, reason: invalid }]);
  expect(wording(error)).not.toContain('原文');
});

const pg = (code: string, constraint?: string) => Object.assign(new Error('pg ' + code), { code, constraint });
it.each([
  ['死锁', pg('40P01')],
  ['锁超时', pg('55P03')],
  ['别处的唯一键冲突', pg('23505', 'employment_records_x')],
  ['版本冲突', refusal('REVISION_CONFLICT')],
  ['账号正被登记', refusal('CONFLICT', { reason: 'BUSY' })],
  ['组织调整执行中', refusal('CONFLICT', { reason: 'ORG_ADJUSTMENT_EXECUTING' })],
  ['服务不可用', refusal('SERVICE_UNAVAILABLE')],
] as const)('AC-IMP-ONB 5a C5 %s 原样抛出，不映射成行错误', async (_name, error) => {
  for (const step of ['profile', 'account', 'hire'] as const)
    expect(await failing(step, error, () => x.refusedRow())).toBe(error);
});

it.each(['employee', 'profile', 'education', 'account', 'hire'] as const)(
  'AC-IMP-ONB 5a C6 %s 写完后失败，全部回滚；停用成员、外部成员保持原状',
  async (step) => {
    const error = new Error('注入 ' + step);
    const cells = { ...FULL, C: 'Z' + step, N: '' };
    expect(await failing(step, error, () => x.refusedRow({ ...cells, E: step + '@example.com' }))).toBe(error);
    for (const kind of ['stopped', 'external'] as const) {
      const email = `${kind}.${step}@example.com`;
      const id = await x.member(email, kind);
      const before = await x.membership(id);
      expect(await failing(step, error, () => x.refusedRow({ ...cells, E: email }))).toBe(error);
      expect(await x.membership(id)).toEqual(before);
      expect(before).toEqual(
        kind === 'stopped' ? { status: 'revoked', userType: 'internal' } : { status: 'active', userType: 'external' },
      );
    }
  },
);

it('AC-IMP-ONB 5a C6 最后一步映射失败也全部回滚；对照：不失败时停用成员启用、外部成员转内部', async () => {
  for (const kind of ['stopped', 'external'] as const) {
    const owner = await x.employee('LateOwner' + kind);
    const [B, E] = ['Late' + kind, kind + '.mapping@example.com'];
    const id = await x.member(E, kind);
    const before = await x.membership(id);
    const error = await occupied({ ...FULL, N: '', B, E }, () => x.map({ [B]: owner }));
    expect(rowErrors(error)).toEqual([issue('B', taken)]);
    expect(await x.membership(id)).toEqual(before);
    const saved = await x.person(await x.add({ E }));
    expect(saved.accounts).toMatchObject([{ userId: id, status: 'active', userType: 'internal' }]);
  }
});

it.each([
  ['I 列为空，职务由职位带出', { H: 'POS' }],
  ['I 列填写，序列由职务带出', { H: 'POS', I: 'POST' }],
])('AC-IMP-ONB 5a C7 DEC-1617 %s：写入结果与预检一致，引用哈希重算不变', async (_name, cells) => {
  const rowNo = 'I' in cells ? 1071 : 1070;
  const { batchId } = await x.precheck([row(rowNo, cells)]);
  const { resolvedRefsHash, errors } = (await x.facts(batchId)).rows[0]!;
  expect(errors).toEqual([]);
  const found = await x.resolve(cells, rowNo);
  const [saved] = (await x.person(await x.write(found, batchId))).records;
  // 不替用户写职务：I 列为空时任职记录的职务也为空，实际生效的是职位自带的那个
  expect(saved).toMatchObject({
    positionId: refs.positionId,
    postId: found.ids.postId ?? null,
    sequenceId: found.derived!.sequenceId ?? null,
  });
  const { departmentId, positionId } = saved!;
  const position = await x.run((tx) =>
    loadJobObject(tx, x.ctx.tenantId, 'positions', positionId!, found.data!.entryDate!),
  );
  const postId = saved!.postId ?? (position!.postId as string);
  expect(postId).toBe(found.ids.postId ?? found.derived!.postId);
  const again = await x.resolve(cells, rowNo);
  expect(onboardRefsHash(again.ids, null, again.derived)).toBe(resolvedRefsHash);
  // 用真正落库、实际生效的值再算一遍：与预检登记的必须是同一组引用
  const written = { departmentId: departmentId!, positionId: positionId!, postId };
  const sequence = saved!.sequenceId ? { sequenceId: saved!.sequenceId } : {};
  expect(onboardRefsHash(written, null, sequence)).toBe(resolvedRefsHash);
});

it('AC-IMP-ONB 5a C8 每次端口调用一个命令号，按命令号查得到对应审计，行与批次互不相串', async () => {
  const [first, second] = [await x.batch(), await x.batch()];
  const ids = [
    await x.write(await x.resolve({ X: '合成学校' }, 1081), first),
    await x.write(await x.resolve({}, 1082), first),
    await x.write(await x.resolve({ X: '合成学校' }, 1083), second),
  ];
  const { accounts, records, education } = await x.person(ids[0]!);
  const all = await x.audits(first);
  const own = (rowNo: number) => all.filter(({ command }) => command.startsWith(`import:${first}:人员:${rowNo}:`));
  const at = (seq: number) => own(1081).filter(({ command }) => command.endsWith(':' + seq));
  const objects = (seq: number) => at(seq).map(({ object }) => object);
  expect(at(1)).toMatchObject([{ action: 'employment.employee.create', object: ids[0] }]);
  expect(objects(2)).toEqual([ids[0]]);
  expect(objects(3)).toContain(education[0]!.id);
  expect(at(4)).toMatchObject([{ action: 'tenant_user.provision', object: accounts[0]!.userId }]);
  expect(at(5).map(({ action }) => action)).toContain('employment.business.create');
  expect(objects(5)).toContain(records[0]!.id);
  expect(at(6)).toEqual([]);
  // 没有教育的行序号不留空号
  const seqs = (rows: { command: string }[]) => [...new Set(rows.map(({ command }) => command.split(':').at(-1)))];
  expect(seqs(own(1082))).toEqual(['1', '2', '3', '4']);
  expect(own(1081).length + own(1082).length).toBe(all.length);
  const other = await x.audits(second);
  expect(seqs(other)).toEqual(['1', '2', '3', '4', '5']);
  expect(other.every(({ command }) => command.startsWith(`import:${second}:人员:1083:`))).toBe(true);
  expect(other[0]!.object).toBe(ids[2]);
});

it('AC-IMP-ONB 5a C6、C8 建账号的平台审计与租户审计同一个命令号；行失败回滚后两张表都查不到', async () => {
  const found = await x.resolve({ X: '合成学校' }, 1084);
  const batchId = await x.batch();
  // 人员、档案、教育之后是账号，序号为 4
  const command = `import:${batchId}:人员:1084:4`;
  const none = { platform: [], tenant: [] };
  for (const step of ['account', 'hire'] as const) {
    const error = new Error('注入 ' + step);
    expect(await failing(step, error, () => x.refused(() => x.write(found, batchId)))).toBe(error);
    expect(await x.accountAudits(command)).toEqual(none);
    expect(await x.audits(batchId)).toEqual([]);
  }
  const { accounts } = await x.person(await x.write(found, batchId));
  const object = accounts[0]!.userId;
  expect(await x.accountAudits(command)).toEqual({
    platform: [{ action: 'user.create', object }],
    tenant: [{ action: 'tenant_user.provision', object }],
  });
});

const unresolved = '导入行尚未解析完成';
const matched = '导入行已命中现有人员，不能按新增写入';
it.each([
  ['F', 'departmentId'],
  ['H', 'positionId'],
  ['I', 'postId'],
  ['J', 'levelId'],
  ['AA', 'employmentType'],
  ['AB', 'directManagerId'],
] as const)('AC-IMP-ONB 5a C5 DEC-1629④ %s 列有值却没有解析出 ID：按内部错误拒绝，零写入', async (column, key) => {
  const [found, batchId] = [await x.resolve({ [column]: FULL[column] ?? 'ORG' }), await x.batch()];
  const { [key]: id, ...ids } = found.ids;
  expect(id, '原本应解析出 ID').toBeTruthy();
  expect(internalError(await x.refused(() => x.write({ ...found, ids }, batchId)))).toBe(unresolved);
  // 对照：同一行带着 ID 就能写入，由职位带出的职务不算填了 I 列
  expect((await x.person(await x.write(found, batchId))).records).toHaveLength(1);
});

it.each([
  ['工号', 'byCode', { C: 'hitCODE' }],
  ['原系统人员编码', 'bySource', { B: 'HitSource' }],
] as const)('AC-IMP-ONB 5a C5 DEC-1629④ %s已命中现有人员：按内部错误拒绝，零写入', async (_name, hit, cells) => {
  const owner = await x.employee(hit === 'byCode' ? 'HitCode' : 'HitOwner');
  if (hit === 'bySource') await x.map({ HitSource: owner });
  const [found, batchId] = [await x.resolve(cells), await x.batch()];
  expect(found).toMatchObject({ [hit]: owner });
  const write = () => x.refused(() => x.write(found, batchId));
  expect(internalError(await write())).toBe(matched);
  // 缺写权的人仍先得到字段错误，不因命中而不同
  const denied = await x.without({ employee: ['name'] }, write);
  expect(rowErrors(denied)).toEqual([issue('D', 'FIELD_WRITE_FORBIDDEN')]);
});

it.each([
  ['工号', 'byCode'],
  ['原系统人员编码', 'bySource'],
] as const)('AC-IMP-ONB 5a C5 DEC-1629④ 按%s命中后对方已改号、原值查不到占用：也不另建一个人', async (_name, hit) => {
  const owner = await x.employee('Moved' + hit);
  const found = { ...(await x.resolve()), [hit]: owner };
  const batchId = await x.batch();
  expect(internalError(await x.refused(() => x.write(found, batchId)))).toBe(matched);
});
