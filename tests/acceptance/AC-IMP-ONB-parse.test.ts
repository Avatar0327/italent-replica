import { sql } from '@italent/db';
import { useTestDb } from '@italent/testkit';
import { expect, it } from 'vitest';
import { FIELD_HIDDEN_TEXT, isImportReason } from '../../apps/api/src/modules/employment/import-reasons.js';
import { parseOnboardRows } from '../../apps/api/src/modules/employment/onboard-import.js';

const database = useTestDb();

async function lowerCodes(codes: string[]) {
  const rows = await database()
    .db.select({ key: sql<string>`lower(code)` })
    .from(sql`jsonb_array_elements_text(${JSON.stringify(codes)}::jsonb) WITH ORDINALITY AS input(code, pos)`)
    .orderBy(sql`pos`);
  return rows.map(({ key }) => key);
}

const today = '2032-02-29';
const row = (rowNo: number, more: Record<string, string> = {}) => ({
  rowNo,
  values: {
    B: 'S' + rowNo,
    C: 'C' + rowNo,
    D: ' 合成人员 ',
    E: ' USER' + rowNo + '@example.com ',
    F: '001',
    G: '2032/2/29',
    ...more,
  },
});
const one = async (values: Record<string, string>) => (await parseOnboardRows([row(2, values)], today, lowerCodes))[0];
const issue = (column: string, reason = 'INVALID_FORMAT') => ({ column, reason });
const required = {
  sourceCode: 'S2',
  code: 'C2',
  name: '合成人员',
  email: 'user2@example.com',
  departmentCode: '001',
  entryDate: today,
};

it('AC-IMP-ONB DEC-1553 V5 必填、空白默认、可选列、单列教育信息', async () => {
  expect(await one({})).toEqual({
    rowNo: 2,
    data: { ...required, employType: 'internal' },
    education: null,
    errors: [],
    managerRowNo: null,
    level: 0,
  });
  expect(await one({ Z: '  ', X: '  ' })).toEqual(await one({}));
  expect(await one({ Z: '内部员工' })).toEqual(await one({}));
  expect((await one({ Z: '外部人员' }))?.data?.employType).toBe('external');
  expect(
    await one({
      H: '01',
      I: '02',
      J: '03',
      K: '2028/03/01',
      L: ' 地点 ',
      M: '110000',
      N: '000000000000000000',
      O: '00000000000',
      P: 'TEST@example.com',
      Q: '女',
      R: '2000-01-01',
      S: '汉族',
      T: '群众',
      U: '合成户籍',
      V: '合成籍贯',
      W: '999999',
      X: ' 合成学校 ',
      Y: '专业',
      Z: '实习生',
      AA: '合成关系',
      AB: '外部工号',
      AC: ' 备注 ',
    }),
  ).toEqual({
    rowNo: 2,
    errors: [],
    managerRowNo: null,
    level: 0,
    education: { school: '合成学校', major: '专业' },
    data: {
      ...required,
      positionCode: '01',
      postCode: '02',
      levelCode: '03',
      workDate: '2028-03-01',
      place: '地点',
      placeRegionCode: '110000',
      idNumber: '000000000000000000',
      mobilePhone: '00000000000',
      personalEmail: 'test@example.com',
      gender: '女',
      birthday: '2000-01-01',
      nation: '汉族',
      politicalStatus: '群众',
      householdAddress: '合成户籍',
      registAddress: '合成籍贯',
      nativeRegionCode: '999999',
      school: '合成学校',
      major: '专业',
      employType: 'intern',
      employmentType: '合成关系',
      directManagerCode: '外部工号',
      remarks: '备注',
    },
  });
  expect(await one({ X: '学校' })).toMatchObject({ education: { school: '学校' } });
  expect(await one({ Y: '专业' })).toMatchObject({ education: { major: '专业' } });
});

it('AC-IMP-ONB DEC-1553 V6 每列一次汇总，按列序，原因已登记，失败不产生写入数据', async () => {
  const long = '文'.repeat(2001);
  const errors = [
    issue('B', 'REQUIRED'),
    issue('C', 'TOO_LONG'),
    issue('D', 'TOO_LONG'),
    issue('E', 'INVALID_EMAIL'),
    issue('F', 'REQUIRED'),
    issue('G', 'INVALID_DATE'),
    issue('K', 'INVALID_DATE'),
    issue('L', 'TOO_LONG'),
    issue('M'),
    issue('N', 'TOO_LONG'),
    issue('O', 'TOO_LONG'),
    issue('P', 'INVALID_EMAIL'),
    issue('Q'),
    issue('R', 'INVALID_DATE'),
    issue('S'),
    issue('T'),
    issue('W'),
    issue('Z'),
    issue('AC', 'TOO_LONG'),
  ];
  expect(
    await one({
      AC: long,
      Z: 'internal',
      W: 'x',
      T: '无',
      S: '无',
      R: '1900-02-29',
      Q: '无',
      P: 'x',
      N: long,
      O: long,
      M: '12',
      L: long,
      K: 'xyz',
      G: '2030-1-2',
      F: ' ',
      E: 'x',
      D: '字'.repeat(201),
      C: '1'.repeat(101),
      B: '  ',
    }),
  ).toMatchObject({ errors, data: null, education: null });
  for (const { reason } of [
    ...errors,
    issue('AB', 'MANAGER_CYCLE'),
    issue('AB', 'REF_AMBIGUOUS'),
    issue('C', 'DUPLICATE_IN_FILE'),
    issue('G', 'DATE_IN_FUTURE'),
  ])
    expect(isImportReason(reason)).toBe(true);
  expect((await one({ B: '1'.repeat(101) }))?.errors).toEqual([issue('B', 'TOO_LONG')]);
  expect((await one({ L: long.slice(1), AC: long.slice(1) }))?.errors).toEqual([]);
});

it('AC-IMP-ONB DEC-1553 V7 去空白后整格隐藏文案优先于所有校验和重复检测', async () => {
  const columns = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'AA', 'AB', 'AC'];
  const values = Object.fromEntries(columns.map((c) => [c, ' ' + FIELD_HIDDEN_TEXT + '  ']));
  const rows = await parseOnboardRows([row(2, values), row(3, values)], today, lowerCodes);
  expect(rows.map((r) => r.errors)).toEqual([columns.map((c) => issue(c)), columns.map((c) => issue(c))]);
  for (const c of columns) expect(await one({ [c]: values[c]! })).toMatchObject({ data: null, errors: [issue(c)] });
  const remarks = '可见内容' + FIELD_HIDDEN_TEXT;
  expect(await one({ AC: remarks })).toMatchObject({ data: { remarks }, errors: [] });
});

it('AC-IMP-ONB DEC-1563 V8 源编码按原文，工号及邮箱忽略大小写，所有重复行都报，空值不重复', async () => {
  const duplicates = ['B', 'C', 'E'].map((c) => issue(c, 'DUPLICATE_IN_FILE'));
  const missing = ['B', 'C', 'E'].map((c) => issue(c, 'REQUIRED'));
  const empty = { B: ' ', C: '', E: ' ' };
  const rows = await parseOnboardRows(
    [
      row(2),
      row(3, { B: ' S2 ', C: 'c2', E: 'user2@example.com', D: ' ' }),
      row(4, empty),
      row(5, empty),
      row(6, { C: 'C2' }),
    ],
    today,
    lowerCodes,
  );
  expect(rows.map((r) => r.errors)).toEqual([
    duplicates,
    [duplicates[0], duplicates[1], issue('D', 'REQUIRED'), duplicates[2]],
    missing,
    missing,
    [duplicates[1]],
  ]);
});

it('AC-IMP-ONB DEC-1553 V9 比较传入的租户日期并验证真实日期', async () => {
  expect((await one({ G: today }))?.errors).toEqual([]);
  expect((await one({ G: '2032/3/1' }))?.errors).toEqual([issue('G', 'DATE_IN_FUTURE')]);
  expect((await one({ G: '2032-02-30' }))?.errors).toEqual([issue('G', 'INVALID_DATE')]);
  expect((await parseOnboardRows([row(2)], '2032-02-28', lowerCodes))[0]?.errors).toEqual([
    issue('G', 'DATE_IN_FUTURE'),
  ]);
});

it('AC-IMP-ONB DEC-1553 V10 乱序三层、文件外、两键同人和异人、自指、环及下游', async () => {
  const managers = ['c4', '外部', 'S3', 'C5', 'S7', 'C6', 'C7', 'C3', 'S10', 'S10'];
  const rows = managers.map((AB, i) => row(i + 2, { AB }));
  rows[7]!.values.B = 'C3';
  rows[8]!.values.C = 'S10';
  const cycle = [issue('AB', 'MANAGER_CYCLE')];
  expect((await parseOnboardRows(rows, today, lowerCodes)).map((r) => [r.managerRowNo, r.level, r.errors])).toEqual([
    [4, 2, []],
    [null, 0, []],
    [3, 1, []],
    [5, null, cycle],
    [7, null, cycle],
    [6, null, cycle],
    [7, null, []],
    [null, null, [issue('AB', 'REF_AMBIGUOUS')]],
    [10, null, cycle],
    [10, null, []],
  ]);
});

const chain = Array.from({ length: 1000 }, (_, i) => row(i + 2, { AB: 'C' + (i + 3) }));
it('AC-IMP-ONB DEC-1553 V10 V11 1000 行倒序单链，无递归', async () => {
  const rows = await parseOnboardRows(chain, today, lowerCodes);
  expect(rows).toHaveLength(1000);
  rows.forEach((r, i) => {
    expect(r.errors).toEqual([]);
    expect(r.level).toBe(999 - i);
    expect(r.managerRowNo).toBe(i === 999 ? null : i + 3);
  });
});

it('AC-IMP-ONB DEC-1553 V11 整批拒绝超限、未知列、重复行号、非文本、无效形状', async () => {
  for (const input of [
    [...chain, row(1002)],
    [row(2), row(3, { AD: '' })],
    [row(2), row(2)],
    [row(2), { rowNo: 3, values: { D: 1 } }],
    [{ rowNo: 2, values: { B: null } }],
    [row(0)],
    [row(1.5)],
    [{ rowNo: 2, values: [] }],
    [],
    null,
    [{ rowNo: 2, values: JSON.parse('{"__proto__":"x"}') }],
  ])
    await expect(async () => parseOnboardRows(input, today, lowerCodes)).rejects.toThrow(
      expect.objectContaining({ code: 'VALIDATION_FAILED' }),
    );
});

it('AC-IMP-ONB DEC-1553 V8 非空重复邮箱即使格式不合也一次报全', async () => {
  const rows = await parseOnboardRows([row(2, { E: 'bad' }), row(3, { E: ' BAD ' })], today, lowerCodes);
  const both = [issue('E', 'INVALID_EMAIL'), issue('E', 'DUPLICATE_IN_FILE')];
  expect(rows.map((r) => r.errors)).toEqual([both, both]);
});

it.each(['B', 'AB'])('AC-IMP-ONB DEC-1563① V11 原型上的 %s 整批拒绝', async (column) => {
  const values = Object.assign(Object.create(column === 'B' ? { B: 'INHERITED' } : { AB: 7 }), row(3).values);
  if (column === 'B') delete values.B;
  await expect(async () => parseOnboardRows([row(2), { rowNo: 3, values }], today, lowerCodes)).rejects.toThrow(
    expect.objectContaining({ code: 'VALIDATION_FAILED' }),
  );
});

const ranks = async (input: ReturnType<typeof row>[]) =>
  (await parseOnboardRows(input, today, lowerCodes)).map(({ managerRowNo, level, errors }) => [
    managerRowNo,
    level,
    errors,
  ]);

it('AC-IMP-ONB DEC-1563② V8 V10 工号按字符小写，词尾大写西格玛也参与重复和歧义', async () => {
  const duplicate = [issue('C', 'DUPLICATE_IN_FILE')];
  expect(await ranks([row(2, { C: 'ΟΣ' }), row(3, { C: 'οσ' }), row(4, { AB: 'οσ' })])).toEqual([
    [null, 0, duplicate],
    [null, 0, duplicate],
    [null, null, [issue('AB', 'REF_AMBIGUOUS')]],
  ]);
  expect(await ranks([row(2, { C: 'οσ' }), row(3, { AB: 'ΟΣ' })])).toEqual([
    [null, 0, []],
    [2, 1, []],
  ]);
});

it('AC-IMP-ONB DEC-1563④ V8 V10 源编码去首尾空白后区分大小写', async () => {
  expect(await ranks([row(2, { B: 'A1' }), row(3, { B: ' a1 ' }), row(4, { AB: ' a1 ' })])).toEqual([
    [null, 0, []],
    [null, 0, []],
    [3, 1, []],
  ]);
});

it('AC-IMP-ONB DEC-1563⑤ V10 歧义行下游仅保留上级行号', async () => {
  const duplicate = [issue('C', 'DUPLICATE_IN_FILE')];
  expect(
    await ranks([row(2, { C: 'KEY' }), row(3, { C: 'key' }), row(4, { AB: 'KEY' }), row(5, { AB: 'C4' })]),
  ).toEqual([
    [null, 0, duplicate],
    [null, 0, duplicate],
    [null, null, [issue('AB', 'REF_AMBIGUOUS')]],
    [4, null, []],
  ]);
});

it.each([
  ['İ', 'i', 'İ'],
  ['İ', 'i', 'i'],
  ['Ⓐ', 'ⓐ', 'Ⓐ'],
  ['Ⓐ', 'ⓐ', 'ⓐ'],
])('AC-IMP-ONB DEC-1568 V8 V10 工号 %s / %s、上级 %s 与当前库 lower(code) 一致', async (left, right, AB) => {
  const [first, second, manager] = await lowerCodes([left, right, AB]);
  const rows = await ranks([row(2, { C: left }), row(3, { C: right }), row(4, { AB })]);
  const duplicate = [issue('C', 'DUPLICATE_IN_FILE')];
  if (first === second) {
    expect(rows).toEqual([
      [null, 0, duplicate],
      [null, 0, duplicate],
      [null, null, [issue('AB', 'REF_AMBIGUOUS')]],
    ]);
  } else {
    expect(rows).toEqual([
      [null, 0, []],
      [null, 0, []],
      [manager === first ? 2 : 3, 1, []],
    ]);
  }
});

it('AC-IMP-ONB DEC-1568 V8 V10 判重和上级匹配都按传入的批量映射合并或分开工号', async () => {
  const keys = new Map([
    ['X', 'shared'],
    ['Y', 'shared'],
    ['alias', 'shared'],
    ['A', 'first'],
    ['a', 'second'],
  ]);
  const rows = await parseOnboardRows(
    [
      row(2, { C: 'X' }),
      row(3, { C: 'Y' }),
      row(4, { C: 'A' }),
      row(5, { C: 'a' }),
      row(6, { AB: 'alias' }),
      row(7, { AB: 'A' }),
      row(8, { AB: 'a' }),
    ],
    today,
    async (codes) => codes.map((code) => keys.get(code) ?? code),
  );
  const duplicate = [issue('C', 'DUPLICATE_IN_FILE')];
  expect(rows.map(({ managerRowNo, level, errors }) => [managerRowNo, level, errors])).toEqual([
    [null, 0, duplicate],
    [null, 0, duplicate],
    [null, 0, []],
    [null, 0, []],
    [null, null, [issue('AB', 'REF_AMBIGUOUS')]],
    [4, 1, []],
    [5, 1, []],
  ]);
});

it.each(['少', '多'])('AC-IMP-ONB DEC-1568 工号小写结果偏%s时拒绝整批', async (direction) => {
  const wrongCount = async (codes: string[]) => (direction === '少' ? codes.slice(1) : [...codes, 'extra']);
  await expect(async () => parseOnboardRows([row(2), row(3, { AB: 'C2' })], today, wrongCount)).rejects.toThrow();
});
