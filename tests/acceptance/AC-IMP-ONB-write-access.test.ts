/** F-645 S1b-5a 行级字段授权（C3 = S-24、C4）。提交人是普通角色，走真实授权器。 */
import { useTestDb } from '@italent/testkit';
import { beforeAll, expect, it } from 'vitest';
import { requireOnboardImportAccess } from '../../apps/api/src/modules/employment/onboard-authority.js';
import { issue, objects, trace, type Cells, type Person } from './AC-IMP-ONB-precheck-support.js';
import { FULL, objectError, rowErrors, writeWorld, type Lack, type WriteWorld } from './AC-IMP-ONB-write-support.js';

const database = useTestDb();
let x: WriteWorld;
beforeAll(async () => {
  x = await writeWorld(database().db);
  await x.references();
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
])('AC-IMP-ONB 5a C3 对照：缺%s写权但该列为空，照常写入', async (_name, lack, cells) => {
  const id = await x.without(lack, () => x.add(cells));
  expect((await x.person(id)).records).toHaveLength(1);
});

it('AC-IMP-ONB 5a C3 对照：字段写权齐全的人，全部列有值也能写入', async () => {
  expect((await x.person(await x.add(FULL))).profile).toMatchObject({ idNumber: N });
});

const lacks: Lack[] = ['function', 'button', 'scope'];
const each = objects.flatMap((object) => lacks.map((lack) => [object, lack] as const));
it.each(each)('AC-IMP-ONB 5a C4 %s 缺 %s：对象级拒绝，零写入，不报成字段错误', async (object, lack) => {
  const details = lack === 'scope' ? { reason: 'IMPORT_SCOPE_REQUIRED' } : undefined;
  const expected = { status: 403, code: 'FORBIDDEN', details };
  const cells = { N: '', X, Y };
  expect(objectError(await x.lacking(object, lack, () => x.refusedRow(cells)))).toEqual(expected);
  // 同时还缺字段写权时，仍按对象级拒绝
  const both = () => x.without({ profile: ['name'] }, () => x.refusedRow(cells));
  expect(objectError(await x.lacking(object, lack, both))).toEqual(expected);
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
