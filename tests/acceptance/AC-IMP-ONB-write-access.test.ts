/** F-645 S1b-5a 行级字段授权（C3 = S-24、C4）。提交人是普通角色，走真实授权器。 */
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import { requireOnboardImportAccess } from '../../apps/api/src/modules/employment/onboard-authority.js';
import { classifyOnboardRows } from '../../apps/api/src/modules/employment/onboard-verdict.js';
import { issue, objects, row, scopeError, trace, type Cells, type Person } from './AC-IMP-ONB-precheck-support.js';
import { FULL, objectError, rowErrors, writeWorld, type Lack, type WriteWorld } from './AC-IMP-ONB-write-support.js';

const database = useTestDb();
let x: WriteWorld;
let refs: Awaited<ReturnType<WriteWorld['references']>>;
beforeAll(async () => {
  x = await writeWorld(database().db);
  refs = await x.references();
});
const denied = (...columns: string[]) => columns.map((column) => issue(column, 'FIELD_WRITE_FORBIDDEN'));
const { N, X, Y } = FULL as Record<'N' | 'X' | 'Y', string>;
type Denied = Partial<Record<Person, string[]>>;

it.each<[string, Denied, Cells, string[]]>([
  ['档案身份证号', { profile: ['idNumber'] }, { N }, ['N']],
  ['档案证件类型（辅助键）', { profile: ['idType'] }, { N }, ['N']],
  ['证件类型和证件号都缺只报一次', { profile: ['idType', 'idNumber'] }, { N }, ['N']],
  ['主档工号', { employee: ['code'] }, {}, ['C']],
  ['主档姓名', { employee: ['name'] }, {}, ['D']],
  ['档案姓名', { profile: ['name'] }, {}, ['D']],
  ['档案邮箱', { profile: ['email'] }, {}, ['E']],
  ['档案个人邮箱', { profile: ['backupMail'] }, { P: 'p@example.com' }, ['P']],
  ['教育学校', { education: ['school'] }, { X }, ['X']],
  ['教育标志，学校有值', { education: ['isHighestEducation'] }, { X, Y }, ['X']],
  ['教育标志，只有专业', { education: ['isMainMajor'] }, { Y }, ['Y']],
  ['任职部门', { hire: ['departmentId'] }, {}, ['F']],
  ['任职类型、方式（辅助键）', { hire: ['kind', 'mode'] }, {}, ['G']],
  ['任职生效日期', { hire: ['effectiveDate'] }, {}, ['G']],
  ['任职上级', { hire: ['directManagerId'] }, { AB: 'BOSS' }, ['AB']],
  ['任职员工类型', { hire: ['employType'] }, { Z: '实习生' }, ['Z']],
  ['任职员工类型（填的正好是默认值）', { hire: ['employType'] }, { Z: '内部员工' }, ['Z']],
  ['任职员工类型（默认值前后带空白）', { hire: ['employType'] }, { Z: ' 内部员工 ' }, ['Z']],
  [
    '一行缺多列，一次列全，按模板列序',
    { employee: ['code'], profile: ['idNumber', 'mobilePhone'], education: ['major'], hire: ['kind', 'remarks'] },
    { N, O: FULL.O!, Y, AC: '合成备注' },
    ['C', 'G', 'N', 'O', 'Y', 'AC'],
  ],
])('AC-IMP-ONB 5a C3 S-24 只缺%s写权：逐列报 FIELD_WRITE_FORBIDDEN，零写入', async (_name, lack, cells, columns) => {
  const error = await x.without(lack, () => x.refusedRow(cells));
  expect(rowErrors(error)).toEqual(denied(...columns));
});

it.each<[string, Denied, Cells]>([
  ['身份证号', { profile: ['idNumber', 'idType'] }, {}],
  ['教育', { education: ['school', 'major', 'isHighestEducation', 'isMainMajor'] }, {}],
  ['专业（只填学校）', { education: ['major'] }, { X }],
  ['职位带出的职务', { hire: ['postId', 'sequenceId'] }, { H: 'POS' }],
  ['员工类型（没填，按默认内部员工）', { hire: ['employType'] }, {}],
  ['员工类型（空串）', { hire: ['employType'] }, { Z: '' }],
  ['员工类型（只有空白）', { hire: ['employType'] }, { Z: ' \u3000\t' }],
])('AC-IMP-ONB 5a C3 对照：缺%s写权但该列为空，照常写入', async (_name, lack, cells) => {
  const id = await x.without(lack, () => x.add(cells));
  expect((await x.person(id)).records).toHaveLength(1);
});

it('AC-IMP-ONB 5a C3 对照：字段写权齐全的人，全部列有值也能写入', async () => {
  expect((await x.person(await x.add(FULL))).profile).toMatchObject({ idNumber: N });
});

it('AC-IMP-ONB 5a C3 DEC-1629③ Z 填“内部员工”且有写权照常写入；预检判定和没填时相同，不带“是否填写”', async () => {
  for (const Z of ['内部员工', '']) {
    const { records } = await x.person(await x.add({ Z }));
    expect(records).toMatchObject([{ employType: 'internal' }]);
  }
  const verdict = (cells: Cells) => x.run((tx) => classifyOnboardRows(tx, x.ctx, [row(900, cells)]));
  const plain = await verdict({});
  expect(plain).toMatchObject([{ outcome: 'create', errors: [] }]);
  expect(await verdict({ Z: '内部员工' })).toStrictEqual(plain);
});

/** 任职记录里除各自的标识和写入时间以外的全部列。工号是各人自己的，单独核对。 */
const comparable = async (id: string) => {
  const { employee, records } = await x.person(id);
  expect(records).toMatchObject([{ jobNumber: employee!.code }]);
  const { id: _id, employeeId: _e, payloadVersionId: _p, staffId: _s, createdAt: _c, ...rest } = records[0]!;
  return { ...rest, jobNumber: null };
};
it.each([
  ['a 只缺序列写权，填了职务', 'sequenceId', 'postId', 'I'],
  ['b 只缺职务写权，只填职位、不填职务', 'postId', 'positionId', 'H'],
] as const)(
  'AC-IMP-ONB 5a C3 DEC-1629① %s：导入与手工新建任职的真实接口同口径',
  async (_name, lack, filled, letter) => {
    const cells: Cells = { [letter]: FULL[letter]! };
    const fields = { departmentId: x.orgId, [filled]: refs[filled] };
    await x.without({ hire: [lack] }, async () => {
      // 先证明手工接口确实按收权后的状态判：亲自填写缺写权的字段会被拒
      const filledIn = await x.manualHire({ ...fields, postId: refs.postId, sequenceId: refs.sequenceId });
      expect(filledIn).toMatchObject({ status: 403, body: { error: { code: 'FORBIDDEN' } } });
      // 导入同样拒绝亲自填写的职务；模板没有序列列，a 组没有对应的填法
      if (lack === 'postId') expect(rowErrors(await x.refusedRow({ I: FULL.I! }))).toEqual(denied('I'));

      const manual = await x.manualHire(fields);
      expect(manual.status, JSON.stringify(manual.body)).toBe(201);
      const [byHand, imported] = [await comparable(manual.id), await comparable(await x.add(cells))];
      expect(imported).toEqual(byHand);
      // 系统带出的序列照常落库；只填职位时，职务和序列两边都留空
      const saved = lack === 'sequenceId' ? { postId: refs.postId, sequenceId: refs.sequenceId } : { postId: null };
      expect(imported).toMatchObject({ sequenceId: null, ...saved });
    });
  },
);

const lacks: Lack[] = ['function', 'button', 'scope'];
const each = objects.flatMap((object) => lacks.map((lack) => [object, lack] as const));
it.each(each)('AC-IMP-ONB 5a C4 %s 缺 %s：对象级拒绝，零写入，不报成字段错误', async (object, lack) => {
  // DEC-1629②：两种 403 的正文、details 各按设计 §8.0、§8.1，不统一
  const plain = { status: 403, code: 'FORBIDDEN', message: '无权执行该操作', details: undefined };
  const expected = lack === 'scope' ? scopeError : plain;
  const cells = { N: '', X, Y };
  expect(objectError(await x.lacking(object, lack, () => x.refusedRow(cells)))).toStrictEqual(expected);
  // 同时还缺字段写权时，仍按对象级拒绝
  const both = () => x.without({ profile: ['name'] }, () => x.refusedRow(cells));
  expect(objectError(await x.lacking(object, lack, both))).toStrictEqual(expected);
});

it.each(lacks)('AC-IMP-ONB 5a C4 没有教育内容的行，教育对象缺 %s 仍写入', async (lack) => {
  const id = await x.lacking('education', lack, () => x.add());
  expect((await x.person(id)).education).toEqual([]);
});

it('AC-IMP-ONB 5a C4 一次授权里各对象的权限范围各只取一份，没有教育就不取教育的', async () => {
  for (const [cells, count] of [
    [{ X }, 4],
    [{}, 3],
  ] as const) {
    const found = await x.resolve(cells);
    const statements = await trace(database().db, () => x.run((tx) => requireOnboardImportAccess(tx, x.ctx, found)));
    expect(statements.filter((s) => s.includes('permission_identity_scopes'))).toHaveLength(count);
    expect(statements.join('\n')).not.toMatch(/\b(?:insert|update|delete|merge|truncate)\b/);
  }
});
